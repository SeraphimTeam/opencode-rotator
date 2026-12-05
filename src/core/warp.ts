import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { diag } from "./log"

// Cloudflare WARP control, adapted from LarpCode.
//
// "Connected" is the contract: every path either leaves WARP connected or
// reports the exact step that failed. Rotation replaces a free consumer
// registration, keeps Zero Trust registrations, and verifies the egress
// address actually moved.

export type WarpState = "connected" | "connecting" | "disconnected" | "unknown"

export type WarpStatus = { state: WarpState; raw: string }

export type WarpCycleOutcome =
  | { status: "rotated"; ip_before: string | null; ip_after: string; steps: string[] }
  | { status: "same_ip"; ip_before: string; ip_after: string; steps: string[] }
  | { status: "unverified"; ip_before: string | null; ip_after: string | null; steps: string[] }
  | { status: "skipped"; reason: string }
  | { status: "failed"; step: string; error: string; ip_before?: string | null; steps: string[] }

type CommandResult = { code: number; stdout: string; stderr: string }

const CONNECT_TIMEOUT_MS = 45_000
const PROBE_TIMEOUT_MS = 20_000
const STATUS_TIMEOUT_MS = 10_000
const COMMAND_TIMEOUT_MS = 25_000
const ANSI = /\u001b\[[0-9;]*m/g

function clean(value: string): string {
  return value.replace(ANSI, "").trim()
}

function oneLine(value: string): string {
  const text = clean(value).replace(/\r?\n/g, " | ")
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// The gateways count a free limit per network, not per interface address:
// IPv6 by /64 (WARP hands out many hosts inside one) and IPv4 by /24 (a WARP
// pool hands out neighbouring addresses). Rotation only counts when that
// network changes.
function networkKey(ip: string): string {
  if (ip.includes(":")) return ip.toLowerCase().split(":").slice(0, 4).join(":")
  return ip.split(".").slice(0, 3).join(".")
}

function which(name: string): string | null {
  const pathValue = process.env.PATH ?? ""
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue
    for (const suffix of suffixes) {
      const candidate = path.join(dir, name + suffix)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

// `warp-cli registration delete|new` makes the Cloudflare client raise its
// window, which steals focus from whatever the user is doing. The window is
// only a front-end: the daemon keeps working while it is hidden, so rotation
// quietly puts it back the way it found it.
const WARP_UI_PROCESS = "Cloudflare WARP"

const PS_UI_STATE = `$ErrorActionPreference='SilentlyContinue'
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);' -Name U -Namespace Rotator
$p = Get-Process -Name '${WARP_UI_PROCESS}' | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($p -and [Rotator.U]::IsWindowVisible($p.MainWindowHandle)) { 'visible' } else { 'hidden' }`

const PS_UI_HIDE = `$ErrorActionPreference='SilentlyContinue'
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);' -Name U -Namespace Rotator
$p = Get-Process -Name '${WARP_UI_PROCESS}' | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($p) { [Rotator.U]::ShowWindow($p.MainWindowHandle, 0) | Out-Null; 'hidden' } else { 'absent' }`

function powershell(script: string, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 128 * 1024, encoding: "utf8" },
      (error, stdout) => resolve(error && !stdout ? "" : clean(String(stdout ?? "")).trim()),
    )
  })
}

async function warpUiVisible(): Promise<boolean | null> {
  if (process.platform !== "win32") return null
  const output = await powershell(PS_UI_STATE)
  if (output.includes("visible")) return true
  if (output.includes("hidden")) return false
  return null
}

async function hideWarpUi(): Promise<void> {
  if (process.platform !== "win32") return
  const output = await powershell(PS_UI_HIDE)
  if (output.length > 0) diag(`[warp] client window ${output}`)
}

export function warpClientPath(): string | null {
  if (process.platform !== "win32") return null
  const candidates = [
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Cloudflare", "Cloudflare WARP", "Cloudflare WARP.exe"),
    process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Cloudflare", "Cloudflare WARP", "Cloudflare WARP.exe"),
  ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return null
}

// A registration recycle is the one WARP operation that raises the client
// window. With the client process stopped the daemon still works, so a
// guaranteed rotation runs with no window at all; the client is started again
// afterwards and its window hidden.
async function closeWarpClient(): Promise<boolean> {
  if (process.platform !== "win32") return false
  const running = await new Promise<boolean>((resolve) => {
    execFile("tasklist", ["/FI", "IMAGENAME eq Cloudflare WARP.exe", "/NH"], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      resolve(!error && /Cloudflare WARP\.exe/i.test(String(stdout ?? "")))
    })
  })
  if (!running) return false
  await new Promise<void>((resolve) => {
    execFile("taskkill", ["/IM", "Cloudflare WARP.exe", "/F"], { windowsHide: true, timeout: 10_000 }, () => resolve())
  })
  diag("[warp] client closed for rotation")
  await sleep(400)
  return true
}

async function reopenWarpClient(wasRunning: boolean): Promise<void> {
  if (!wasRunning || process.platform !== "win32") return
  const exe = warpClientPath()
  if (!exe) return
  try {
    const child = spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: true })
    child.unref()
    diag("[warp] client restarted after rotation")
  } catch (error) {
    diag(`[warp] client restart failed: ${String(error)}`)
    return
  }
  // Give it a moment to build its window, then hide it twice: the first pass
  // catches the startup window, the second a late one.
  await sleep(1_200)
  await hideWarpUi()
  await sleep(1_000)
  await hideWarpUi()
}

export function warpBinaryPath(): string | null {
  const configured = process.env.ROTATOR_WARP_BIN?.trim()
  const candidates = [
    configured,
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
    process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
  ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return which("warp-cli")
}

export function warpAvailable(): boolean {
  return warpBinaryPath() !== null
}

function runWarp(warp: string, args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      warp,
      ["--accept-tos", ...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === "number"
              ? (error as { code: number }).code
              : 1
        resolve({ code, stdout: clean(String(stdout ?? "")), stderr: clean(String(stderr ?? "")) })
      },
    )
  })
}

function parseStatus(raw: string): WarpState {
  const text = clean(raw)
  if (/Status update:\s*Connected/i.test(text) && !/Connecting/i.test(text)) return "connected"
  if (/Status update:\s*Connecting/i.test(text) || /Performing connectivity checks/i.test(text)) return "connecting"
  if (/Status update:\s*Disconnected/i.test(text)) return "disconnected"
  return "unknown"
}

async function readStatus(warp: string): Promise<WarpStatus> {
  const result = await runWarp(warp, ["status"], STATUS_TIMEOUT_MS)
  const raw = result.stdout || result.stderr
  return { state: parseStatus(raw), raw: oneLine(raw) }
}

export async function readWarpStatus(): Promise<WarpStatus | undefined> {
  const warp = warpBinaryPath()
  if (!warp) return undefined
  return readStatus(warp)
}

async function waitForState(warp: string, wanted: WarpState, timeoutMs: number): Promise<WarpStatus> {
  const deadline = Date.now() + timeoutMs
  let status = await readStatus(warp)
  while (status.state !== wanted && Date.now() < deadline) {
    await sleep(750)
    status = await readStatus(warp)
  }
  return status
}

async function registrationMissing(warp: string): Promise<boolean> {
  const result = await runWarp(warp, ["registration", "show"], STATUS_TIMEOUT_MS)
  return result.code !== 0 && /missing registration/i.test(`${result.stdout}\n${result.stderr}`)
}

async function ensureConnected(warp: string, steps: string[], timeoutMs: number): Promise<WarpStatus> {
  const current = await readStatus(warp)
  steps.push(`status before connect=${current.state}`)
  if (current.state === "connected") return current

  if (await registrationMissing(warp)) {
    const created = await runWarp(warp, ["registration", "new"], 35_000)
    steps.push(`registration new (bootstrap) code=${created.code} out=${oneLine(created.stdout || created.stderr)}`)
  }

  const connected = await runWarp(warp, ["connect"], 20_000)
  steps.push(`connect code=${connected.code} out=${oneLine(connected.stdout || connected.stderr)}`)
  return waitForState(warp, "connected", timeoutMs)
}

export type WarpEnsureOutcome =
  | { status: "connected"; wasConnected: boolean; raw: string }
  | { status: "failed"; reason: string; raw: string }
  | { status: "skipped"; reason: string }

export async function ensureWarpConnected(): Promise<WarpEnsureOutcome> {
  const warp = warpBinaryPath()
  if (!warp) return { status: "skipped", reason: "warp-cli not installed" }
  const steps: string[] = []
  try {
    const before = await readStatus(warp)
    const status = await ensureConnected(warp, steps, CONNECT_TIMEOUT_MS)
    if (status.state === "connected") {
      diag(`[warp] ensure connected was=${before.state}`)
      return { status: "connected", wasConnected: before.state === "connected", raw: status.raw }
    }
    diag(`[warp] ensure failed was=${before.state} now=${status.state}`)
    return { status: "failed", reason: `WARP status is ${status.state}`, raw: status.raw }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    diag(`[warp] ensure threw: ${message}`)
    return { status: "failed", reason: message, raw: steps.join(" | ") }
  }
}

export async function disconnectWarp(): Promise<{ ok: boolean; detail: string }> {
  const warp = warpBinaryPath()
  if (!warp) return { ok: false, detail: "warp-cli not installed" }
  const current = await readStatus(warp)
  if (current.state === "disconnected") return { ok: true, detail: "already disconnected" }
  const result = await runWarp(warp, ["disconnect"], 15_000)
  const status = await waitForState(warp, "disconnected", 15_000)
  return {
    ok: status.state === "disconnected",
    detail: status.state === "disconnected" ? "disconnected" : oneLine(result.stdout || result.stderr || status.raw),
  }
}

export type WarpRotationOptions = {
  probeIp: () => Promise<string | null>
  connectTimeoutMs?: number
  probeTimeoutMs?: number
}

// Fallback only: a fresh registration guarantees a new identity but raises the
// Cloudflare client window, which the caller suppresses when it was closed.
async function recycleRegistration(
  warp: string,
  step: (line: string) => void,
  uiWasVisible: boolean | null,
): Promise<boolean> {
  await runWarp(warp, ["disconnect"], 15_000)
  const down = await waitForState(warp, "disconnected", 15_000)
  step(`disconnected status=${down.state}`)

  const show = await runWarp(warp, ["registration", "show"], STATUS_TIMEOUT_MS)
  const freeAccount = /Account type:\s*Free/i.test(`${show.stdout}\n${show.stderr}`)
  if (!freeAccount) {
    step("registration keep: account is not a free consumer registration")
    return false
  }

  let rotated = false
  for (let attempt = 1; attempt <= 3; attempt++) {
    const deleted = await runWarp(warp, ["registration", "delete"], 20_000)
    step(`registration delete attempt=${attempt} code=${deleted.code} out=${oneLine(deleted.stdout || deleted.stderr)}`)
    if (uiWasVisible === false) await hideWarpUi()
    if (await registrationMissing(warp)) {
      rotated = true
      break
    }
    await sleep(1_000)
  }
  if (!rotated) return false

  const created = await runWarp(warp, ["registration", "new"], 35_000)
  step(`registration new code=${created.code} out=${oneLine(created.stdout || created.stderr)}`)
  if (uiWasVisible === false) await hideWarpUi()
  return created.code === 0 || /already/i.test(`${created.stdout}\n${created.stderr}`)
}

export async function rotateWarpEgress(options: WarpRotationOptions): Promise<WarpCycleOutcome> {
  const warp = warpBinaryPath()
  if (!warp) {
    diag("[warp] rotation skipped: warp-cli not installed")
    return { status: "skipped", reason: "warp-cli not installed" }
  }

  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    diag(`[warp] ${line}`)
  }
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const probeTimeout = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS

  // Right after a reconnect the daemon can still answer from the old tunnel for
  // a moment. Only report an address the probe returned twice in a row.
  async function settledIp(timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs
    let last: string | null = null
    for (;;) {
      const ip = await options.probeIp()
      if (ip) {
        if (last === ip) return ip
        last = ip
      }
      if (Date.now() >= deadline) return last
      await sleep(1_200)
    }
  }
  let ipBefore: string | null = null
  let lastStep = "prepare"
  // Remembered up front: a window the user had open stays open after rotation.
  const uiWasVisible = await warpUiVisible()
  step(`client window before=${uiWasVisible === null ? "unknown" : uiWasVisible ? "visible" : "hidden"}`)

  try {
    const initial = await ensureConnected(warp, steps, connectTimeout)
    step(`initial status=${initial.state}`)
    if (initial.state !== "connected") {
      return { status: "failed", step: "connect", error: `WARP did not reach Connected (status: ${initial.state})`, steps }
    }

    ipBefore = await options.probeIp()
    step(`ip_before=${ipBefore ?? "unknown"}`)

    // Two silent key rotations first; they are instant and keep the window out
    // of the picture entirely.
    const cycles = ipBefore ? 2 : 1
    let ipAfter: string | null = null

    for (let cycle = 1; cycle <= cycles; cycle++) {
      if (cycle > 1) step(`cycle ${cycle}: previous network repeated`)

      lastStep = "rotate-keys"
      const rotated = await runWarp(warp, ["tunnel", "rotate-keys"], 20_000)
      step(`rotate-keys cycle=${cycle} code=${rotated.code} out=${oneLine(rotated.stdout || rotated.stderr)}`)
      if (rotated.code !== 0) {
        step("rotate-keys failed; recycling the free registration")
        await recycleRegistration(warp, step, uiWasVisible)
      }

      lastStep = "connect"
      let up = await waitForState(warp, "connected", connectTimeout)
      if (up.state === "disconnected") {
        await runWarp(warp, ["connect"], 20_000)
        up = await waitForState(warp, "connected", connectTimeout)
      }
      if (up.state !== "connected") {
        await runWarp(warp, ["disconnect"], 10_000)
        await runWarp(warp, ["connect"], 20_000)
        up = await waitForState(warp, "connected", connectTimeout)
        step(`connect retry status=${up.state}`)
      }
      if (uiWasVisible === false) await hideWarpUi()
      if (up.state !== "connected") {
        await runWarp(warp, ["connect"], 10_000)
        return {
          status: "failed",
          step: "connect",
          error: `WARP status is ${up.state} after reconnect`,
          ip_before: ipBefore,
          steps,
        }
      }

      ipAfter = await settledIp(probeTimeout)
      step(`ip_after=${ipAfter ?? "unknown"}`)

      if (!ipAfter) continue
      if (!ipBefore) return { status: "unverified", ip_before: null, ip_after: ipAfter, steps }
      if (networkKey(ipAfter) !== networkKey(ipBefore)) {
        if (uiWasVisible === false) await hideWarpUi()
        return { status: "rotated", ip_before: ipBefore, ip_after: ipAfter, steps }
      }
    }

    if (!ipBefore || !ipAfter) return { status: "unverified", ip_before: ipBefore, ip_after: ipAfter, steps }

    // Key rotation kept the same network: recycle the registration for a new
    // identity, with the client process stopped so no window can appear while
    // the registration is rebuilt.
    lastStep = "registration-recycle"
    const clientRunning = await closeWarpClient()
    let recycled = false
    try {
      recycled = await recycleRegistration(warp, step, clientRunning ? false : uiWasVisible)
    } finally {
      await reopenWarpClient(clientRunning)
    }
    step(`registration recycle=${recycled ? "ok" : "failed"}`)
    if (!recycled) return { status: "same_ip", ip_before: ipBefore, ip_after: ipAfter, steps }

    await runWarp(warp, ["connect"], 20_000)
    const up = await waitForState(warp, "connected", connectTimeout)
    step(`status after recycle=${up.state}`)
    if (up.state !== "connected") {
      return { status: "failed", step: "connect", error: `WARP status is ${up.state} after recycle`, ip_before: ipBefore, steps }
    }

    ipAfter = await settledIp(probeTimeout)
    step(`ip_after recycle=${ipAfter ?? "unknown"}`)
    if (!ipAfter) return { status: "unverified", ip_before: ipBefore, ip_after: null, steps }
    if (networkKey(ipAfter) === networkKey(ipBefore)) {
      return { status: "same_ip", ip_before: ipBefore, ip_after: ipAfter, steps }
    }
    return { status: "rotated", ip_before: ipBefore, ip_after: ipAfter, steps }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    step(`exception step=${lastStep} error=${message}`)
    try {
      await runWarp(warp, ["connect"], 10_000)
    } catch {
      /* best effort */
    }
    return { status: "failed", step: lastStep, error: message, ip_before: ipBefore, steps }
  }
}
