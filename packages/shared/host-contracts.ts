/**
 * Structural host contracts for pinned DSH 0.2.2-rc.5 plugins.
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

export interface HostSessionObservation<TEvent = HostSessionEvent> {
  header: HostSessionHeader
  inheritedEventCount?: number
  events: Iterable<TEvent>
  [Symbol.dispose]?: () => void
}

export interface HostSessionQueryService<TEvent = HostSessionEvent> {
  observeSession?: (
    sessionId: string,
    options?: { projectionMode?: 'all' | 'none'; signal?: AbortSignal }
  ) => Promise<HostSessionObservation<TEvent>>
}

export interface InspectedHostSession<TEvent = HostSessionEvent> {
  meta: HostSessionHeader
  events: readonly TEvent[]
  inheritedEventCount?: number
}

function directHostProperty<T>(host: unknown, key: string): T | undefined {
  if (!host || typeof host !== 'object' || !(key in host)) {
    return undefined
  }
  return (host as Record<string, unknown>)[key] as T | undefined
}

export function canInspectHostSession(host: unknown): boolean {
  const query =
    directHostProperty<HostSessionQueryService>(host, 'sessionQuery') ??
    getHostService<HostSessionQueryService>(host, 'sessionQuery')
  if (typeof query?.observeSession === 'function') {
    return true
  }
  const controller =
    directHostProperty<{ inspect?: unknown }>(host, 'sessionController') ??
    getHostService<{ inspect?: unknown }>(host, 'sessionController')
  return typeof controller?.inspect === 'function'
}

/**
 * Read a session's header and events without waking an Agent.
 * Uses DSH 0.2.2+ `sessionQuery.observeSession` when available and falls back to legacy
 * `sessionController.inspect` for unit fixtures.
 */
export async function inspectHostSession<TEvent = HostSessionEvent>(
  host: unknown,
  sessionId: string,
  signal?: AbortSignal
): Promise<InspectedHostSession<TEvent>> {
  const query =
    directHostProperty<HostSessionQueryService<TEvent>>(host, 'sessionQuery') ??
    getHostService<HostSessionQueryService<TEvent>>(host, 'sessionQuery')
  if (typeof query?.observeSession === 'function') {
    const observation = await query.observeSession(sessionId, {
      projectionMode: 'none',
      ...(signal === undefined ? {} : { signal })
    })
    try {
      return {
        meta: observation.header,
        events: [...observation.events],
        ...(observation.inheritedEventCount === undefined
          ? {}
          : { inheritedEventCount: observation.inheritedEventCount })
      }
    } finally {
      observation[Symbol.dispose]?.()
    }
  }
  const controller =
    directHostProperty<{
      inspect?: (id: string, sig?: AbortSignal) => Promise<InspectedHostSession<TEvent>>
    }>(host, 'sessionController') ??
    getHostService<{
      inspect?: (id: string, sig?: AbortSignal) => Promise<InspectedHostSession<TEvent>>
    }>(host, 'sessionController')
  if (typeof controller?.inspect === 'function') {
    return controller.inspect(sessionId, signal)
  }
  throw new Error('原生会话读取服务不可用')
}

export function isHostSessionNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const err = error as { code?: unknown; name?: unknown; constructor?: { name?: unknown } }
  return (
    err.code === 'SESSION_QUERY_SESSION_NOT_FOUND' ||
    err.code === 'session/not-found' ||
    err.name === 'ApiSessionNotFound' ||
    err.constructor?.name === 'ApiSessionNotFound' ||
    err.name === 'SessionPersistenceNotFoundError' ||
    err.code === 'ENOENT'
  )
}
