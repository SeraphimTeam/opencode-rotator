import { statSync } from "node:fs"
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib"
import type { ConfigureInput, Mode, Phase, RotationResult, Status } from "../rpc"
import { diag, warn } from "./log"
import { clearCooldown, cooling, cooldownState, fallbackLabel, freeFallback, freeFallbackWithBody, noteFreeLimit, rememberBody, takeBody, type FallbackConfig } from "./fallback"
import { coolKey, pickKey, clearCooldowns, normaliseRing, ringFor, ringStatus, type PoolRing } from "./pool"
import { closeRelay, ensureRelay, relayBase, relayBaseFor, relayTarget, setEgress, type Egress } from "./relay"
import { readSettings, settingsPath, writeSettings, type Settings } from "./settings"
import { ensureTor, signalNewNym, torBinaryPath, torRunning } from "./tor"
import { disconnectWarp, ensureWarpConnected, readWarpStatus, rotateWarpEgress, warpAvailable } from "./warp"

// Rotator's egress engine.
//
// WARP is system-wide, so switching it is enough for every request. Tor and a
// user proxy have to carry model traffic themselves: the session's http.request
// hook rewrites opencode.ai requests to a loopback relay, and the relay dials
// the real host through the selected egress. BYOK providers keep their own
// connection.

const QUOTA_BODY = /FreeUsageLimit|BudgetLimit|GoUsageLimit|free usage limit|usage limit|limit reached/i
const ROTATION_MAX_DEFAULT = 30
const PROBE_TTL_MS = 12_000
const WATCHDOG_MS = 30_000

type Probe = {
  ip: string | null
  country: string | null
  warp: boolean | null
  at: number
  error: string | null
}

type ProxyPlan =
  | { kind: "http"; url: string }
  | { kind: "socks"; target: { host: string; port: number; username?: string; password?: string } }
  | { kind: "invalid"; reason: string }

export type SdkEvent = {
  readonly model: { readonly providerID: string }
  readonly package: string
  readonly options: Record<string, unknown>
  sdk?: unknown
}

export type HttpResponseEvent = {
  readonly request: Request
  response: Response
}

let settings: Settings = readSettings()
let phase: Phase = "idle"
let detail: string | null = null
let probe: Probe | null = null
let warpState = "unknown"
let warpDetail: string | null = null
let torDetail: string | null = null
// One engine per plugin instance (server, each location), but one sidecar
// process and one WARP daemon. Rotation and mode changes are serialized across
// every instance, or two instances can disconnect and reconnect each other.
type SharedState = {
  rotation: Promise<RotationResult> | null
  apply: Promise<void> | null
  history: number[]
}

const SHARED_KEY = Symbol.for("opencode-rotator.shared")
const shared: SharedState = ((globalThis as Record<PropertyKey, unknown>)[SHARED_KEY] ??= {
  rotation: null,
  apply: null,
  history: [],
} as SharedState) as SharedState

let lastRotationAt: number | null = null
let lastRotationResult: string | null = null
let watchdog: ReturnType<typeof setInterval> | null = null
let listener: (() => void) | null = null
let proxyPlan: ProxyPlan = { kind: "invalid", reason: "no proxy configured" }
let proxyPlanRaw = ""

export function poolRings(): PoolRing[] {
  return settings.pool.map((ring) => ({ match: ring.match, keys: [...ring.keys] }))
}

export function onChange(callback: (() => void) | null): void {
  listener = callback
}

// Each plugin instance owns an engine, and the switch the user flips may land
// on a different one than the engine serving the next request. Hot paths read
// the file when it changed, so stop/auto-rotate take effect immediately.
let settingsMtime = 0

function currentSettings(): Settings {
  try {
    const mtime = statSync(settingsPath()).mtimeMs
    if (mtime !== settingsMtime) {
      settingsMtime = mtime
      settings = readSettings()
      proxyPlanRaw = ""
      refreshProxyPlan()
    }
  } catch {
    /* keep the last known settings */
  }
  return settings
}

function notify() {
  try {
    listener?.()
  } catch {
    /* a broken listener must not break the engine */
  }
}

function setPhase(next: Phase, why: string | null = null) {
  phase = next
  detail = why
  notify()
}

function pruneHistory() {
  const history = shared.history
  const cutoff = Date.now() - 3_600_000
  while (history.length > 0 && history[0] < cutoff) history.shift()
}

function allowRotation(): boolean {
  pruneHistory()
  return shared.history.length < (settings.autoRotateMaxPerHour || ROTATION_MAX_DEFAULT)
}

function urlOf(input: Parameters<typeof fetch>[0]): string | null {
  try {
    if (typeof input === "string") return input
    if (input instanceof URL) return input.toString()
    return input.url
  } catch {
    return null
  }
}

function isOpencodeHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === "opencode.ai" || host.endsWith(".opencode.ai")
  } catch {
    return false
  }
}

function parseProxy(raw: string): ProxyPlan {
  const value = raw.trim()
  if (!value) return { kind: "invalid", reason: "no proxy configured" }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`)
  } catch {
    return { kind: "invalid", reason: "proxy URL is not valid" }
  }
  if (url.protocol === "http:" || url.protocol === "https:") {
    return { kind: "http", url: url.toString() }
  }
  if (url.protocol === "socks5:" || url.protocol === "socks5h:" || url.protocol === "socks:") {
    const port = url.port ? Number(url.port) : 1080
    if (!url.hostname || !Number.isFinite(port) || port <= 0) return { kind: "invalid", reason: "SOCKS proxy needs host and port" }
    return {
      kind: "socks",
      target: {
        host: url.hostname,
        port,
        username: url.username ? decodeURIComponent(url.username) : undefined,
        password: url.password ? decodeURIComponent(url.password) : undefined,
      },
    }
  }
  return { kind: "invalid", reason: `unsupported proxy scheme: ${url.protocol.replace(":", "")}` }
}

function refreshProxyPlan() {
  if (proxyPlanRaw === settings.proxyUrl) return
  proxyPlanRaw = settings.proxyUrl
  proxyPlan = parseProxy(settings.proxyUrl)
  if (proxyPlan.kind === "invalid") diag(`[proxy] ignored: ${proxyPlan.reason}`)
}

function torTarget() {
  return { host: "127.0.0.1", port: 9150 }
}

// Points the relay at the selected egress. Returns false when the mode routes
// nothing (WARP, direct) or the selected proxy cannot be used.
function applyEgress(): boolean {
  if (settings.mode === "tor") {
    if (!torRunning()) return false
    setEgress({ kind: "socks", ...torTarget() })
    return true
  }
  if (settings.mode === "proxy") {
    refreshProxyPlan()
    if (proxyPlan.kind === "invalid") return false
    if (proxyPlan.kind === "socks") {
      setEgress({ kind: "socks", ...proxyPlan.target })
      return true
    }
    try {
      const url = new URL(proxyPlan.url)
      const secure = url.protocol === "https:"
      setEgress({
        kind: "http",
        host: url.hostname,
        port: Number(url.port || (secure ? 443 : 80)),
        username: url.username ? decodeURIComponent(url.username) : undefined,
        password: url.password ? decodeURIComponent(url.password) : undefined,
      })
      return true
    } catch {
      setEgress({ kind: "direct" })
      return false
    }
  }
  setEgress({ kind: "direct" })
  return false
}

function routingReason(): string {
  if (settings.mode === "tor") return torRunning() ? "Tor relay is not available" : "Tor is not available; select another egress or install Tor"
  if (proxyPlan.kind === "invalid") return proxyPlan.reason
  return "proxy is not available"
}

// The URL the session should fetch instead of the real one, or null when this
// mode does not route opencode.ai traffic.
async function reroute(url: string): Promise<string | null> {
  currentSettings()
  if (settings.paused) return null
  if (settings.mode !== "tor" && settings.mode !== "proxy") return null
  if (!isOpencodeHost(url)) return null
  if (!applyEgress()) return null
  try {
    return await relayTarget(url)
  } catch (error) {
    diag(`[route] relay unavailable: ${String(error)}`)
    return null
  }
}

function withoutFraming(headers: Headers): Headers {
  const next = new Headers(headers)
  next.delete("host")
  next.delete("content-length")
  next.delete("transfer-encoding")
  return next
}

async function routedFetch(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  fallback: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>,
): Promise<Response> {
  const url = urlOf(input)
  if (!url || !isOpencodeHost(url)) return fallback(input, init)
  if (settings.mode !== "tor" && settings.mode !== "proxy") return fallback(input, init)

  const relay = await reroute(url)
  if (!relay) {
    const reason = routingReason()
    diag(`[route] blocked ${url}: ${reason}`)
    throw new Error(`Rotator: ${reason}`)
  }

  try {
    diag(`[route] ${settings.mode} ${url.slice(0, 120)}`)
    return await fallback(relay, init)
  } catch (error) {
    diag(`[route] ${settings.mode} failed for ${url.slice(0, 120)}: ${String(error)}`)
    throw error
  }
}

// Legacy path for providers that build an AI SDK: give it a fetch that reroutes
// opencode.ai through the relay.
const wrapped = new WeakSet<object>()

export function hookSdk(event: SdkEvent): void {
  const current = event.options.fetch
  const fallback =
    typeof current === "function"
      ? (current as (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>)
      : (input: Parameters<typeof fetch>[0], init?: RequestInit) => globalThis.fetch(input, init)
  if (wrapped.has(fallback)) return
  const route = (input: Parameters<typeof fetch>[0], init?: RequestInit) => routedFetch(input, init, fallback)
  wrapped.add(route)
  event.options.fetch = route
  diag(`[route] sdk hook provider=${event.model.providerID} package=${event.package}`)
}

// Native provider requests are a mutable Request, but core dispatches the
// request it captured before hooks run, so replacing it does not move the
// transport. Rerouting therefore wraps the process fetch as well; the hook
// stays for its documented header mutations.
let originalFetch: typeof fetch | null = null

export function installFetchGuard(): void {
  if (originalFetch) return
  const original = globalThis.fetch.bind(globalThis)
  originalFetch = original

  const patched = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = urlOf(input)
    if (!url || !isOpencodeHost(url)) return original(input, init)
    if (settings.mode !== "tor" && settings.mode !== "proxy") return original(input, init)
    if (!applyEgress()) throw new Error(`Rotator: ${routingReason()}`)
    const relay = await relayTarget(url)
    if (!relay) throw new Error("Rotator: relay is not available")
    diag(`[route] fetch ${url.slice(0, 120)}`)

    if (input instanceof Request) {
      const body = input.method !== "GET" && input.method !== "HEAD" && input.body ? input.body : undefined
      const next: RequestInit & { duplex?: "half" } = {
        method: input.method,
        headers: withoutFraming(input.headers),
        redirect: "manual",
        signal: input.signal,
      }
      if (body) {
        next.body = body
        next.duplex = "half"
      }
      return original(new Request(relay, next), undefined)
    }
    if (init && init.body !== undefined && init.body !== null) {
      return original(relay, { ...init, headers: withoutFraming(new Headers(init.headers)) })
    }
    return original(relay, init)
  }) as typeof fetch

  globalThis.fetch = patched
  diag("[route] fetch guard installed")
}

export function removeFetchGuard(): void {
  if (!originalFetch) return
  globalThis.fetch = originalFetch
  originalFetch = null
  diag("[route] fetch guard removed")
}

export type HttpRequestEvent = {
  request: Request
}

export type ModelRequestEvent = {
  readonly sessionID: string
  readonly model: { providerID: string; id: string }
  baseURL?: string
  headers: Record<string, string>
}

// The supported way to move model traffic: the hook may point the request at
// another base URL, so the provider's own path suffix rides along to the relay.
export async function hookModelRequest(event: ModelRequestEvent): Promise<void> {
  currentSettings()
  if (settings.paused) return
  if (settings.mode !== "tor" && settings.mode !== "proxy") return
  const base = event.baseURL
  if (!base) return
  if (!isOpencodeHost(base)) return
  if (!applyEgress()) {
    diag(`[route] model.request blocked: ${routingReason()}`)
    throw new Error(`Rotator: ${routingReason()}`)
  }
  const relay = await relayBaseFor(base)
  if (!relay) {
    diag("[route] model.request blocked: relay is not available")
    throw new Error("Rotator: relay is not available")
  }
  diag(`[route] model.request ${event.model.providerID}/${event.model.id} ${base.slice(0, 90)} -> relay`)
}

// What the provider's base URL should be right now: the relay for a routing
// mode, or null when traffic goes out directly. The server applies this to the
// provider registry, which is the only lever that changes the transport.
export async function providerBaseFor(base: string): Promise<string | null> {
  currentSettings()
  if (settings.paused) return null
  if (settings.mode !== "tor" && settings.mode !== "proxy") return null
  if (!isOpencodeHost(base)) return null
  if (!applyEgress()) return null
  return relayBaseFor(base)
}

// Native provider requests are a mutable Request with no proxy field, so the
// request is rebuilt against the loopback relay. Everything but framing headers
// is preserved: auth, SSE headers and the body stream itself.
// Which pooled key carried a request, so a refusal can cool exactly that key.
const keysInFlight = new WeakMap<Request, string>()

async function replayWithKey(request: Request, body: string, key: string): Promise<Response | null> {
  try {
    const headers = new Headers(request.headers)
    headers.set("authorization", `Bearer ${key}`)
    headers.delete("content-length")
    return await fetch(request.url, {
      method: request.method,
      headers,
      body,
      signal: AbortSignal.timeout(180_000),
    })
  } catch (error) {
    diag(`[pool] replay failed: ${String(error)}`)
    return null
  }
}

// The sidecar compresses model request bodies; the fallback provider needs the
// JSON back, so decode by the header the request was sent with.
function decodeBody(buffer: Buffer, encoding: string): string | null {
  try {
    if (!encoding || encoding === "identity") return buffer.toString("utf8")
    if (encoding.includes("gzip")) return gunzipSync(buffer).toString("utf8")
    if (encoding.includes("deflate")) return inflateSync(buffer).toString("utf8")
    if (encoding.includes("br")) return brotliDecompressSync(buffer).toString("utf8")
    return buffer.toString("utf8")
  } catch (error) {
    diag(`[fallback] body decode failed (${encoding}): ${String(error)}`)
    return null
  }
}

export function hookHttpRequest(event: HttpRequestEvent): void {
  currentSettings()
  const request = event.request
  const ring = ringFor(request.url, settings.pool)
  if (ring) {
    const pick = pickKey(ring)
    if (pick) {
      try {
        request.headers.set("authorization", `Bearer ${pick.key}`)
        keysInFlight.set(request, pick.key)
        diag(`[pool] ${ring.match}: key #${pick.index + 1} -> ${request.method} ${request.url.slice(0, 90)}`)
      } catch (error) {
        diag(`[pool] ${ring.match}: could not set authorization: ${String(error)}`)
      }
    } else {
      diag(`[pool] ${ring.match}: every key is cooling; leaving the configured key`)
    }
  }

  // Capture the body before dispatch: a refused request may need to be replayed
  // on another pooled key, or against a fallback provider.
  if (request.method === "POST" && (ring || (isOpencodeHost(request.url) && request.url.includes("/chat/completions")))) {
    const encoding = (request.headers.get("content-encoding") ?? "").toLowerCase()
    void request
      .clone()
      .arrayBuffer()
      .then((buffer) => {
        const body = decodeBody(Buffer.from(buffer), encoding)
        if (body) rememberBody(request, body)
      })
      .catch(() => undefined)
  }
  const relay = rerouteSyncOrNull(request.url)
  if (!relay) return
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers: withoutFraming(request.headers),
    redirect: "manual",
    signal: request.signal,
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body
    init.duplex = "half"
  }
  event.request = new Request(relay, init)
  diag(`[route] http.request ${request.method} ${request.url.slice(0, 120)}`)
}

// reroute is async (the relay listens on demand); the http.request hook is
// synchronous, so the relay is started eagerly when a routing mode is applied
// and this fast path only builds the URL.
function rerouteSyncOrNull(url: string): string | null {
  currentSettings()
  if (settings.paused) return null
  if (settings.mode !== "tor" && settings.mode !== "proxy") return null
  if (!isOpencodeHost(url)) return null
  if (!applyEgress()) {
    diag(`[route] blocked ${url}: ${routingReason()}`)
    // Fail closed: never let a routed request slip out on the default egress.
    return `http://127.0.0.1:9/rotator-unavailable?target=${encodeURIComponent(url)}`
  }
  const endpoint = relayBase()
  if (!endpoint) {
    // Routing is on but the relay has not finished binding: fail closed rather
    // than leak an opencode.ai request around the selected egress.
    diag(`[route] relay not listening; failing ${url.slice(0, 120)} closed`)
    return `http://127.0.0.1:9/proxy?target=${encodeURIComponent(url)}`
  }
  return `${endpoint}/proxy?target=${encodeURIComponent(url)}`
}

async function probeDirect(timeoutMs = 8_000): Promise<string | null> {
  return (await probeOnce(timeoutMs))?.ip ?? null
}

// Probes the address a request actually leaves from. Every probe goes through
// the loopback relay, which dials a fresh socket: Bun keeps HTTP connections
// alive, and a reused socket keeps reporting the egress address it was opened
// with, so a rotation would look like it never happened.
async function probeOnce(timeoutMs = 12_000): Promise<Probe | null> {
  if (!settings.paused && (settings.mode === "tor" || settings.mode === "proxy") && !applyEgress()) return null

  const via = async (url: string): Promise<Response | null> => {
    const target = (await relayTarget(url)) ?? url
    return globalThis.fetch(target, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "cache-control": "no-cache" },
    })
  }

  const urls = ["https://www.cloudflare.com/cdn-cgi/trace", "https://1.1.1.1/cdn-cgi/trace"]
  for (const url of urls) {
    try {
      const response = await via(url)
      if (!response?.ok) continue
      const text = (await response.text()).trim()
      const fields = new Map<string, string>()
      for (const line of text.split(/\r?\n/)) {
        const index = line.indexOf("=")
        if (index > 0) fields.set(line.slice(0, index), line.slice(index + 1))
      }
      const ip = fields.get("ip") ?? null
      if (!ip) continue
      return {
        ip,
        country: fields.get("loc") ?? null,
        warp: fields.get("warp") === "on" ? true : fields.get("warp") === "off" ? false : null,
        at: Date.now(),
        error: null,
      }
    } catch (error) {
      diag(`[probe] ${url} failed: ${String(error)}`)
    }
  }
  for (const url of ["https://api.ipify.org?format=json", "https://api.ipify.org"]) {
    try {
      const response = await via(url)
      if (!response?.ok) continue
      const text = (await response.text()).trim()
      const ip = text.startsWith("{") ? (JSON.parse(text) as { ip?: string }).ip : text
      if (!ip) continue
      return { ip, country: null, warp: null, at: Date.now(), error: null }
    } catch (error) {
      diag(`[probe] ${url} failed: ${String(error)}`)
    }
  }
  return null
}

let probing: Promise<Probe | null> | null = null

async function refreshProbe(force = false, quiet = false): Promise<Probe | null> {
  if (!force && probe && Date.now() - probe.at < PROBE_TTL_MS && !probe.error) return probe
  if (probing) return probing
  probing = (async () => {
    if (!quiet) setPhase("probing", null)
    if (!settings.paused && (settings.mode === "tor" || settings.mode === "proxy") && !applyEgress()) {
      probe = {
        ip: null,
        country: null,
        warp: null,
        at: Date.now(),
        error: routingReason(),
      }
      if (!quiet) setPhase("error", probe.error)
      return probe
    }
    const next = await probeOnce()
    probe = next ?? { ip: null, country: null, warp: null, at: Date.now(), error: "address probe failed" }
    if (!quiet || next) setPhase(next ? "idle" : "error", next ? null : probe.error)
    return probe
  })().finally(() => {
    probing = null
  })
  return probing
}

async function refreshWarpState() {
  if (!warpAvailable()) {
    warpState = "unknown"
    warpDetail = "warp-cli not installed"
    return
  }
  const status = await readWarpStatus()
  if (!status) {
    warpState = "unknown"
    warpDetail = "warp-cli not installed"
    return
  }
  warpState = status.state
  warpDetail = status.raw
}

async function applyMode(mode: Mode, reason: string): Promise<void> {
  settings = { ...settings, mode }
  refreshProxyPlan()
  setPhase("connecting", reason)
  diag(`[mode] apply ${mode} (${reason}${settings.paused ? ", paused" : ""})`)

  if (settings.paused) {
    // Stopped: nothing carries model traffic. WARP goes down with it, and the
    // relay stops tunnelling so the address shown is the real one.
    setEgress({ kind: "direct" })
    if (mode === "warp") await disconnectWarp()
    await refreshWarpState()
    await refreshProbe(true)
    setPhase("idle", "Stopped")
    notify()
    return
  }

  if (mode === "warp") {
    const outcome = await ensureWarpConnected()
    if (outcome.status === "connected") setPhase("idle", outcome.wasConnected ? "WARP connected" : "WARP reconnected")
    else setPhase("error", outcome.status === "skipped" ? outcome.reason : outcome.reason)
  } else if (mode === "none") {
    const outcome = await disconnectWarp()
    setPhase(outcome.ok ? "idle" : "error", outcome.ok ? "Direct connection" : outcome.detail)
  } else if (mode === "tor") {
    applyEgress()
    await ensureRelay()
    const ensured = await ensureTor(settings.torPath)
    torDetail = ensured.status === "ready" ? ensured.detail : ensured.reason
    if (ensured.status === "ready") {
      applyEgress()
      setPhase("idle", "Tor ready")
    } else {
      setPhase("error", ensured.reason)
    }
  } else if (mode === "proxy") {
    refreshProxyPlan()
    if (proxyPlan.kind === "invalid") {
      setPhase("error", proxyPlan.reason)
    } else {
      applyEgress()
      await ensureRelay()
      setPhase("idle", proxyPlan.kind === "http" ? "Proxy configured" : "SOCKS proxy configured")
    }
  }

  await refreshWarpState()
  await refreshProbe(true)
  notify()
}

async function withApply(mode: Mode, reason: string): Promise<void> {
  if (shared.apply) await shared.apply.catch(() => undefined)
  shared.apply = applyMode(mode, reason).finally(() => {
    shared.apply = null
  })
  await shared.apply
}

function sameSettings(a: Settings, b: Settings): boolean {
  return (
    a.mode === b.mode &&
    a.autoRotate === b.autoRotate &&
    a.autoRotateMaxPerHour === b.autoRotateMaxPerHour &&
    a.proxyUrl === b.proxyUrl &&
    a.torPath === b.torPath
  )
}

// Every plugin instance (server, TUI, each location's window client) owns an
// engine, but they share one settings file. Re-reading it keeps them from
// disagreeing about which egress is selected.
function reloadSettings(): boolean {
  const next = readSettings()
  if (sameSettings(next, settings)) return false
  const modeChanged = next.mode !== settings.mode
  settings = next
  proxyPlanRaw = ""
  refreshProxyPlan()
  diag(`[settings] reloaded mode=${next.mode} autoRotate=${next.autoRotate}`)
  if (modeChanged) void withApply(settings.mode, "settings changed").then(notify)
  else notify()
  return true
}

export async function start(): Promise<void> {
  settings = readSettings()
  refreshProxyPlan()
  installFetchGuard()
  if (watchdog) clearInterval(watchdog)
  watchdog = setInterval(() => {
    if (phase === "rotating" || rotateInProgress()) return
    if (reloadSettings()) return
    void refreshProbe(false, true).then(notify)
    void refreshWarpState().then(notify)
  }, WATCHDOG_MS)
  await withApply(settings.mode, "startup")
}

export function stop(): void {
  if (watchdog) clearInterval(watchdog)
  watchdog = null
  removeFetchGuard()
  closeRelay()
}

export function status(): Status {
  pruneHistory()
  return {
    mode: settings.mode,
    autoRotate: settings.autoRotate,
    paused: settings.paused,
    phase,
    detail,
    ip: probe?.ip ?? null,
    country: probe?.country ?? null,
    viaWarp: probe?.warp ?? null,
    checkedAt: probe?.at ?? null,
    proxyUrl: settings.proxyUrl,
    torPath: settings.torPath,
    tor: {
      available: torBinaryPath(settings.torPath) !== null,
      running: torRunning(),
      detail: torDetail,
    },
    warp: {
      available: warpAvailable(),
      state: warpState,
      detail: warpDetail,
    },
    rotation: {
      inFlight: shared.rotation !== null,
      lastAt: lastRotationAt,
      lastResult: lastRotationResult,
      countLastHour: shared.history.length,
      maxPerHour: settings.autoRotateMaxPerHour || ROTATION_MAX_DEFAULT,
    },
    fallback: {
      enabled: settings.fallbackEnabled,
      provider: settings.fallbackProvider,
      cooling: cooling(),
      until: cooldownState().until,
      lastAt: cooldownState().lastAt,
      lastProvider: fallbackLabel(),
    },
    pool: ringStatus(settings.pool),
  }
}

export async function setMode(mode: Mode): Promise<Status> {
  settings = writeSettings({ mode })
  await withApply(mode, `switched to ${mode}`)
  notify()
  return status()
}

export async function setAutoRotate(enabled: boolean): Promise<Status> {
  settings = writeSettings({ autoRotate: enabled })
  diag(`[settings] autoRotate=${enabled}`)
  notify()
  return status()
}

// Stop/resume the selected egress without changing which mode is selected.
export async function setPaused(paused: boolean): Promise<Status> {
  settings = writeSettings({ paused })
  diag(`[mode] paused=${paused}`)
  if (paused) {
    await withApply(settings.mode, "stopped")
  } else {
    await withApply(settings.mode, "started")
  }
  notify()
  return status()
}

export async function configure(patch: ConfigureInput): Promise<Status> {
  const next: Partial<Settings> = {}
  if (typeof patch.proxyUrl === "string") next.proxyUrl = patch.proxyUrl.trim()
  if (typeof patch.torPath === "string") next.torPath = patch.torPath.trim()
  if (typeof patch.maxPerHour === "number" && Number.isFinite(patch.maxPerHour) && patch.maxPerHour >= 1) {
    next.autoRotateMaxPerHour = Math.floor(patch.maxPerHour)
  }
  if (typeof patch.fallbackEnabled === "boolean") next.fallbackEnabled = patch.fallbackEnabled
  if (patch.fallbackProvider === "auto" || patch.fallbackProvider === "pollinations" || patch.fallbackProvider === "deepseek") {
    next.fallbackProvider = patch.fallbackProvider
  }
  if (typeof patch.fallbackUrl === "string") next.fallbackUrl = patch.fallbackUrl.trim()
  if (typeof patch.fallbackModel === "string") next.fallbackModel = patch.fallbackModel.trim()
  if (typeof patch.fallbackKey === "string") next.fallbackKey = patch.fallbackKey.trim()
  if (Array.isArray(patch.pool)) next.pool = patch.pool.map((ring: PoolRing) => normaliseRing(ring))
  settings = writeSettings(next)
  proxyPlanRaw = ""
  refreshProxyPlan()
  if (settings.mode === "proxy" || settings.mode === "tor") await withApply(settings.mode, "settings changed")
  notify()
  return status()
}

export async function refresh(): Promise<Status> {
  await refreshWarpState()
  await refreshProbe(true)
  notify()
  return status()
}

function rotateInProgress(): boolean {
  return shared.rotation !== null
}

function result(input: {
  status: RotationResult["status"]
  mode: Mode
  before?: string | null
  after?: string | null
  step?: string
  error?: string
  reason?: string
  steps?: string[]
}): RotationResult {
  // RPC output is JSON: keep absent fields absent instead of sending undefined.
  const out: RotationResult = {
    status: input.status,
    mode: input.mode,
    ipBefore: input.before ?? null,
    ipAfter: input.after ?? null,
    steps: input.steps ?? [],
  }
  if (input.step !== undefined) out.step = input.step
  if (input.error !== undefined) out.error = input.error
  if (input.reason !== undefined) out.reason = input.reason
  return out
}

async function rotateTor(): Promise<RotationResult> {
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    diag(`[rotate:tor] ${line}`)
  }
  const ensured = await ensureTor(settings.torPath)
  step(`ensureTor=${ensured.status}${ensured.status === "ready" ? "" : ` reason=${ensured.reason}`}`)
  torDetail = ensured.status === "ready" ? ensured.detail : ensured.reason
  if (ensured.status !== "ready") return result({ status: "skipped", mode: "tor", reason: ensured.reason, steps })

  applyEgress()
  await ensureRelay()
  if (!torRunning()) return result({ status: "failed", mode: "tor", step: "relay", error: "Tor is not running", steps })
  const before = (await probeOnce(15_000))?.ip ?? null
  step(`ip_before=${before ?? "unknown"}`)

  const nym = await signalNewNym()
  step(`newnym=${nym.ok ? "ok" : nym.response}`)
  if (!nym.ok) return result({ status: "failed", mode: "tor", step: "newnym", error: nym.response, before, steps })

  // A queued circuit only takes effect for new connections.
  await new Promise((resolve) => setTimeout(resolve, 8_000))
  let after = (await probeOnce(15_000))?.ip ?? null
  for (let attempt = 0; attempt < 2 && after && before && after === before; attempt++) {
    const retry = await signalNewNym()
    if (!retry.ok) break
    await new Promise((resolve) => setTimeout(resolve, 8_000))
    after = (await probeOnce(15_000))?.ip ?? null
  }
  step(`ip_after=${after ?? "unknown"}`)
  if (!after) return result({ status: "unverified", mode: "tor", before, after: null, steps })
  if (!before) return result({ status: "unverified", mode: "tor", before: null, after, steps })
  if (before === after) return result({ status: "same_ip", mode: "tor", before, after, steps })
  return result({ status: "rotated", mode: "tor", before, after, steps })
}

async function rotateProxy(): Promise<RotationResult> {
  refreshProxyPlan()
  if (proxyPlan.kind === "invalid") {
    return result({ status: "skipped", mode: "proxy", reason: proxyPlan.reason })
  }
  if (!applyEgress()) return result({ status: "skipped", mode: "proxy", reason: "proxy is not available" })
  const before = (await probeOnce(12_000))?.ip ?? null
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  const after = (await probeOnce(12_000))?.ip ?? null
  if (!after) return result({ status: "unverified", mode: "proxy", before, after: null })
  if (!before) return result({ status: "unverified", mode: "proxy", before: null, after })
  if (before === after) return result({ status: "same_ip", mode: "proxy", before, after })
  return result({ status: "rotated", mode: "proxy", before, after })
}

async function rotateNow(reason: string): Promise<RotationResult> {
  const mode = settings.mode
  if (mode === "none") return result({ status: "skipped", mode, reason: "Direct mode cannot rotate; choose WARP or Tor" })

  setPhase("rotating", reason === "auto" ? "Quota reached, rotatingÃ¢â‚¬Â¦" : "Rotating egressÃ¢â‚¬Â¦")
  let outcome: RotationResult
  if (mode === "warp") {
    const cycle = await rotateWarpEgress({ probeIp: () => probeDirect(6_000) })
    if (cycle.status === "rotated" || cycle.status === "same_ip") {
      outcome = result({ status: cycle.status, mode, before: cycle.ip_before, after: cycle.ip_after, steps: cycle.steps })
    } else if (cycle.status === "unverified") {
      outcome = result({ status: "unverified", mode, before: cycle.ip_before, after: cycle.ip_after, steps: cycle.steps })
    } else if (cycle.status === "skipped") {
      outcome = result({ status: "skipped", mode, reason: cycle.reason })
    } else {
      outcome = result({ status: "failed", mode, step: cycle.step, error: cycle.error, before: cycle.ip_before, steps: cycle.steps })
    }
  } else if (mode === "tor") {
    outcome = await rotateTor()
  } else {
    outcome = await rotateProxy()
  }

  lastRotationAt = Date.now()
  lastRotationResult = outcome.status
  shared.history.push(lastRotationAt)
  await refreshWarpState()
  await refreshProbe(true)
  setPhase(outcome.status === "failed" || outcome.status === "skipped" ? "error" : "idle", null)
  notify()
  diag(`[rotate] ${mode} ${outcome.status}${outcome.error ? ` ${outcome.error}` : ""}`)
  return outcome
}

export async function rotate(reason = "manual"): Promise<RotationResult> {
  currentSettings()
  if (settings.paused) {
    return {
      status: "skipped",
      mode: settings.mode,
      ipBefore: null,
      ipAfter: null,
      reason: "Egress is stopped; press Start first",
      steps: [],
    }
  }
  if (shared.rotation) return shared.rotation
  shared.rotation = rotateNow(reason).finally(() => {
    shared.rotation = null
    notify()
  })
  return shared.rotation
}

export async function reset(reason = "reset"): Promise<RotationResult> {
  // A manual reset clears the client-side free-limit cooldown before rotating,
  // so the next request probes the free model again.
  clearCooldown()
  return rotate(reason)
}

function fallbackConfig(): FallbackConfig {
  return {
    enabled: settings.fallbackEnabled,
    provider: settings.fallbackProvider,
    url: settings.fallbackUrl.trim(),
    model: settings.fallbackModel.trim(),
    key: settings.fallbackKey.trim(),
  }
}

// The free pool is a server-side bucket; a refusal there is not something a new
// address fixes. Mark a short cooldown and answer from the fallback provider.
// Any other quota refusal still rotates the egress.
export async function hookHttpResponse(event: HttpResponseEvent): Promise<void> {
  currentSettings()
  try {
    const url = event.request.url
    const status = event.response.status
    if (status < 400) return

    const ring = ringFor(url, settings.pool)
    const body = await event.response
      .clone()
      .text()
      .catch(() => "")

    // A pooled provider refused on quota: cool that key and replay the same
    // request on the next one, swapping the answer in before the SDK reads it.
    if (ring && QUOTA_BODY.test(body)) {
      const used = keysInFlight.get(event.request)
      if (used) coolKey(ring, used, event.response.headers.get("retry-after"))
      const raw = takeBody(event.request)
      if (raw) {
        for (let attempt = 0; attempt < ring.keys.length; attempt++) {
          const next = pickKey(ring)
          if (!next) break
          const replay = await replayWithKey(event.request, raw, next.key)
          if (replay?.ok) {
            event.response = replay
            diag(`[pool] ${ring.match}: replayed on key #${next.index + 1}`)
            return
          }
          if (replay) {
            coolKey(ring, next.key, replay.headers.get("retry-after"))
            await replay.body?.cancel().catch(() => undefined)
          }
        }
      }
      diag(`[pool] ${ring.match}: no key could take the request`)
      return
    }

    if (!isOpencodeHost(url)) return

    const freeLimit = /FreeUsageLimit|free usage limit/i.test(body)
    if (!freeLimit) {
      if (!settings.autoRotate || settings.paused) return
      if (status !== 429 && status !== 403 && status !== 402) return
      if (shared.rotation || !allowRotation()) return
      if (!QUOTA_BODY.test(body)) return
      diag(`[auto] quota refusal ${status}; rotating`)
      void rotate("auto")
      return
    }

    noteFreeLimit(event.response.headers.get("retry-after"))
    if (settings.paused) return
    const config = fallbackConfig()
    if (!config.enabled) {
      diag("[fallback] disabled; leaving the free-limit refusal in place")
      return
    }
    const replacement = await freeFallback(event.request, config)
    if (!replacement) return
    event.response = replacement
    diag(`[fallback] answered from ${fallbackLabel() ?? "fallback"}`)
  } catch (error) {
    warn("[auto] free-limit handling failed", error)
  }
}