import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { dataDir, diag } from "./log"

import type { PoolRing } from "./pool"

export type Mode = "warp" | "tor" | "proxy" | "none"

export type FallbackProvider = "auto" | "pollinations" | "deepseek"

export type Settings = {
  mode: Mode
  autoRotate: boolean
  autoRotateMaxPerHour: number
  proxyUrl: string
  torPath: string
  paused: boolean
  fallbackEnabled: boolean
  fallbackProvider: FallbackProvider
  fallbackUrl: string
  fallbackModel: string
  fallbackKey: string
  pool: PoolRing[]
}

export const DEFAULTS: Settings = {
  mode: "warp",
  autoRotate: true,
  autoRotateMaxPerHour: 30,
  proxyUrl: "",
  torPath: "",
  paused: false,
  fallbackEnabled: true,
  fallbackProvider: "auto",
  fallbackUrl: "",
  fallbackModel: "",
  fallbackKey: "",
  pool: [],
}

export function settingsPath(): string {
  return path.join(dataDir(), "rotator.json")
}

function mode(value: unknown): Mode | undefined {
  return value === "warp" || value === "tor" || value === "proxy" || value === "none" ? value : undefined
}

function provider(value: unknown): FallbackProvider | undefined {
  return value === "auto" || value === "pollinations" || value === "deepseek" ? value : undefined
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function rings(value: unknown): PoolRing[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: PoolRing[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue
    const record = entry as { match?: unknown; keys?: unknown }
    if (typeof record.match !== "string") continue
    const keys = Array.isArray(record.keys)
      ? record.keys.filter((key): key is string => typeof key === "string")
      : []
    out.push({ match: record.match, keys })
  }
  return out
}

function number(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined
}

export function readSettings(): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), "utf8")) as Record<string, unknown>
    return {
      mode: mode(raw.mode) ?? DEFAULTS.mode,
      autoRotate: bool(raw.autoRotate) ?? DEFAULTS.autoRotate,
      autoRotateMaxPerHour: number(raw.autoRotateMaxPerHour) ?? DEFAULTS.autoRotateMaxPerHour,
      proxyUrl: text(raw.proxyUrl) ?? DEFAULTS.proxyUrl,
      torPath: text(raw.torPath) ?? DEFAULTS.torPath,
      paused: bool(raw.paused) ?? DEFAULTS.paused,
      fallbackEnabled: bool(raw.fallbackEnabled) ?? DEFAULTS.fallbackEnabled,
      fallbackProvider: provider(raw.fallbackProvider) ?? DEFAULTS.fallbackProvider,
      fallbackUrl: text(raw.fallbackUrl) ?? DEFAULTS.fallbackUrl,
      fallbackModel: text(raw.fallbackModel) ?? DEFAULTS.fallbackModel,
      fallbackKey: text(raw.fallbackKey) ?? DEFAULTS.fallbackKey,
      pool: rings(raw.pool) ?? DEFAULTS.pool,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

export function writeSettings(patch: Partial<Settings>): Settings {
  const next = { ...readSettings(), ...patch }
  try {
    const file = settingsPath()
    mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(next, null, 2), "utf8")
    renameSync(temp, file)
    diag(`[settings] saved ${JSON.stringify({ ...next, fallbackKey: next.fallbackKey ? "***" : "" })}`)
  } catch (error) {
    diag(`[settings] save failed: ${String(error)}`)
  }
  return next
}
