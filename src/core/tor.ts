import { spawn } from "node:child_process"
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createConnection as netConnect, type Socket } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { rotatorDir, diag } from "./log"

// Portable Tor manager, adapted from LarpCode's bundled-Tor design.
//
// Tor is started once per sidecar process (or reused when a previous run left
// the control port answering). Traffic enters through SOCKS 9150; SIGNAL NEWNYM
// on the cookie-authenticated control port 9151 rotates the circuit without
// restarting the daemon.

export const TOR_SOCKS_PORT = 9150
export const TOR_CONTROL_PORT = 9151

export function torDataDir(): string {
  return path.join(rotatorDir(), "tor")
}

function which(name: string): string | null {
  const pathValue = process.env.PATH ?? ""
  const ext = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue
    for (const suffix of ext) {
      const candidate = path.join(dir, name + suffix)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function walkUp(start: string, levels: number): string[] {
  const out: string[] = []
  let dir = path.dirname(start)
  for (let i = 0; i < levels; i++) {
    out.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

export function torBinaryPath(configured?: string): string | null {
  const name = process.platform === "win32" ? "tor.exe" : "tor"
  const here = (() => {
    try {
      return path.dirname(fileURLToPath(import.meta.url))
    } catch {
      return process.cwd()
    }
  })()
  const candidates = [
    configured?.trim(),
    process.env.ROTATOR_TOR_BIN,
    path.join(here, "deps", "tor", name),
    path.join(here, "..", "deps", "tor", name),
    ...walkUp(process.execPath, 6).map((dir) => path.join(dir, "deps", "tor", name)),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Tor Browser", "Browser", "TorBrowser", "Tor", name),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Tor", name),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Tor", name),
    process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Tor", name),
  ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch {
      /* try next */
    }
  }
  return which(name)
}

export type EnsureTorResult =
  | { status: "ready"; pid: number; fresh: boolean; detail: string }
  | { status: "skipped"; reason: string }

type TorState = { pid: number; bootstrapped: boolean }
let state: TorState | null = null

export function torRunning(): boolean {
  return state?.bootstrapped === true
}

function writeTorrc(bin: string): string {
  const dataDir = torDataDir()
  mkdirSync(dataDir, { recursive: true })
  const torrc = path.join(dataDir, "torrc")
  const lines = [
    `SocksPort 127.0.0.1:${TOR_SOCKS_PORT}`,
    `ControlPort 127.0.0.1:${TOR_CONTROL_PORT}`,
    "CookieAuthentication 1",
    `DataDirectory ${path.join(dataDir, "tordata")}`,
    "Log notice stdout",
    "ClientOnly 1",
    "AvoidDiskWrites 1",
  ]
  writeFileSync(torrc, `${lines.join("\n")}\n`, { encoding: "utf8" })
  mkdirSync(path.join(dataDir, "tordata"), { recursive: true })
  void bin
  return torrc
}

function controlPortOpen(timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port: TOR_CONTROL_PORT })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, timeoutMs)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => {
      clearTimeout(timer)
      resolve(false)
    })
  })
}

export async function ensureTor(configuredPath?: string): Promise<EnsureTorResult> {
  if (state?.bootstrapped) return { status: "ready", pid: state.pid, fresh: false, detail: "Tor already running" }
  if (await controlPortOpen()) {
    state = { pid: 0, bootstrapped: true }
    diag("[tor] reused existing control port")
    return { status: "ready", pid: 0, fresh: false, detail: "Reused a running Tor" }
  }

  const bin = torBinaryPath(configuredPath)
  if (!bin) return { status: "skipped", reason: "tor.exe not found (set a path in Rotator settings)" }

  const dataDir = torDataDir()
  const torrc = writeTorrc(bin)
  const stdoutPath = path.join(dataDir, "tor-stdout.log")
  const stderrPath = path.join(dataDir, "tor-stderr.log")
  const startedAt = Date.now()

  let child
  try {
    child = spawn(bin, ["-f", torrc, "--quiet"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
  } catch (error) {
    return { status: "skipped", reason: `could not start tor: ${String(error)}` }
  }
  const so = createWriteStream(stdoutPath, { flags: "a" })
  const se = createWriteStream(stderrPath, { flags: "a" })
  child.stdout?.pipe(so)
  child.stderr?.pipe(se)
  child.unref()
  diag(`[tor] spawned ${bin} pid=${child.pid ?? 0}`)

  const deadline = Date.now() + 60_000
  let booted = false
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    try {
      if (!statSync(stdoutPath).size) continue
      const log = readFileSync(stdoutPath, "utf8")
      if (log.includes("Bootstrapped 100%")) {
        booted = true
        break
      }
      if (/Failed to parse\/validate config/i.test(log)) {
        return { status: "skipped", reason: "tor config parse failed; see rotator/tor/tor-stdout.log" }
      }
    } catch {
      /* log not written yet */
    }
  }
  if (!booted) return { status: "skipped", reason: "tor bootstrap timed out after 60s" }

  state = { pid: child.pid ?? 0, bootstrapped: true }
  diag(`[tor] bootstrapped in ${Date.now() - startedAt}ms`)
  return { status: "ready", pid: state.pid, fresh: true, detail: `Tor bootstrapped in ${Math.round((Date.now() - startedAt) / 1000)}s` }
}

function readAuthCookie(): string | null {
  try {
    const file = path.join(torDataDir(), "tordata", "control_auth_cookie")
    const buf = readFileSync(file)
    return [...buf].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  } catch {
    return null
  }
}

function sendControl(commands: string[], timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port: TOR_CONTROL_PORT })
    let out = ""
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("tor control timeout"))
    }, timeoutMs)
    socket.setEncoding("utf8")
    socket.on("connect", () => {
      for (const command of commands) socket.write(`${command}\r\n`)
    })
    socket.on("data", (chunk) => {
      out += chunk
      if (out.includes("250 closing connection") || out.split("\n").length > commands.length + 1) {
        setTimeout(() => socket.destroy(), 100)
      }
    })
    socket.on("close", () => {
      clearTimeout(timer)
      resolve(out)
    })
    socket.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

export async function signalNewNym(): Promise<{ ok: boolean; response: string }> {
  const cookie = readAuthCookie()
  if (!cookie) return { ok: false, response: "no control auth cookie" }
  try {
    const response = await sendControl([`AUTHENTICATE ${cookie}`, "SIGNAL NEWNYM", "QUIT"])
    return { ok: /250 OK/.test(response), response }
  } catch (error) {
    return { ok: false, response: error instanceof Error ? error.message : String(error) }
  }
}

export type SocksOptions = {
  proxyHost?: string
  proxyPort?: number
  username?: string
  password?: string
  timeoutMs?: number
}

// Minimal SOCKS5 CONNECT. Returns a socket already tunneled to <host>:<port>;
// TLS is layered on by the caller. Supports no-auth and username/password.
export async function openSocks5(targetHost: string, targetPort: number, options: SocksOptions = {}): Promise<Socket> {
  const proxyHost = options.proxyHost ?? "127.0.0.1"
  const proxyPort = options.proxyPort ?? TOR_SOCKS_PORT
  const timeoutMs = options.timeoutMs ?? 20_000
  const username = options.username
  const password = options.password

  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: proxyHost, port: proxyPort })
    let phase: "greet" | "auth" | "connect" = "greet"
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("socks5 timeout"))
    }, timeoutMs)
    const fail = (error: Error) => {
      clearTimeout(timer)
      socket.destroy()
      reject(error)
    }

    socket.once("connect", () => {
      const methods = username !== undefined ? [0x00, 0x02] : [0x00]
      socket.write(Buffer.from([0x05, methods.length, ...methods]))
    })

    socket.on("data", (chunk: Buffer | string) => {
      buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk])

      if (phase === "greet") {
        if (buffer.length < 2) return
        if (buffer[0] !== 0x05) return fail(new Error("socks5 not supported by proxy"))
        const method = buffer[1]
        buffer = buffer.subarray(2)
        if (method === 0x02) {
          if (username === undefined) return fail(new Error("socks5 proxy requires authentication"))
          const user = Buffer.from(username, "utf8")
          const pass = Buffer.from(password ?? "", "utf8")
          socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
          phase = "auth"
          return
        }
        if (method !== 0x00) return fail(new Error(`socks5 method rejected: ${method}`))
        phase = "connect"
        sendConnect()
        return
      }

      if (phase === "auth") {
        if (buffer.length < 2) return
        if (buffer[1] !== 0x00) return fail(new Error("socks5 authentication rejected"))
        buffer = buffer.subarray(2)
        phase = "connect"
        sendConnect()
        return
      }

      if (phase === "connect") {
        if (buffer.length < 4) return
        if (buffer[0] !== 0x05 || buffer[1] !== 0x00) return fail(new Error(`socks5 connect rejected: rep=${buffer[1]}`))
        const atyp = buffer[3]
        let addressLength = 0
        if (atyp === 0x01) addressLength = 4
        else if (atyp === 0x04) addressLength = 16
        else if (atyp === 0x03) {
          if (buffer.length < 5) return
          addressLength = 1 + buffer[4]
        } else return fail(new Error(`socks5 unknown address type: ${atyp}`))
        const total = 4 + addressLength + 2
        if (buffer.length < total) return
        const tail = buffer.subarray(total)
        clearTimeout(timer)
        socket.removeAllListeners("data")
        if (tail.length > 0) socket.unshift(tail)
        resolve(socket)
      }
    })

    function sendConnect() {
      const domain = Buffer.from(targetHost, "utf8")
      socket.write(
        Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
          domain,
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
        ]),
      )
    }

    socket.on("error", fail)
  })
}
