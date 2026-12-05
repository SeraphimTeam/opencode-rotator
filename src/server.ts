import { Plugin } from "@opencode/plugin"
import { Rotator, type ConfigureInput, type Mode } from "./rpc"
import * as engine from "./core/egress"
import { diag, warn } from "./core/log"

// Server half of Rotator. The footer's RPC calls land here; the engine decides
// which egress carries opencode.ai model traffic and rotates it on quota
// refusals. WARP is system-wide; Tor and proxy routing is scoped to opencode.ai.

type Input = Record<string, unknown>

function modeOf(input: Input): Mode {
  const value = input.mode
  return value === "warp" || value === "tor" || value === "proxy" || value === "none" ? value : "warp"
}

function configureOf(input: Input): ConfigureInput {
  const patch: ConfigureInput = {}
  if (typeof input.proxyUrl === "string") patch.proxyUrl = input.proxyUrl
  if (typeof input.torPath === "string") patch.torPath = input.torPath
  if (typeof input.maxPerHour === "number") patch.maxPerHour = input.maxPerHour
  if (typeof input.fallbackEnabled === "boolean") patch.fallbackEnabled = input.fallbackEnabled
  if (input.fallbackProvider === "auto" || input.fallbackProvider === "pollinations" || input.fallbackProvider === "deepseek") {
    patch.fallbackProvider = input.fallbackProvider
  }
  if (typeof input.fallbackUrl === "string") patch.fallbackUrl = input.fallbackUrl
  if (typeof input.fallbackModel === "string") patch.fallbackModel = input.fallbackModel
  if (typeof input.fallbackKey === "string") patch.fallbackKey = input.fallbackKey
  if (Array.isArray(input.pool)) {
    patch.pool = input.pool
      .filter((entry): entry is { match: string; keys: string[] } => Boolean(entry) && typeof entry === "object")
      .map((entry) => ({
        match: String((entry as { match?: unknown }).match ?? ""),
        keys: Array.isArray((entry as { keys?: unknown }).keys)
          ? ((entry as { keys: unknown[] }).keys.filter((key): key is string => typeof key === "string"))
          : [],
      }))
  }
  return patch
}

function reasonOf(input: Input, fallback: string): string {
  return typeof input.reason === "string" && input.reason.length > 0 ? input.reason : fallback
}

export default Plugin.define({
  id: "opencode-rotator",
  async setup(ctx) {
    diag("[server] setup started")

    let registration: Awaited<ReturnType<typeof ctx.rpc.register>> | undefined
    try {
      registration = await ctx.rpc.register(Rotator, {
        status: async () => engine.status() as unknown as Record<string, unknown>,
        setMode: async (input) => engine.setMode(modeOf(input as Input)) as unknown as Record<string, unknown>,
        setAutoRotate: async (input) =>
          engine.setAutoRotate((input as Input).enabled === true) as unknown as Record<string, unknown>,
        setPaused: async (input) =>
          engine.setPaused((input as Input).paused === true) as unknown as Record<string, unknown>,
        configure: async (input) => engine.configure(configureOf(input as Input)) as unknown as Record<string, unknown>,
        rotate: async (input) => engine.rotate(reasonOf(input as Input, "manual")) as unknown as Record<string, unknown>,
        reset: async (input) => engine.reset(reasonOf(input as Input, "reset")) as unknown as Record<string, unknown>,
        probe: async () => engine.refresh() as unknown as Record<string, unknown>,
        getPool: async () => ({ rings: engine.poolRings() }) as unknown as Record<string, unknown>,
      })
      diag("[server] rpc registered")
    } catch (error) {
      warn("[server] RPC registration failed", error)
      return
    }

    engine.onChange(() => {
      void syncRoute()
      void registration?.events
        .emit("status", engine.status() as unknown as Record<string, unknown>)
        .catch((error) => {
          diag(`[server] status event failed: ${String(error)}`)
        })
    })

    // The provider registry is the only place that changes where model traffic
    // physically goes: point the opencode provider's base URL at the relay while
    // Tor or a proxy is selected, and back when it is not.
    const OPENCODE_PROVIDER = "opencode"
    const FALLBACK_BASE = "https://opencode.ai/inference/openai/v1"
    let upstreamBase: string | null = null
    let appliedBase: string | null = null
    let syncing = false

    try {
      await ctx.provider.transform((editor) => {
        const record = editor.get(OPENCODE_PROVIDER)
        const current = record?.provider.settings?.baseURL
        if (!upstreamBase && typeof current === "string") {
          try {
            const host = new URL(current).hostname.toLowerCase()
            if (host === "opencode.ai" || host.endsWith(".opencode.ai")) upstreamBase = current
          } catch {
            /* not a URL; leave it alone */
          }
        }
        const target = appliedBase
        editor.update(OPENCODE_PROVIDER, (provider) => {
          if (!provider.settings || typeof provider.settings.baseURL !== "string") return
          provider.settings = { ...provider.settings, baseURL: target ?? upstreamBase ?? FALLBACK_BASE }
        })
      })
      diag("[server] provider route transform registered")
    } catch (error) {
      warn("[server] provider transform failed", error)
    }

    async function syncRoute(): Promise<void> {
      if (syncing) return
      syncing = true
      try {
        const desired = await engine.providerBaseFor(upstreamBase ?? FALLBACK_BASE)
        if (desired === appliedBase) return
        appliedBase = desired
        await ctx.provider.reload()
        diag(`[route] provider base ${desired ? "-> relay" : "-> direct"}`)
      } catch (error) {
        warn("[server] provider route sync failed", error)
      } finally {
        syncing = false
      }
    }

    void syncRoute()

    const disposers: Array<() => Promise<void> | void> = []

    try {
      const hook = await ctx.aisdk.hook("sdk", (event) => {
        engine.hookSdk({
          model: event.model,
          package: event.package,
          options: event.options as Record<string, unknown>,
          sdk: event.sdk,
        })
      })
      disposers.push(() => hook.dispose())
      diag("[server] aisdk hook attached")
    } catch (error) {
      warn("[server] aisdk hook failed", error)
    }

    try {
      const hook = await ctx.session.hook("http.response", (event) => {
        // The engine mutates the event itself: a replacement response only
        // reaches the host if it lands on the object the host will read.
        return engine.hookHttpResponse(event as unknown as engine.HttpResponseEvent)
      })
      disposers.push(() => hook.dispose())
      diag("[server] http.response hook attached")
    } catch (error) {
      warn("[server] http.response hook failed", error)
    }

    try {
      const hook = await ctx.session.hook("http.request", (event) => {
        engine.hookHttpRequest({ request: event.request })
      })
      disposers.push(() => hook.dispose())
      diag("[server] http.request hook attached")
    } catch (error) {
      warn("[server] http.request hook failed", error)
    }

    try {
      const hook = await ctx.session.hook("model.request", (event) => {
        return engine.hookModelRequest({
          sessionID: event.sessionID,
          model: { providerID: event.model.providerID, id: event.model.id },
          baseURL: event.baseURL,
          headers: event.headers,
        })
      })
      disposers.push(() => hook.dispose())
      diag("[server] model.request hook attached")
    } catch (error) {
      warn("[server] model.request hook failed", error)
    }

    void engine.start().catch((error) => warn("[server] engine start failed", error))

    return async () => {
      engine.stop()
      engine.onChange(null)
      // Leave the provider pointed where it started, not at a loopback relay
      // that is about to close.
      try {
        if (appliedBase !== null) {
          appliedBase = null
          await ctx.provider.reload()
        }
      } catch {
        /* best effort */
      }
      for (const dispose of disposers.reverse()) {
        try {
          await dispose()
        } catch {
          /* best effort */
        }
      }
      try {
        await registration?.dispose()
      } catch {
        /* best effort */
      }
      diag("[server] setup disposed")
    }
  },
})
