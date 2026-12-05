# Opencode Rotator

**An egress switch for OpenCode's free gateway.** WARP, Tor, a proxy, or direct — one click in the footer, plus rotation and a fallback provider for when the free pool refuses.

![Footer](docs/footer.png)

---

## Why this exists

OpenCode's free models sit behind a gateway with a daily free-message budget and a per-request quota check. When the budget is spent the gateway answers `FreeUsageLimit` regardless of who is asking, and rotating your address does not reset it — it is a server-side bucket keyed beyond IP, account, session and User-Agent.

So the plugin does two separate things, and keeps them separate in the UI:

| Situation | What helps |
| --- | --- |
| A rate-style refusal from the free gateway | Rotate the egress and retry on a new address |
| The daily free budget is spent | Answer from a fallback provider until the pool frees up |

The footer never pretends one fixed the other: it shows `limit` and the fallback provider's name instead of implying a new IP did something.

---

## Features

- **Four egress modes** — WARP (system-wide), Tor (opencode.ai only), Proxy (HTTP or SOCKS5, opencode.ai only), None (direct).
- **Live exit address** — real IP and country, read through a fresh connection every time (a kept-alive socket would keep reporting the address it was opened with).
- **Silent WARP rotation** — `warp-cli tunnel rotate-keys` rebuilds the tunnel without ever raising the Cloudflare client window. A registration recycle is the guaranteed fallback, run with the client process stopped and restarted hidden afterwards.
- **Stop / Start** — stops the selected egress without changing which mode is selected; the chip keeps showing the address traffic actually leaves from.
- **Free-limit fallback** — detects `FreeUsageLimit` on the response, marks a short cooldown, and replays the compacted conversation against Pollinations (anonymous) or DeepSeek (your key).
- **Settings page** — proxy URL, Tor binary path, rotation cap, fallback route/model/key, and live egress state.
- **Diagnostics** — one line per decision in `~/.local/share/opencode/log/rotator.log`.

![Settings](docs/settings.png)

---

## Requirements

- OpenCode desktop **2.4.x** (the plugin targets the 2.4.5 plugin API).
- Optional: **Cloudflare WARP** for WARP mode (`warp-cli.exe`).
- Optional: **Tor** for Tor mode — point at a `tor.exe` in settings, or leave it empty and let the plugin look in `deps/tor`, `PATH` and Tor Browser's install directory.

---

## Install

```sh
git clone https://github.com/SeraphimTeam/opencode-rotator.git
cd opencode-rotator
npm install
npm run build        # dist/gui-experimental.cjs + dist/server.js
```

Register it in the global config (`~/.config/opencode/opencode.json(c)`), then restart the background service once so the server half loads:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-rotator"]
}
```

```sh
opencode service restart
opencode plugin list        # opencode-rotator should be listed
```

GUI-only rebuilds reload live in every window; server changes need the restart.

---

## Using it

The footer sits at the bottom of the OpenCode window.

| Control | What it does |
| --- | --- |
| **WARP / Tor / Proxy / None** | Selects the egress. Applies immediately and persists. |
| **Address chip** | Exit IP, country, and flags: `off` (stopped), `limit` (free pool refusing), or the fallback provider that answered last. Click to re-probe. |
| **Stop / Start** | Stops or resumes the selected egress. Stopped still shows the real direct address. |
| **Reset limit** | Clears the free-limit cooldown, then rotates the egress. |
| **Auto-rotate** | Rotates on quota refusals that rotation can actually help with. Free-limit refusals go to the fallback instead. |
| **Gear** | Opens the Rotator settings page. |

### Egress modes

- **WARP** — system-wide. The plugin makes sure WARP is connected and in full-tunnel mode; if the client reports connected while the trace says traffic is outside the tunnel, the chip shows `no tunnel`.
- **Tor** — only opencode.ai traffic is routed, through a loopback relay in front of Tor's SOCKS port. BYOK providers keep their own connection.
- **Proxy** — same scoping as Tor, for an HTTP CONNECT or SOCKS5 proxy you supply.
- **None** — direct. WARP is disconnected when you select it.

### Settings

- **Proxy URL** — `http://host:port` or `socks5://host:port`, with optional credentials.
- **Tor binary** — path to `tor.exe`; empty means auto-detect.
- **Max rotations per hour** — auto-rotation stops silently at this cap.
- **Fallback provider** — on/off, route (`Auto`, `Pollinations`, `DeepSeek`), model override, and a DeepSeek key. `Auto` uses DeepSeek when a key exists, otherwise the anonymous Pollinations endpoint.

---

## How it works

### Routing

WARP is a system tunnel, so switching it is enough. Tor and proxies need to carry model traffic themselves: the plugin points the `opencode` provider's base URL at a loopback relay that dials the real host through the chosen egress, and restores it when the mode changes or the plugin unloads. The relay pipes request and response bytes untouched, so chunked bodies and SSE streaming survive.

Probes go through the same relay on a fresh socket every time, which is why the displayed address matches an independent `curl` after a rotation.

### Rotation

1. Two silent `tunnel rotate-keys` passes. The WARP daemon rebuilds its own tunnel; the egress changes and no window appears.
2. If the new address lands on the same network (IPv6 `/64`, IPv4 `/24`), the registration is recycled for a guaranteed new identity — with the Cloudflare client process closed first, so no window can appear, and restarted hidden afterwards.
3. A probe has to return the same address twice before it is reported, so a stale tunnel reading cannot fake a rotation.

### Key pool

Every provider account carries its own quota, so a set of accounts multiplies what one account can do. A **ring** is a host (or URL prefix) plus the keys that share it:

- each request to that host is sent on the next key (`authorization: Bearer <key>`, set in the `http.request` hook);
- a key that answers with `FreeUsageLimit` / `BudgetLimit` / `GoUsageLimit` is cooled down (Retry-After clamped 30s–30min);
- the same request is replayed on the next key and the answer is swapped in before the SDK reads it.

Rings live in `~/.local/share/opencode/rotator.json` under `pool`, and are edited on the settings page. Keys are stored in plain text there — the same trade-off as any local key file.

What this is not: the plugin does not create accounts. `opencode-hop` gets its pool by driving a browser through other providers' signups; Rotator rotates keys you already own.

### Free-limit fallback

1. The outgoing request body is captured (the sidecar gzips it; it is decoded via `content-encoding`).
2. When the response says `FreeUsageLimit`, the plugin marks a cooldown — Retry-After clamped to 30s–5min, 60s default — and does **not** rotate.
3. The same conversation is replayed against the fallback provider, compacted: system prompt clipped, last six turns, images replaced with a note, tool list trimmed to file/shell/todo tools, `max_tokens` capped.
4. Fallback requests are serialised, because the anonymous endpoint serves one generation per address at a time.
5. Session-title and summary requests are deliberately not eligible, so they cannot take the fallback slot from your actual reply.

---

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Chip shows `no tunnel` | WARP is connected but not tunnelling. Set the client to full-tunnel mode (`warp-cli mode warp`). |
| Tor stays red | No `tor.exe` found. Set the path in settings, or install Tor. |
| Replies look weaker than usual | The free pool is refusing and the fallback answered — the chip names the provider. Add a DeepSeek key for a closer match. |
| Footer disappears after a service restart | Rebuild the GUI (`npm run build:gui`) or reload the window; the plugin GUI reloads on bundle changes. |
| Rotator never activates | Check `~/.local/share/opencode/log/rotator.log`, then `opencode plugin list` for `features.server: true`. |

---

## Development

```sh
npm run build        # GUI + server
npm run build:gui    # GUI only, reloads live
npm run build:server # server only, needs `opencode service restart`
npx tsc --noEmit     # typecheck
```

```
src/rpc.ts            RPC contract shared by server and GUI
src/server.ts         server plugin: RPC, session hooks, provider routing
src/gui.tsx           footer + settings page (Solid)
src/core/egress.ts    engine: modes, routing, probes, rotation
src/core/relay.ts     loopback forward relay (SOCKS / HTTP CONNECT / direct)
src/core/warp.ts      WARP control and silent rotation
src/core/tor.ts       Tor manager and SOCKS5 client
src/core/fallback.ts  free-limit cooldown and fallback provider
src/core/settings.ts  persisted settings
```

Settings live in `~/.local/share/opencode/rotator.json`; diagnostics in `~/.local/share/opencode/log/rotator.log`.

---

## Notes

- The plugin only reroutes `opencode.ai` traffic. Other providers are untouched unless they point at that host.
- The free gateway's daily budget is not something a client can reset. The fallback is the part that keeps you working through it.
- No license file is included yet.
