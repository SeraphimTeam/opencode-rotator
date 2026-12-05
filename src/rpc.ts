// Rotator's RPC contract.
//
// One file, imported by every part: the server registers it, the desktop footer
// calls it and follows its `status` event. JSON Schema keeps it dependency-free,
// so the GUI bundle and the sidecar share the exact same literals.

import { Rpc } from "@opencode/plugin/rpc"

export type Mode = "warp" | "tor" | "proxy" | "none"

export type Phase = "idle" | "connecting" | "rotating" | "probing" | "error"

export type Status = {
  mode: Mode
  autoRotate: boolean
  paused: boolean
  phase: Phase
  detail: string | null
  ip: string | null
  country: string | null
  viaWarp: boolean | null
  checkedAt: number | null
  proxyUrl: string
  torPath: string
  tor: { available: boolean; running: boolean; detail: string | null }
  warp: { available: boolean; state: string; detail: string | null }
  rotation: {
    inFlight: boolean
    lastAt: number | null
    lastResult: string | null
    countLastHour: number
    maxPerHour: number
  }
  fallback: {
    enabled: boolean
    provider: string
    cooling: boolean
    until: number | null
    lastAt: number | null
    lastProvider: string | null
  }
  pool: Array<{ match: string; keys: number; cooling: number; next: number | null }>
}

export type RotationResult = {
  status: "rotated" | "same_ip" | "unverified" | "skipped" | "failed"
  mode: Mode
  ipBefore: string | null
  ipAfter: string | null
  step?: string
  error?: string
  reason?: string
  steps: string[]
}

export type ConfigureInput = {
  proxyUrl?: string
  torPath?: string
  maxPerHour?: number
  fallbackEnabled?: boolean
  fallbackProvider?: "auto" | "pollinations" | "deepseek"
  fallbackUrl?: string
  fallbackModel?: string
  fallbackKey?: string
  pool?: Array<{ match: string; keys: string[] }>
}

export const ROTATOR_RPC_ID = "opencode-rotator"

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: true,
})

const nullable = (type: "string" | "number" | "boolean") => ({ type: [type, "null"] })

const MODE = { enum: ["warp", "tor", "proxy", "none"] }

const STATUS = object({
  mode: MODE,
  autoRotate: { type: "boolean" },
  paused: { type: "boolean" },
  phase: { enum: ["idle", "connecting", "rotating", "probing", "error"] },
  detail: nullable("string"),
  ip: nullable("string"),
  country: nullable("string"),
  viaWarp: nullable("boolean"),
  checkedAt: nullable("number"),
  proxyUrl: { type: "string" },
  torPath: { type: "string" },
  tor: object({
    available: { type: "boolean" },
    running: { type: "boolean" },
    detail: nullable("string"),
  }),
  warp: object({
    available: { type: "boolean" },
    state: { type: "string" },
    detail: nullable("string"),
  }),
  rotation: object({
    inFlight: { type: "boolean" },
    lastAt: nullable("number"),
    lastResult: nullable("string"),
    countLastHour: { type: "number" },
    maxPerHour: { type: "number" },
  }),
  fallback: object({
    enabled: { type: "boolean" },
    provider: { type: "string" },
    cooling: { type: "boolean" },
    until: nullable("number"),
    lastAt: nullable("number"),
    lastProvider: nullable("string"),
  }),
  pool: {
    type: "array",
    items: object({
      match: { type: "string" },
      keys: { type: "number" },
      cooling: { type: "number" },
      next: nullable("number"),
    }),
  },
})

const ROTATION = object({
  status: { enum: ["rotated", "same_ip", "unverified", "skipped", "failed"] },
  mode: MODE,
  ipBefore: nullable("string"),
  ipAfter: nullable("string"),
  step: { type: "string" },
  error: { type: "string" },
  reason: { type: "string" },
  steps: { type: "array", items: { type: "string" } },
})

export const Rotator = Rpc.define({
  id: ROTATOR_RPC_ID,
  methods: {
    status: { input: object({}), output: STATUS },
    setMode: { input: object({ mode: MODE }, ["mode"]), output: STATUS },
    setAutoRotate: { input: object({ enabled: { type: "boolean" } }, ["enabled"]), output: STATUS },
    setPaused: { input: object({ paused: { type: "boolean" } }, ["paused"]), output: STATUS },
    configure: {
      input: object({
        proxyUrl: { type: "string" },
        torPath: { type: "string" },
        maxPerHour: { type: "number" },
        fallbackEnabled: { type: "boolean" },
        fallbackProvider: { enum: ["auto", "pollinations", "deepseek"] },
        fallbackUrl: { type: "string" },
        fallbackModel: { type: "string" },
        fallbackKey: { type: "string" },
        pool: {
          type: "array",
          items: object({
            match: { type: "string" },
            keys: { type: "array", items: { type: "string" } },
          }, ["match", "keys"]),
        },
      }),
      output: STATUS,
    },
    rotate: { input: object({ reason: { type: "string" } }), output: ROTATION },
    reset: { input: object({ reason: { type: "string" } }), output: ROTATION },
    probe: { input: object({}), output: STATUS },
    getPool: {
      input: object({}),
      output: object({
        rings: {
          type: "array",
          items: object({ match: { type: "string" }, keys: { type: "array", items: { type: "string" } } }, ["match", "keys"]),
        },
      }),
    },
  },
  events: {
    status: { schema: STATUS },
  },
} as unknown as Rpc.PortableDefinition)

