import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

// OpenCode keeps its data beside the config; match `opencode debug paths`.
export function dataDir(): string {
  return process.env.ROTATOR_DATA_DIR ?? path.join(homedir(), ".local", "share", "opencode")
}

export function rotatorDir(): string {
  return path.join(dataDir(), "rotator")
}

let ready = false

export function diag(line: string): void {
  const text = `${new Date().toISOString()} ${line}`
  try {
    if (!ready) {
      mkdirSync(path.join(dataDir(), "log"), { recursive: true })
      ready = true
    }
    appendFileSync(path.join(dataDir(), "log", "rotator.log"), `${text}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break egress */
  }
}

export function warn(line: string, error?: unknown): void {
  diag(`${line}${error === undefined ? "" : ` :: ${error instanceof Error ? error.stack ?? error.message : String(error)}`}`)
  try {
    console.warn(`[rotator] ${line}`, error ?? "")
  } catch {
    /* ignore */
  }
}
