import { diag } from "./log"

// The opencode.ai free pool is a single server-side bucket: the same refusal
// comes back whatever address, account, session or User-Agent asks. Nothing a
// client does resets it, so this module follows LarpCode's approach — cap the
// client-side cooldown, keep probing the free model, and answer from a fallback
// provider while the bucket refuses.
//
// Fallback providers, both OpenAI-compatible:
//   pollinations  https://text.pollinations.ai/openai  (anonymous)
//   deepseek      https://api.deepseek.com/chat/completions  (needs a key)

export type FallbackProvider = "auto" | "pollinations" | "deepseek"

export type FallbackConfig = {
  enabled: boolean
  provider: FallbackProvider
  url: string
  model: string
  key: string
}

const COOLDOWN_DEFAULT_MS = 60_000
const COOLDOWN_MIN_MS = 30_000
const COOLDOWN_MAX_MS = 5 * 60_000
const BODY_TTL_MS = 120_000
const MAX_MESSAGE_CHARS = 4_000
const MAX_SYSTEM_CHARS = 4_000
const MAX_TURNS = 6
const MAX_TOKENS = 2_048

const FALLBACK_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "shell",
  "list",
  "patch",
  "todowrite",
  "todoread",
])

let cooldownUntil = 0
let lastLimitAt = 0
let lastProvider: string | null = null
let lastProviderAt = 0

export function noteFreeLimit(retryAfter?: string | null): void {
  const seconds = Number(retryAfter ?? "")
  const hinted = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : COOLDOWN_DEFAULT_MS
  const wait = Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, hinted))
  cooldownUntil = Date.now() + wait
  lastLimitAt = Date.now()
  diag(`[fallback] free limit noted; cooling ${Math.round(wait / 1_000)}s`)
}

export function cooling(): boolean {
  return Date.now() < cooldownUntil
}

export function cooldownState() {
  return {
    cooling: cooling(),
    until: cooldownUntil > Date.now() ? cooldownUntil : null,
    lastAt: lastLimitAt > 0 ? lastLimitAt : null,
    lastProvider: lastProviderAt > Date.now() - 10 * 60_000 ? lastProvider : null,
  }
}

export function clearCooldown(): void {
  cooldownUntil = 0
  lastLimitAt = 0
  lastProvider = null
  lastProviderAt = 0
  diag("[fallback] cooldown cleared")
}

// Request bodies are captured before dispatch so a refused request can be
// replayed against a fallback provider. The same Request object is carried into
// the response hook, which beats guessing by URL when a reply and a title
// request are in flight together.
const byRequest = new WeakMap<Request, string>()
const bodies = new Map<string, Array<{ body: string; at: number }>>()

export function rememberBody(request: Request, body: string): void {
  byRequest.set(request, body)
  const now = Date.now()
  const list = bodies.get(request.url) ?? []
  list.push({ body, at: now })
  while (list.length > 4) list.shift()
  bodies.set(request.url, list)
  if (bodies.size > 64) {
    for (const [key, entries] of bodies) {
      if (!entries.length || now - entries[entries.length - 1].at > BODY_TTL_MS) bodies.delete(key)
    }
  }
}

export function takeBody(request: Request): string | null {
  const direct = byRequest.get(request)
  if (direct !== undefined) {
    byRequest.delete(request)
    return direct
  }
  const list = bodies.get(request.url)
  if (!list?.length) return null
  const entry = list.shift()
  if (!list.length) bodies.delete(request.url)
  if (!entry || Date.now() - entry.at > BODY_TTL_MS) return null
  return entry.body
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[truncated]` : text
}

function compactContent(content: unknown): unknown {
  if (typeof content === "string") return clipText(content, MAX_MESSAGE_CHARS)
  if (!Array.isArray(content)) return content
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return part
      const value = part as Record<string, unknown>
      const type = String(value.type ?? "")
      const hasImage =
        type === "image_url" ||
        type === "image" ||
        type === "input_image" ||
        (value.file as { mime_type?: string } | undefined)?.mime_type?.startsWith("image/")
      if (hasImage) return { type: "text", text: "[image omitted: the fallback provider does not accept images]" }
      if (type === "text" && typeof value.text === "string") {
        return { ...value, text: clipText(value.text, MAX_MESSAGE_CHARS) }
      }
      return part
    })
    .filter((part) => part !== undefined)
}

function compactMessages(messages: unknown[]): unknown[] {
  const system: unknown[] = []
  const rest: unknown[] = []
  for (const message of messages) {
    const role = (message as { role?: unknown } | null)?.role
    if (role === "system" || role === "developer") system.push(message)
    else rest.push(message)
  }
  const keep = rest.slice(-MAX_TURNS).map((message) => {
    if (!message || typeof message !== "object") return message
    const value = message as Record<string, unknown>
    return { ...value, content: compactContent(value.content) }
  })
  const head = system.map((message) => {
    if (!message || typeof message !== "object") return message
    const value = message as Record<string, unknown>
    return { ...value, content: clipText(String(value.content ?? ""), MAX_SYSTEM_CHARS) }
  })
  const directive = {
    role: "system",
    content: "Fallback route: the primary free model is unavailable. Answer concisely and use the tools provided.",
  }
  return [directive, ...head, ...keep]
}

function compactTools(tools: unknown): unknown[] | null {
  if (!Array.isArray(tools)) return null
  const kept = tools.filter((tool) => {
    const name = (tool as { function?: { name?: unknown } } | null)?.function?.name
    return typeof name === "string" && FALLBACK_TOOLS.has(name)
  })
  return kept.length ? kept : null
}

function rewriteBody(
  raw: string,
  config: FallbackConfig,
  provider: "pollinations" | "deepseek",
): string | null {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>
  } catch {
    diag(`[fallback] body is not JSON (${raw.length} bytes): ${raw.slice(0, 120)}`)
    return null
  }
  if (!Array.isArray(parsed.messages)) {
    diag(`[fallback] body has no messages: ${raw.slice(0, 160)}`)
    return null
  }
  const conversation = JSON.stringify(parsed.messages)
  // Title and summary helpers would take the single fallback slot from the
  // user's actual reply; leave those on the primary route.
  if (conversation.includes("You name conversations") || conversation.includes("Summarize what was done in this conversation")) {
    return null
  }

  const model =
    provider === "deepseek" ? config.model || "deepseek-chat" : config.model || "openai"
  const out: Record<string, unknown> = {
    model,
    messages: compactMessages(parsed.messages),
    stream: parsed.stream ?? true,
  }
  for (const key of ["temperature", "top_p", "stop", "response_format"]) {
    if (parsed[key] !== undefined) out[key] = parsed[key]
  }
  const tools = compactTools(parsed.tools)
  if (tools) {
    out.tools = tools
    if (parsed.tool_choice !== undefined) out.tool_choice = parsed.tool_choice
  }
  const max = parsed.max_tokens ?? parsed.max_completion_tokens
  out.max_tokens = Math.min(typeof max === "number" ? max : MAX_TOKENS, MAX_TOKENS)
  return JSON.stringify(out)
}

// Pollinations serves one anonymous generation at a time per address, and the
// app fires the reply and the session title together. Hold the slot until the
// response body has been consumed.
let tail: Promise<void> = Promise.resolve()

function lock(): Promise<() => void> {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const wait = tail
  tail = tail.then(() => gate)
  return wait.then(() => release)
}

function holdSlot(response: Response, release: () => void): Response {
  if (!response.body) {
    release()
    return response
  }
  const reader = response.body.getReader()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          release()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    cancel(reason) {
      release()
      return reader.cancel(reason)
    },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
}

async function sendFallbackRequest(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<Response> {
  const release = await lock()
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(180_000),
    })
    return holdSlot(response, release)
  } catch (error) {
    release()
    throw error
  }
}

function endpoints(config: FallbackConfig): Array<"deepseek" | "pollinations"> {
  const preferred: Array<"deepseek" | "pollinations"> =
    config.provider === "deepseek" ? ["deepseek", "pollinations"] : config.provider === "pollinations" ? ["pollinations"] : []
  if (config.provider === "auto") {
    return config.key ? ["deepseek", "pollinations"] : ["pollinations"]
  }
  return preferred
}

export function fallbackLabel(): string | null {
  return lastProviderAt > Date.now() - 10 * 60_000 ? lastProvider : null
}

export async function freeFallback(request: Request, config: FallbackConfig): Promise<Response | null> {
  if (!config.enabled) return null
  const raw = takeBody(request)
  return freeFallbackWithBody(raw, config)
}

export async function freeFallbackWithBody(raw: string | null, config: FallbackConfig): Promise<Response | null> {
  if (!config.enabled) return null
  if (!raw) {
    diag("[fallback] no captured request body; leaving the refusal in place")
    return null
  }

  for (const provider of endpoints(config)) {
    const body = rewriteBody(raw, config, provider)
    if (!body) {
      diag(`[fallback] ${provider}: request not eligible (helper prompt or unparsable body)`)
      continue
    }
    const target =
      provider === "deepseek"
        ? config.url || "https://api.deepseek.com/chat/completions"
        : config.url || "https://text.pollinations.ai/openai"
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (provider === "deepseek" && config.key) headers.authorization = `Bearer ${config.key}`
    try {
      const response = await sendFallbackRequest(target, body, headers)
      diag(`[fallback] ${provider} status=${response.status}`)
      if (!response.ok) {
        await response.body?.cancel()
        continue
      }
      lastProvider = provider
      lastProviderAt = Date.now()
      return response
    } catch (error) {
      diag(`[fallback] ${provider} failed: ${String(error)}`)
    }
  }
  return null
}
