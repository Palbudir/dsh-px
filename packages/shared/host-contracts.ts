/**
 * Structural host contracts for pinned DSH 0.2.1-rc.3 plugins.
 * Pure TypeScript (no React imports) so both host plugins and Node tests share one contract surface.
 */

export interface HostServiceLookup {
  get?: (name: string) => unknown
  [key: string]: unknown
}

export function getHostService<T = unknown>(ctx: unknown, name: string): T | undefined {
  if (!ctx || typeof ctx !== 'object') {
    return undefined
  }
  const host = ctx as HostServiceLookup
  const value = typeof host.get === 'function' ? host.get(name) : host[name]
  return value as T | undefined
}

export interface HostLogger {
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
  debug?: (...args: unknown[]) => void
}

export interface HostSessionHeader {
  id: string
  cwd?: string
  parentSession?: string
  origin?: string
  agentPreset?: string
}

export interface HostSessionEvent {
  seq: number
  time: number
  type: string
  ignorable?: true
  surfaceOp?: { op?: string }
  data?: Record<string, unknown>
}

export interface HostSessionHandle {
  id: string
  header: HostSessionHeader
  surface?: unknown
  deriveEventMessage?: (event: unknown) => unknown
  snapshotEvents?: () => readonly HostSessionEvent[]
  requestHeader?: () => {
    config: { provider: string; model: string; reasoningEffort?: string }
    adapterDefaults?: { reasoningEffort?: boolean }
  }
}

export interface HostAgentHandle {
  id: string
  status?: string
  ctx: HostContextLike
  session: HostSessionHandle
  options?: Record<string, unknown>
  inbox?: {
    nextTurn: unknown[]
    nextStep: unknown[]
    remove?: (id: string) => boolean
  }
  cancel?: (reason: { kind: string }) => void
  whenIdle?: () => Promise<unknown>
}

export interface HostAgentsService {
  get: (id: string) => HostAgentHandle | undefined
  list: () => HostAgentHandle[]
  isOwnedBy?: (sessionId: string, parent: HostAgentHandle) => boolean
  currentInitiator?: () => HostAgentHandle | undefined
  withoutInitiator?: <T>(work: () => Promise<T>) => Promise<T>
  create?: (
    options: Record<string, unknown>
  ) => Promise<{ agent: HostAgentHandle; dispose: () => Promise<void> }>
  resume?: (
    options: Record<string, unknown>
  ) => Promise<{ agent: HostAgentHandle; dispose: () => Promise<void> }>
}

export interface HostToolExecution {
  name: string
  arguments?: Record<string, unknown>
  agent?: HostAgentHandle
  signal: AbortSignal
}

export interface HostToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output?: {
    schema: Record<string, unknown>
    render: (args: unknown, value: never) => Array<{ type: string; text: string }>
  }
  execute: (args: unknown, exec: HostToolExecution) => Promise<unknown> | unknown
}

export interface HostToolsService {
  register: (tool: HostToolDefinition) => () => void
  guard: (handler: (exec: HostToolExecution) => string | undefined) => () => void
  restrict?: (options: { allow: string[] }) => () => void
  presentAs?: (mode: string) => () => void
  get?: (name: string, agent?: HostAgentHandle) => { pxSubjectPolicyVersion?: number } | undefined
}

export interface HostSystemPromptService {
  section: (spec: {
    name: string
    order: number
    complete?: boolean
    interpolate?: boolean
    text: (context: { agent?: HostAgentHandle }) => string
  }) => () => void
  context: (spec: {
    name: string
    order: number
    interpolate?: boolean
    text: (context: { agent?: HostAgentHandle }) => string
  }) => () => void
  getSectionOrder?: (name: string) => number | undefined
}

export interface HostHttpRequest extends AsyncIterable<Buffer | Uint8Array | string> {
  method?: string
  url?: string
  headers: Record<string, string | string[] | undefined>
}

export interface HostHttpResponse {
  writeHead: (status: number, headers: Record<string, string>) => void
  end: (body?: string | Buffer) => void
}

export interface HostWebServerService {
  register: (route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: HostHttpRequest, res: HostHttpResponse) => Promise<void> | void
  }) => () => void
}

export interface HostContextLike extends HostServiceLookup {
  logger?: HostLogger
  provide: (name: string, service: unknown) => void
  inject: (services: string[], callback: (host: HostContextLike) => unknown) => unknown
  effect: (
    factory: () => void | (() => void | Promise<void>) | Generator<unknown, void, unknown>,
    label?: string
  ) => unknown
  on: (event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }) => () => void
}
