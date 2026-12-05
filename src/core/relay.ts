import { connect as netConnect, createServer, type Server, type Socket } from "node:net"
import { connect as tlsConnect } from "node:tls"
import { diag } from "./log"
import { openSocks5 } from "./tor"

// A loopback forward relay that carries one HTTP request to its real target
// through the selected egress.
//
// Model traffic reaches the sidecar as a native `Request`, which cannot name a
// proxy. So the http.request hook rewrites the URL to this relay, and the relay
// dials the target itself: direct, through Tor / a SOCKS5 proxy, or through an
// HTTP CONNECT proxy. Request bytes are piped, not parsed, so chunked bodies,
// SSE and keep-alive framing all survive untouched.

export type Egress =
  | { kind: "direct" }
  | { kind: "socks"; host: string; port: number; username?: string; password?: string }
  | { kind: "http"; host: string; port: number; username?: string; password?: string }

const MAX_HEAD = 64 * 1024
const TUNNEL_TIMEOUT_MS = 25_000

let egress: Egress = { kind: "direct" }
let server: Server | null = null
let base: string | null = null
let starting: Promise<string | null> | null = null

export function setEgress(next: Egress): void {
  egress = next
}

function openHttpConnect(
  target: { host: string; port: number },
  proxy: Extract<Egress, { kind: "http" }>,
  timeoutMs = TUNNEL_TIMEOUT_MS,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: proxy.host, port: proxy.port })
    let buffer = Buffer.alloc(0)
    let settled = false
    const done = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners("data")
      if (error) {
        socket.destroy()
        reject(error)
      } else resolve(socket)
    }
    const timer = setTimeout(() => done(new Error("proxy CONNECT timeout")), timeoutMs)
    socket.once("connect", () => {
      const auth =
        proxy.username !== undefined
          ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ""}`).toString("base64")}\r\n`
          : ""
      socket.write(`CONNECT ${target.host}:${target.port} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\n${auth}\r\n`)
    })
    socket.on("data", (chunk: Buffer | string) => {
      buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk])
      const end = buffer.indexOf("\r\n\r\n")
      if (end < 0) {
        if (buffer.length > MAX_HEAD) done(new Error("proxy CONNECT head too large"))
        return
      }
      const head = buffer.subarray(0, end).toString("latin1")
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0)
      if (status !== 200) {
        done(new Error(`proxy CONNECT rejected: ${status || "no status"}`))
        return
      }
      const rest = buffer.subarray(end + 4)
      if (rest.length > 0) socket.unshift(rest)
      done()
    })
    socket.on("error", (error) => done(error instanceof Error ? error : new Error(String(error))))
  })
}

async function openTunnel(host: string, port: number, timeoutMs = TUNNEL_TIMEOUT_MS): Promise<Socket> {
  if (egress.kind === "socks") {
    return openSocks5(host, port, {
      proxyHost: egress.host,
      proxyPort: egress.port,
      username: egress.username,
      password: egress.password,
      timeoutMs,
    })
  }
  if (egress.kind === "http") return openHttpConnect({ host, port }, egress, timeoutMs)
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("connect timeout"))
    }, timeoutMs)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.removeAllListeners("error")
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function readHead(socket: Socket): Promise<{ head: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const onData = (chunk: Buffer | string) => {
      buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk])
      const end = buffer.indexOf("\r\n\r\n")
      if (end < 0) {
        if (buffer.length > MAX_HEAD) {
          socket.removeListener("data", onData)
          reject(new Error("request head too large"))
        }
        return
      }
      socket.removeListener("data", onData)
      socket.pause()
      resolve({ head: buffer.subarray(0, end).toString("latin1"), rest: buffer.subarray(end + 4) })
    }
    socket.on("data", onData)
    socket.once("error", reject)
  })
}

function parseHead(head: string): { method: string; path: string; headers: Array<[string, string]> } | null {
  const lines = head.split("\r\n")
  const first = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(lines[0] ?? "")
  if (!first) return null
  const headers: Array<[string, string]> = []
  for (const line of lines.slice(1)) {
    const index = line.indexOf(":")
    if (index <= 0) continue
    headers.push([line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()])
  }
  return { method: first[1].toUpperCase(), path: first[2], headers }
}

function targetOf(path: string): URL | null {
  // /proxy?target=<encoded absolute URL>      one request, any target
  // /u/<encoded base URL>/<suffix>            a provider base URL plus its path
  if (path.startsWith("/proxy")) {
    try {
      const url = new URL(path, "http://127.0.0.1")
      const value = url.searchParams.get("target")
      return value ? new URL(value) : null
    } catch {
      return null
    }
  }
  const match = /^\/u\/([^/]+)(.*)$/.exec(path)
  if (!match) return null
  try {
    const target = new URL(decodeURIComponent(match[1]))
    const suffix = match[2] ?? ""
    if (suffix) {
      const query = suffix.indexOf("?")
      target.pathname = `${target.pathname.replace(/\/$/, "")}${query >= 0 ? suffix.slice(0, query) : suffix}`
      if (query >= 0) target.search = suffix.slice(query)
    }
    return target
  } catch {
    return null
  }
}

async function forward(client: Socket): Promise<void> {
  const { head, rest } = await readHead(client)
  const request = parseHead(head)
  if (!request) {
    diag("[relay] unparsable request head")
    client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
    return
  }
  const target = targetOf(request.path)
  if (!target) {
    client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
    return
  }
  const secure = target.protocol === "https:"
  const port = Number(target.port || (secure ? 443 : 80))

  const socket = await openTunnel(target.hostname, port)
  diag(`[relay] tunnel ${target.hostname}:${port} via ${egress.kind}`)
  const upstream = secure ? tlsConnect({ socket, servername: target.hostname, ALPNProtocols: ["http/1.1"] }) : socket
  if (secure) {
    await new Promise<void>((resolve, reject) => {
      upstream.once("secureConnect", () => resolve())
      upstream.once("error", reject)
      setTimeout(() => reject(new Error("tls handshake timeout")), TUNNEL_TIMEOUT_MS)
    })
  }

  const headers = new Map(request.headers)
  headers.set("host", target.host)
  headers.set("connection", "close")
  headers.delete("proxy-connection")
  headers.delete("keep-alive")
  const lines = [`${request.method} ${target.pathname}${target.search} HTTP/1.1`]
  for (const [name, value] of headers) lines.push(`${name}: ${value}`)
  upstream.write(`${lines.join("\r\n")}\r\n\r\n`)
  if (rest.length > 0) upstream.write(rest)

  client.pipe(upstream)
  upstream.pipe(client)
  const close = () => {
    client.destroy()
    upstream.destroy()
  }
  client.on("error", close)
  upstream.on("error", close)
  client.on("close", () => upstream.destroy())
  upstream.on("close", () => client.destroy())
  client.resume()
  diag(`[relay] ${request.method} ${target.host}${target.pathname.slice(0, 80)} via ${egress.kind}`)
}

export async function ensureRelay(): Promise<string | null> {
  if (base) return base
  if (starting) return starting
  starting = new Promise<string | null>((resolve) => {
    const instance = createServer((client) => {
      void forward(client).catch((error) => {
        diag(`[relay] request failed: ${String(error)}`)
        client.destroy()
      })
    })
    instance.once("error", (error) => {
      diag(`[relay] listen failed: ${String(error)}`)
      starting = null
      resolve(null)
    })
    instance.listen(0, "127.0.0.1", () => {
      const address = instance.address()
      if (!address || typeof address === "string") {
        instance.close()
        starting = null
        resolve(null)
        return
      }
      server = instance
      base = `http://127.0.0.1:${address.port}`
      diag(`[relay] listening ${base}`)
      starting = null
      resolve(base)
    })
  })
  return starting
}

export function relayBase(): string | null {
  return base
}

export async function relayTarget(target: string): Promise<string | null> {
  const endpoint = await ensureRelay()
  if (!endpoint) return null
  return `${endpoint}/proxy?target=${encodeURIComponent(target)}`
}

// Base URL that keeps a provider's own path suffix: the provider appends
// "/chat/completions" and the relay routes it to <baseURL>/chat/completions.
export async function relayBaseFor(realBase: string): Promise<string | null> {
  const endpoint = await ensureRelay()
  if (!endpoint) return null
  return `${endpoint}/u/${encodeURIComponent(realBase.replace(/\/$/, ""))}`
}

export function closeRelay(): void {
  server?.close()
  server = null
  base = null
  starting = null
}
