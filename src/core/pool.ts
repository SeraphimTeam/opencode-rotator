import { diag } from "./log"

// Key rings: this is opencode-hop's mechanic without the account farm.
//
// A ring is a set of API keys for one OpenAI-compatible base URL. Every request
// to that host is sent on the next key, and a key that answers with a quota
// error is cooled down so the request can be replayed on the next one. Each
// account on the provider carries its own quota, so the ring multiplies what
// one account can do — the same reason hop pools accounts, except the keys are
// yours.

export type PoolRing = {
  match: string
  keys: string[]
}

const COOLDOWN_DEFAULT_MS = 5 * 60_000
const COOLDOWN_MIN_MS = 30_000
const COOLDOWN_MAX_MS = 30 * 60_000

// key -> epoch ms until which it is skipped
const cooldowns = new Map<string, number>()
// ring match -> round-robin cursor
const cursors = new Map<string, number>()

function now(): number {
  return Date.now()
}

export function normaliseRing(ring: PoolRing): PoolRing {
  return {
    match: ring.match.trim().replace(/\/$/, ""),
    keys: ring.keys.map((key) => key.trim()).filter((key) => key.length > 0),
  }
}

export function ringFor(url: string, rings: PoolRing[]): PoolRing | null {
  let best: PoolRing | null = null
  for (const ring of rings) {
    if (!ring.match || ring.keys.length === 0) continue
    if (!url.startsWith(ring.match)) continue
    if (!best || ring.match.length > best.match.length) best = ring
  }
  return best
}

function cooling(key: string): boolean {
  const until = cooldowns.get(key)
  if (until === undefined) return false
  if (until <= now()) {
    cooldowns.delete(key)
    return false
  }
  return true
}

export type KeyPick = { key: string; index: number }

export function pickKey(ring: PoolRing): KeyPick | null {
  const total = ring.keys.length
  if (total === 0) return null
  const start = cursors.get(ring.match) ?? 0
  for (let step = 0; step < total; step++) {
    const index = (start + step) % total
    const key = ring.keys[index]
    if (!cooling(key)) {
      cursors.set(ring.match, (index + 1) % total)
      return { key, index }
    }
  }
  return null
}

export function coolKey(ring: PoolRing, key: string, retryAfter?: string | null): void {
  const seconds = Number(retryAfter ?? "")
  const hinted = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : COOLDOWN_DEFAULT_MS
  const wait = Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, hinted))
  cooldowns.set(key, now() + wait)
  diag(`[pool] ${ring.match}: key #${ring.keys.indexOf(key) + 1} cooling ${Math.round(wait / 1_000)}s`)
}

export function clearCooldowns(): void {
  cooldowns.clear()
  cursors.clear()
  diag("[pool] cooldowns cleared")
}

export type RingStatus = {
  match: string
  keys: number
  cooling: number
  next: number | null
}

export function ringStatus(rings: PoolRing[]): RingStatus[] {
  return rings.map((ring) => {
    const coolingCount = ring.keys.filter((key) => cooling(key)).length
    const pick = pickKey(ring)
    return {
      match: ring.match,
      keys: ring.keys.length,
      cooling: coolingCount,
      next: pick ? pick.index + 1 : null,
    }
  })
}
