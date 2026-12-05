// Rotator's desktop surfaces: the window-bottom footer and its settings page.
//
// Everything here is a view over the server part's RPC. The footer reads the
// status snapshot, follows its `status` event, and calls back over the same
// contract, so the pills, the address chip and the switch always describe the
// engine that is actually carrying opencode.ai traffic.

import { For, Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { Command, Plugin, SettingsPage, Slot, Style } from "@opencode/plugin/gui"
import { Rotator, type Mode, type RotationResult, type Status } from "./rpc"
import { GearIcon, NoneIcon, PowerIcon, ProxyIcon, ResetIcon, TorIcon, WarpIcon } from "./icons"
import css from "./footer.css?inline"

const MODES: { id: Mode; label: string }[] = [
  { id: "warp", label: "WARP" },
  { id: "tor", label: "Tor" },
  { id: "proxy", label: "Proxy" },
  { id: "none", label: "None" },
]

const MODE_ICON: Record<Mode, () => JSX.Element> = {
  warp: WarpIcon,
  tor: TorIcon,
  proxy: ProxyIcon,
  none: NoneIcon,
}

const SETTINGS_PAGE = "rotator"
const BUSY_PHASES = new Set(["connecting", "probing", "rotating"])

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  const message = String(error)
  return message.length > 220 ? `${message.slice(0, 220)}…` : message
}

function labelOf(mode: Mode): string {
  return MODES.find((item) => item.id === mode)?.label.toUpperCase() ?? "—"
}

function rotationTitle(result: RotationResult): string {
  switch (result.status) {
    case "rotated":
      return "Egress rotated"
    case "same_ip":
      return "New tunnel, same exit address"
    case "unverified":
      return "Rotation unverified"
    case "skipped":
      return "Rotation skipped"
    case "failed":
      return "Rotation failed"
  }
}

function rotationDetail(result: RotationResult): string | undefined {
  if (result.error) return result.error
  if (result.reason) return result.reason
  if (result.ipBefore && result.ipAfter) return `${result.ipBefore} → ${result.ipAfter}`
  if (result.ipAfter) return `exit ${result.ipAfter}`
  return result.steps.length > 0 ? result.steps.join(" · ") : undefined
}

export default Plugin.define({
  setup(ctx) {
    const [status, setStatus] = createSignal<Status | null>(null)
    const [failure, setFailure] = createSignal<string | null>(null)
    const [pending, setPending] = createSignal<Mode | null>(null)
    const [rotating, setRotating] = createSignal(false)
    const [toggling, setToggling] = createSignal(false)
    const [saving, setSaving] = createSignal(false)
    const [note, setNote] = createSignal<string | null>(null)

    const rpc = () => ctx.client.rpc(Rotator)

    function apply(next: unknown) {
      const value = next as Status | null
      if (!value) return
      setStatus(value)
      setFailure(null)
    }

    async function load() {
      try {
        apply(await rpc().status({}))
      } catch (error) {
        setFailure(errorMessage(error))
      }
    }

    // The client changes when the desktop server restarts, and RPC events are
    // live only. Rebinding on every poll keeps the footer honest across restarts.
    let bound: unknown = null
    let unsubscribe: (() => void) | null = null

    function bindEvents() {
      const client = ctx.client
      if (client === bound && unsubscribe) return
      unsubscribe?.()
      unsubscribe = null
      bound = client
      try {
        unsubscribe = client.rpc(Rotator).events.on("status", (event) => {
          apply(event.data)
        })
      } catch (error) {
        setFailure(errorMessage(error))
      }
    }

    function release() {
      unsubscribe?.()
      unsubscribe = null
      bound = null
    }

    onMount(() => {
      bindEvents()
      void load()
    })

    const timer = setInterval(() => {
      if (rotating() || pending()) return
      bindEvents()
      void load()
    }, 15_000)

    onCleanup(() => {
      clearInterval(timer)
      release()
    })

    async function chooseMode(mode: Mode) {
      if (pending() || rotating()) return
      setPending(mode)
      setFailure(null)
      try {
        apply(await rpc().setMode({ mode }))
      } catch (error) {
        setFailure(errorMessage(error))
      } finally {
        setPending(null)
      }
    }

    async function setAutoRotate(enabled: boolean) {
      try {
        apply(await rpc().setAutoRotate({ enabled }))
      } catch (error) {
        setFailure(errorMessage(error))
      }
    }

    async function togglePaused(paused: boolean) {
      if (pending() || rotating() || toggling()) return
      setToggling(true)
      setFailure(null)
      try {
        apply(await rpc().setPaused({ paused }))
      } catch (error) {
        setFailure(errorMessage(error))
      } finally {
        setToggling(false)
      }
    }

    async function rotate(reason: string) {
      if (rotating()) return
      setRotating(true)
      setFailure(null)
      const toast = ctx.toast.show({ variant: "loading", title: "Rotating egress…", persistent: true })
      try {
        const result = (await rpc().rotate({ reason })) as RotationResult
        toast.dismiss()
        ctx.toast.show({
          variant: result.status === "rotated" ? "success" : result.status === "failed" ? "error" : "default",
          title: rotationTitle(result),
          description: rotationDetail(result),
        })
        await load()
      } catch (error) {
        toast.dismiss()
        const message = errorMessage(error)
        setFailure(message)
        ctx.toast.show({ variant: "error", title: "Rotation failed", description: message })
      } finally {
        setRotating(false)
      }
    }

    async function resetLimit() {
      if (rotating()) return
      setRotating(true)
      setFailure(null)
      const toast = ctx.toast.show({ variant: "loading", title: "Clearing the free limit…", persistent: true })
      try {
        const result = (await rpc().reset({ reason: "manual" })) as RotationResult
        toast.dismiss()
        ctx.toast.show({
          variant: result.status === "rotated" ? "success" : result.status === "failed" ? "error" : "default",
          title: rotationTitle(result),
          description: rotationDetail(result),
        })
        await load()
      } catch (error) {
        toast.dismiss()
        const message = errorMessage(error)
        setFailure(message)
        ctx.toast.show({ variant: "error", title: "Reset failed", description: message })
      } finally {
        setRotating(false)
      }
    }

    async function save() {
      const limit = Number(maxPerHour().trim())
      if (maxPerHour().trim() && (!Number.isFinite(limit) || limit < 1)) {
        setNote("Max rotations per hour must be 1 or more.")
        return
      }
      setSaving(true)
      setNote(null)
      try {
        const next = (await rpc().configure({
          proxyUrl: proxyUrl().trim(),
          torPath: torPath().trim(),
          maxPerHour: Number.isFinite(limit) && limit >= 1 ? limit : 30,
          fallbackEnabled: fallbackEnabled(),
          fallbackProvider: fallbackProvider() as "auto" | "pollinations" | "deepseek",
          fallbackModel: fallbackModel().trim(),
          fallbackKey: fallbackKey().trim(),
          pool: rings(),
        })) as Status
        apply(next)
        setProxyUrl(next.proxyUrl)
        setTorPath(next.torPath)
        setMaxPerHour(String(next.rotation.maxPerHour))
        setNote("Saved.")
      } catch (error) {
        setNote(errorMessage(error))
      } finally {
        setSaving(false)
      }
    }

    const [proxyUrl, setProxyUrl] = createSignal("")
    const [torPath, setTorPath] = createSignal("")
    const [maxPerHour, setMaxPerHour] = createSignal("30")
    const [fallbackEnabled, setFallbackEnabled] = createSignal(true)
    const [fallbackProvider, setFallbackProvider] = createSignal<string>("auto")
    const [fallbackModel, setFallbackModel] = createSignal("")
    const [fallbackKey, setFallbackKey] = createSignal("")
    const [rings, setRings] = createSignal<Array<{ match: string; keys: string[] }>>([])
    const [ringMatch, setRingMatch] = createSignal("")
    const [ringKeys, setRingKeys] = createSignal("")
    let seeded = false

    createEffect(() => {
      const snapshot = status()
      if (!snapshot || seeded) return
      setProxyUrl(snapshot.proxyUrl)
      setTorPath(snapshot.torPath)
      setMaxPerHour(String(snapshot.rotation.maxPerHour))
      setFallbackEnabled(snapshot.fallback.enabled)
      setFallbackProvider(snapshot.fallback.provider)
      seeded = true
    })

    function lastRotation(): string {
      const snapshot = status()
      if (!snapshot?.rotation.lastAt) return "No rotation yet"
      const when = new Date(snapshot.rotation.lastAt).toLocaleTimeString()
      return `Last rotation ${when}: ${snapshot.rotation.lastResult ?? "unknown"}`
    }

    function RotatorFooter() {
      const active = () => pending() ?? status()?.mode ?? "warp"
      const paused = () => status()?.paused ?? false
      const phase = () => status()?.phase ?? "idle"
      const busy = () => pending() !== null || rotating() || toggling() || BUSY_PHASES.has(phase())
      const broken = () => failure() !== null || phase() === "error"

      const address = () => {
        if (rotating()) return "rotating…"
        if (failure() && !status()) return "offline"
        if (!status()) return "…"
        if (phase() === "connecting") return "connecting…"
        if (phase() === "probing") return "checking…"
        // Stopped still shows the address traffic leaves from: the direct one.
        return status()?.ip ?? "no address"
      }

      const chipTitle = () => {
        if (failure()) return failure() ?? ""
        const snapshot = status()
        if (!snapshot) return "Rotator is starting"
        const parts = [
          snapshot.detail ?? undefined,
          snapshot.country ? `country ${snapshot.country}` : undefined,
          snapshot.viaWarp === true ? "WARP egress" : snapshot.viaWarp === false ? "not through WARP" : undefined,
          snapshot.rotation.lastResult ? `last rotation ${snapshot.rotation.lastResult}` : undefined,
          snapshot.rotation.countLastHour > 0
            ? `${snapshot.rotation.countLastHour}/${snapshot.rotation.maxPerHour} rotations this hour`
            : undefined,
        ].filter((part): part is string => Boolean(part))
        return parts.join(" · ")
      }

      return (
        <div class="rotator-footer" data-mode={active()} data-busy={busy() ? "on" : "off"}>
          <div class="rotator-modes" role="radiogroup" aria-label="Proxy mode">
            <For each={MODES}>
              {(item) => {
                const Icon = MODE_ICON[item.id]
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active() === item.id}
                    class="rotator-mode"
                    classList={{ "is-active": active() === item.id, "is-pending": pending() === item.id }}
                    disabled={pending() !== null || rotating()}
                    onClick={() => void chooseMode(item.id)}
                    title={item.label}
                  >
                    <Icon />
                    <span>{item.label}</span>
                  </button>
                )
              }}
            </For>
          </div>

          <button
            type="button"
            class="rotator-status"
            classList={{ "is-error": broken(), "is-live": !broken() && Boolean(status()) }}
            title={chipTitle()}
            onClick={() => void load()}
          >
            <span class="rotator-status-mode">{labelOf(active())}</span>
            <span class="rotator-status-divider" aria-hidden="true" />
            <span class="rotator-status-ip" aria-live="polite">
              {address()}
            </span>
            <Show when={status()?.country}>
              {(country) => <span class="rotator-status-country">{country()}</span>}
            </Show>
            <Show when={paused()}>
              <span class="rotator-status-flag is-off" title="The selected egress is stopped">
                off
              </span>
            </Show>
            <Show when={!paused() && status()?.fallback?.cooling}>
              <span class="rotator-status-flag" title="The free pool refused; answers come from the fallback provider until it lifts">
                limit
              </span>
            </Show>
            <Show when={!paused() && status()?.fallback?.lastProvider}>
              <span class="rotator-status-flag is-alt" title={`Last answer came from ${status()?.fallback?.lastProvider}`}>
                {status()?.fallback?.lastProvider}
              </span>
            </Show>
            <Show when={status()?.mode === "warp" && status()?.viaWarp === false && !paused()}>
              <span
                class="rotator-status-flag"
                title="WARP reports connected, but the trace shows traffic leaving outside the tunnel. Set the WARP client to full-tunnel mode."
              >
                no tunnel
              </span>
            </Show>
          </button>

          <div class="rotator-spacer" />

          <div class="rotator-actions">
            <button
              type="button"
              class="rotator-action rotator-power"
              classList={{ "is-paused": paused() }}
              disabled={busy()}
              onClick={() => void togglePaused(!paused())}
              title={paused() ? "Start the selected egress" : "Stop the selected egress"}
            >
              <PowerIcon />
              <span>{paused() ? "Start" : "Stop"}</span>
            </button>

            <button
              type="button"
              class="rotator-action"
              disabled={rotating() || busy() || paused() || active() === "none"}
              onClick={() => void resetLimit()}
              title={`${lastRotation()} — rotate the egress and clear the free limit`}
            >
              <ResetIcon />
              <span>{rotating() ? "Rotating…" : "Reset limit"}</span>
            </button>

            <div class="rotator-auto">
              <span>Auto-rotate</span>
              <ctx.ui.Switch
                checked={status()?.autoRotate ?? false}
                onChange={(checked) => void setAutoRotate(checked)}
                label="Auto-rotate on free-limit refusals"
                hideLabel
                disabled={!status() || rotating()}
              />
            </div>

            <button
              type="button"
              class="rotator-gear"
              aria-label="Rotator settings"
              title="Rotator settings"
              onClick={() => ctx.layout.settings(SETTINGS_PAGE)}
            >
              <GearIcon />
            </button>
          </div>
        </div>
      )
    }

    function RotatorSettings(props: { highlight?: string }) {
      const snapshot = () => status()
      const ui = ctx.ui

      onMount(async () => {
        try {
          const result = (await rpc().getPool({})) as { rings?: Array<{ match: string; keys: string[] }> }
          if (Array.isArray(result.rings)) setRings(result.rings)
        } catch {
          /* status still renders */
        }
      })

      function updateKeys(index: number, value: string) {
        const next = rings().map((ring, i) =>
          i === index ? { ...ring, keys: value.split(/[,\n]/).map((key) => key.trim()).filter(Boolean) } : ring,
        )
        setRings(next)
      }

      function addRing() {
        const match = ringMatch().trim()
        if (!match) return
        const keys = ringKeys().split(/[,\n]/).map((key) => key.trim()).filter(Boolean)
        if (!keys.length) return
        setRings([...rings(), { match, keys }])
        setRingMatch("")
        setRingKeys("")
      }

      return (
        <ui.SettingsLayout
          title="Rotator"
          description="Which egress carries opencode.ai model traffic, and how it rotates when the free limit lands."
        >
          <ui.SettingsSection
            title="Egress"
            footer={
              <div class="rotator-settings-footer">
                <ui.Button
                  variant="contrast"
                  size="small"
                  onClick={() => void save()}
                  busy={saving()}
                  disabled={!snapshot()}
                >
                  Save
                </ui.Button>
                <Show when={note()}>{(message) => <span class="rotator-settings-note">{message()}</span>}</Show>
                <Show when={failure()}>{(message) => <span class="rotator-settings-note is-error">{message()}</span>}</Show>
              </div>
            }
          >
            <ui.SettingsRow
              id="rotator-proxy"
              title="Proxy URL"
              description="HTTP or SOCKS5 proxy for the Proxy mode, e.g. socks5://127.0.0.1:1080 or http://127.0.0.1:8080."
            >
              <ui.TextInput
                label="Proxy URL"
                value={proxyUrl()}
                onInput={setProxyUrl}
                onSubmit={() => void save()}
                placeholder="socks5://127.0.0.1:1080"
                type="url"
                autofocus={props.highlight === "rotator-proxy"}
              />
            </ui.SettingsRow>

            <ui.SettingsRow
              id="rotator-tor"
              title="Tor binary"
              description="Path to tor.exe. Leave empty to look in the plugin's deps/tor, PATH, and Tor Browser."
            >
              <ui.TextInput
                label="Tor binary"
                value={torPath()}
                onInput={setTorPath}
                onSubmit={() => void save()}
                placeholder="auto-detect"
              />
            </ui.SettingsRow>

            <ui.SettingsRow
              id="rotator-cap"
              title="Max rotations per hour"
              description="Auto-rotation stops silently at this cap so a refusal can still reach you."
            >
              <ui.TextInput label="Max rotations per hour" value={maxPerHour()} onInput={setMaxPerHour} onSubmit={() => void save()} />
            </ui.SettingsRow>
          </ui.SettingsSection>

          <ui.SettingsSection
            title="Key pool"
            footer={
              <span class="rotator-settings-note">
                Each request to a matching host uses the next key. A key that answers with a quota error cools down, and the same request replays on the next one.
              </span>
            }
          >
            <For each={rings()}>
              {(ring, index) => (
                <ui.SettingsRow
                  id={`rotator-ring-${index()}`}
                  title={ring.match}
                  description={`${ring.keys.length} key${ring.keys.length === 1 ? "" : "s"}`}
                >
                  <div class="rotator-ring">
                    <ui.TextInput
                      label={`Keys for ${ring.match}`}
                      value={ring.keys.join(", ")}
                      onInput={(value) => updateKeys(index(), value)}
                      placeholder="key1, key2"
                    />
                    <ui.Button variant="ghost" size="small" onClick={() => setRings(rings().filter((_, i) => i !== index()))}>
                      Remove
                    </ui.Button>
                  </div>
                </ui.SettingsRow>
              )}
            </For>
            <ui.SettingsRow id="rotator-ring-add" title="Add a ring" description="Host or URL prefix, and the keys that share it.">
              <div class="rotator-ring">
                <ui.TextInput label="Host" value={ringMatch()} onInput={setRingMatch} placeholder="https://tokenharbor.ai" />
                <ui.TextInput label="Keys" value={ringKeys()} onInput={setRingKeys} placeholder="key1, key2" />
                <ui.Button variant="neutral" size="small" onClick={addRing}>
                  Add
                </ui.Button>
              </div>
            </ui.SettingsRow>
          </ui.SettingsSection>
          <ui.SettingsSection
            title="When the free limit hits"
            footer={<span class="rotator-settings-note">The free pool is a server-side bucket; rotations cannot reset it. A fallback provider answers instead.</span>}
          >
            <ui.SettingsRow
              id="rotator-fallback"
              title="Fallback provider"
              description="Answer from another OpenAI-compatible provider while opencode.ai refuses the free pool."
            >
              <ui.Switch label="Fallback provider" hideLabel checked={fallbackEnabled()} onChange={setFallbackEnabled} />
            </ui.SettingsRow>
            <ui.SettingsRow
              id="rotator-fallback-provider"
              title="Route"
              description="auto uses DeepSeek when a key is set, else the anonymous Pollinations endpoint."
            >
              <ui.Select
                label="Fallback route"
                options={[
                  { value: "auto", label: "Auto" },
                  { value: "pollinations", label: "Pollinations (anonymous)" },
                  { value: "deepseek", label: "DeepSeek (key)" },
                ]}
                value={fallbackProvider()}
                onChange={(value) => setFallbackProvider(value)}
              />
            </ui.SettingsRow>
            <ui.SettingsRow id="rotator-fallback-model" title="Model" description="Empty uses the route default: openai, or deepseek-chat.">
              <ui.TextInput label="Fallback model" value={fallbackModel()} onInput={setFallbackModel} placeholder="auto" />
            </ui.SettingsRow>
            <ui.SettingsRow id="rotator-fallback-key" title="DeepSeek key" description="Used only for the DeepSeek route; stored in rotator.json on this machine.">
              <ui.TextInput label="DeepSeek key" value={fallbackKey()} onInput={setFallbackKey} placeholder="sk-…" type="password" />
            </ui.SettingsRow>
          </ui.SettingsSection>

          <ui.SettingsSection title="Live state">
            <ui.SettingsRow title="Exit address" description={snapshot()?.detail ?? "No detail from the engine yet."}>
              <span class="rotator-settings-value">
                {snapshot()?.ip ?? "—"} {snapshot()?.country ? `(${snapshot()?.country})` : ""}
              </span>
            </ui.SettingsRow>
            <ui.SettingsRow title="Cloudflare WARP" description={snapshot()?.warp.detail ?? "warp-cli not installed"}>
              <span class="rotator-settings-value">
                {snapshot()?.warp.available ? snapshot()?.warp.state : "not installed"}
              </span>
            </ui.SettingsRow>
            <ui.SettingsRow title="Tor" description={snapshot()?.tor.detail ?? "Not started"}>
              <span class="rotator-settings-value">
                {snapshot()?.tor.available ? (snapshot()?.tor.running ? "running" : "available") : "not found"}
              </span>
            </ui.SettingsRow>
            <ui.SettingsRow title="Rotations this hour" description={lastRotation()}>
              <span class="rotator-settings-value">
                {snapshot()?.rotation.countLastHour ?? 0}/{snapshot()?.rotation.maxPerHour ?? 30}
              </span>
            </ui.SettingsRow>
          </ui.SettingsSection>
        </ui.SettingsLayout>
      )
    }

    ctx.add(Style, css)

    ctx.add(Slot, {
      at: "window.bottom",
      render: () => <RotatorFooter />,
    })

    ctx.add(SettingsPage, {
      id: SETTINGS_PAGE,
      title: "Rotator",
      entries: [
        { id: "rotator-proxy", title: "Rotator proxy URL", keywords: "proxy socks http egress" },
        { id: "rotator-tor", title: "Rotator Tor binary", keywords: "tor onion path" },
        { id: "rotator-cap", title: "Rotator rotation cap", keywords: "auto rotate limit hour" },
      ],
      render: (input) => <RotatorSettings highlight={input.target} />,
    })

    ctx.add(Command, () => ({
      id: "rotate",
      title: "Rotator: rotate egress",
      description: "Rotate WARP, Tor, or the configured proxy and retry on a fresh address",
      keywords: "rotator warp tor proxy reset limit ip",
      group: "Rotator",
      enabled: status()?.mode !== "none",
      run: () => void rotate("manual"),
    }))

    ctx.add(Command, () => ({
      id: "settings",
      title: "Rotator: egress settings",
      keywords: "rotator proxy tor settings",
      group: "Rotator",
      run: () => ctx.layout.settings(SETTINGS_PAGE),
    }))
  },
})
