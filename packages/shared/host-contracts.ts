/**
 * Structural host contracts for pinned DSH 0.3.0-rc.4 plugins.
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
  if (typeof host.get === 'function') {
    const viaGet = host.get(name)
    if (viaGet !== undefined) {
      return viaGet as T
    }
    if (!Object.prototype.hasOwnProperty.call(host, name)) {
      return undefined
    }
  }
  return host[name] as T | undefined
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
  delegationDepth?: number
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
  model?: {
    current?: () => { provider?: string; model?: string; reasoningEffort?: string } | undefined
  }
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

export function canInspectHostSession(host: unknown): boolean {
  const query = getHostService<HostSessionQueryService>(host, 'sessionQuery')
  if (typeof query?.observeSession === 'function') {
    return true
  }
  const controller = getHostService<{ inspect?: unknown }>(host, 'sessionController')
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
  const query = getHostService<HostSessionQueryService<TEvent>>(host, 'sessionQuery')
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
  const controller = getHostService<{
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

interface NativeToolSourceLike {
  get: (name: string, scope?: unknown) => unknown
  getAll: (scope?: unknown) => Array<{ name: string; description?: string }>
}

interface ToolsRootCapableLike {
  setRoot?: (registry: {
    register: () => () => void
    include: (source: NativeToolSourceLike) => () => void
    get: (name: string, scope?: unknown) => unknown
    getAll: (scope?: unknown) => Array<{ name: string; description?: string }>
  }) => () => void
  presentAs?: (mode: string) => (() => void) | void
  registrations?: {
    get?: (name: string, scope?: unknown) => unknown
    getAll?: (scope?: unknown) => Iterable<{ name: string; description?: string }>
  }
  schemas?: (scope?: unknown) => Iterable<{ name: string; description?: string }>
  getAll?: (scope?: unknown) => Iterable<{ name: string; description?: string }>
  restrict?: (filter: { allow?: string[]; deny?: string[] }) => () => void
}

export function canPresentNativeTools(tools: unknown): boolean {
  if (!tools || typeof tools !== 'object') {
    return false
  }
  const candidate = tools as ToolsRootCapableLike
  return typeof candidate.setRoot === 'function' || typeof candidate.presentAs === 'function'
}

/**
 * Select native (non-PTC) tool presentation for a scoped context (preset or child agent).
 * Uses `tools.setRoot` on DSH 0.3+, falling back to `tools.presentAs('native')` on legacy test mocks.
 */
export function presentNativeTools(tools: unknown, allow?: readonly string[]): (() => void) | undefined {
  if (!tools || typeof tools !== 'object') {
    return undefined
  }
  const candidate = tools as ToolsRootCapableLike
  if (typeof candidate.setRoot === 'function') {
    const allowed = allow ? new Set(allow) : undefined
    let source: NativeToolSourceLike | undefined
    return candidate.setRoot({
      register: () => () => {},
      include(included) {
        source = included
        return () => {
          if (source === included) {
            source = undefined
          }
        }
      },
      get(name, scope) {
        if (allowed && !allowed.has(name)) {
          return undefined
        }
        return source?.get(name, scope)
      },
      getAll(scope) {
        const list = source?.getAll(scope) ?? []
        return allowed ? list.filter((tool) => allowed.has(tool.name)) : list
      }
    })
  }
  const disposer = candidate.presentAs?.('native')
  return typeof disposer === 'function' ? disposer : undefined
}

/** Enumerate registered tools across DSH 0.3 (`tools.registrations.getAll`) and legacy mocks (`tools.schemas`). */
export function listRegisteredTools(
  tools: unknown,
  scope?: unknown
): Array<{ name: string; description?: string }> {
  if (!tools || typeof tools !== 'object') {
    return []
  }
  const candidate = tools as ToolsRootCapableLike
  try {
    if (typeof candidate.registrations?.getAll === 'function') {
      return [...candidate.registrations.getAll(scope)]
    }
    if (typeof candidate.schemas === 'function') {
      return [...candidate.schemas(scope)]
    }
    if (typeof candidate.getAll === 'function') {
      return [...candidate.getAll(scope)]
    }
  } catch {
    return []
  }
  return []
}

/** Apply a scoped inherited-tool deny list on an agent/preset context, skipping reserved `run_code`. */
export function restrictAgentTools(agentCtx: unknown, deny: readonly string[]): (() => void) | undefined {
  const clean = [
    ...new Set(deny.filter((name) => typeof name === 'string' && name.length > 0 && name !== 'run_code'))
  ].sort()
  if (clean.length === 0) {
    return undefined
  }
  const tools = getHostService<ToolsRootCapableLike>(agentCtx, 'tools')
  if (typeof tools?.restrict !== 'function') {
    return undefined
  }
  try {
    return tools.restrict({ deny: clean })
  } catch {
    return undefined
  }
}

interface SubagentRootLookupLike {
  rootOf?: (caller: HostAgentHandle) => HostAgentHandle
}

interface LiveSessionLookupLike {
  get?: (id: string) => HostSessionHandle | undefined
}

/**
 * Determine whether a live agent is an owned subagent descendant of `parent`.
 * Supports DSH 0.3.0-rc.4 (durable `origin === 'subagent'` + `parentSession` lineage and
 * `subagents.rootOf`) while retaining `agents.isOwnedBy` fallback for legacy unit-test mocks.
 */
export function isAgentOwnedBy(
  agents: HostAgentsService | undefined,
  childOrId: HostAgentHandle | string | undefined,
  parent: HostAgentHandle | undefined,
  host?: unknown
): boolean {
  if (!agents || !parent) {
    return false
  }
  const parentId = parent.id ?? parent.session?.id
  if (!parentId) {
    return false
  }
  if (typeof agents.get === 'function' && agents.get(parentId) !== parent) {
    return false
  }
  const childId = typeof childOrId === 'string' ? childOrId : (childOrId?.id ?? childOrId?.session?.id)
  if (!childId || childId === parentId) {
    return false
  }
  if (typeof agents.isOwnedBy === 'function') {
    return agents.isOwnedBy(childId, parent) === true
  }
  const child = typeof childOrId === 'object' && childOrId !== null ? childOrId : agents.get?.(childId)
  if (!child || child === parent) {
    return false
  }
  if (typeof agents.get === 'function' && agents.get(childId) !== child) {
    return false
  }
  const lookupHost = host ?? parent.ctx
  const sessions = getHostService<LiveSessionLookupLike>(lookupHost, 'sessions')
  const visited = new Set<string>([childId])
  let cursorHeader: HostSessionHeader | undefined = child.session?.header
  for (let hop = 0; hop < 32; hop += 1) {
    if (cursorHeader?.origin !== 'subagent') {
      break
    }
    const nextParentId: string | undefined = cursorHeader.parentSession
    if (typeof nextParentId !== 'string' || !nextParentId) {
      break
    }
    if (nextParentId === parentId) {
      return true
    }
    if (visited.has(nextParentId)) {
      break
    }
    visited.add(nextParentId)
    const nextAgent: HostAgentHandle | undefined = agents.get?.(nextParentId)
    const nextSession: HostSessionHandle | undefined = nextAgent?.session ?? sessions?.get?.(nextParentId)
    if (!nextSession?.header) {
      break
    }
    cursorHeader = nextSession.header
  }
  const subagents = getHostService<SubagentRootLookupLike>(lookupHost, 'subagents')
  if (typeof subagents?.rootOf === 'function') {
    try {
      if (subagents.rootOf(parent) === parent && subagents.rootOf(child) === parent) {
        return true
      }
    } catch {
      return false
    }
  }
  return false
}
