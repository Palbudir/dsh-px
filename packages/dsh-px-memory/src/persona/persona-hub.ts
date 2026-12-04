import { MemoryError, isInternalSession, validId, type MemoryStore } from './store'
import { continuationRequests } from './continuation'
import { rejectUnauthenticatedRequest, type HostAuthentication } from '../../../shared/request-trust'
import {
  getHostService,
  type HostHttpRequest,
  type HostHttpResponse,
  type HostWebServerService
} from '../../../shared/host-contracts'
import { resourceToolCatalog } from './persona-resources'
import type { PersonaNavigation } from './persona-navigation'
import { creationSessionId, ownedCreationRequest, createOwnedNativeSession } from './owned-session'

interface HubNativeSessionRow {
  sessionId: string
  cwd?: string | null
  updatedAt: number
  running?: boolean
  agentAvailable?: boolean
  origin?: string
}

interface HubSessionController {
  pxPersonaCreationVersion?: number
  list?: (query: Record<string, unknown>) => Promise<{ items?: HubNativeSessionRow[] } | undefined>
  create?: (request: Record<string, unknown>) => Promise<unknown>
}

interface HubWorkspaceRow {
  id: string
  title?: string
  path: string
}

interface HubWorkspaceRegistry {
  list?: () => HubWorkspaceRow[]
}

interface PersonaResourcesHostService {
  inspect: (personaId: string) => Record<string, unknown>
  save: (personaId: string, revision: unknown, input: unknown) => void
}

interface HubInjectedHost {
  connection?: HostAuthentication
  webServer: HostWebServerService
  [key: string]: unknown
}

interface HubPluginContext {
  inject: (services: string[], callback: (host: HubInjectedHost) => unknown) => { dispose: () => void }
}

export interface PersonaHubView {
  nativeNavigation: boolean
  revision: number
  selectedPersonaId: string
  personas: Array<{ id: string; name: string; revision: number; archived: boolean; sessionCount: number }>
  workspaces: Array<{ id: string; title: string; path: string }>
  sessions: Array<{
    id: string
    cwd: string | null
    updatedAt: number
    running: boolean
    live: boolean
    personaRevision: number | null
    channel: string | null
  }>
  total: number
  nextOffset: number | null
}

/** Human-facing catalog. Reads native summaries; never resumes or rebinds an existing session. */
export async function personaHubView(
  host: unknown,
  store: MemoryStore,
  personaId?: string,
  offset = 0,
  currentSessionId?: string
): Promise<PersonaHubView> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 20000) {
    throw new MemoryError('分页位置无效')
  }
  const state = store.read()
  const current =
    currentSessionId && !isInternalSession(currentSessionId) ? state.bindings[currentSessionId] : undefined
  const selected =
    personaId ?? (current?.purpose || current?.pending ? undefined : current?.personaId) ?? 'default'
  if (!state.personas.some((p) => p.id === selected)) {
    throw new MemoryError('人格不存在', 404)
  }
  const controller = getHostService<HubSessionController>(host, 'sessionController')
  if (!controller?.list) {
    throw new MemoryError('原生会话目录不可用', 503)
  }
  const native = await controller.list({})
  if (!Array.isArray(native?.items)) {
    throw new MemoryError('原生会话目录未返回有效结果', 503)
  }
  const rows = native.items.filter((row) => {
    const binding = state.bindings[row.sessionId]
    return (
      !isInternalSession(row.sessionId) && !binding?.purpose && !binding?.pending && row.origin !== 'subagent'
    )
  })
  const selectedRows = rows.filter(
    (row) => (state.bindings[row.sessionId]?.personaId ?? 'default') === selected
  )
  const workspaceRegistry = getHostService<HubWorkspaceRegistry>(host, 'workspaceRegistry')
  return {
    nativeNavigation: controller.pxPersonaCreationVersion === 1,
    revision: state.revision,
    selectedPersonaId: selected,
    personas: state.personas.map((p) => ({
      id: p.id,
      name: p.name,
      revision: p.revision,
      archived: p.archived === true,
      sessionCount: rows.filter((row) => (state.bindings[row.sessionId]?.personaId ?? 'default') === p.id)
        .length
    })),
    sessions: selectedRows.slice(offset, offset + 50).map((row) => ({
      id: row.sessionId,
      cwd: row.cwd ?? null,
      updatedAt: row.updatedAt,
      running: row.running === true,
      live: row.agentAvailable === true,
      personaRevision: state.bindings[row.sessionId]?.personaRevision ?? null,
      channel: state.bindings[row.sessionId]?.channel?.provider ?? null
    })),
    total: selectedRows.length,
    nextOffset: offset + 50 < selectedRows.length ? offset + 50 : null,
    workspaces: (workspaceRegistry?.list?.() ?? []).map((w) => ({
      id: w.id,
      title: w.title ?? w.path,
      path: w.path
    }))
  }
}

/** A new ordinary session gets identity before native creation. Retrying the same request is safe. */
export async function createHubSession(host: unknown, store: MemoryStore, args: unknown): Promise<string> {
  const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const id = creationSessionId(input.requestId)
  return ownedCreationRequest(store, id, JSON.stringify(['hub', input.personaId, input.workspaceId]), () =>
    createHubAttempt(host, store, input, id)
  )
}

async function createHubAttempt(
  host: unknown,
  store: MemoryStore,
  args: Record<string, unknown>,
  id: string
): Promise<string> {
  const personaId = validId(args.personaId)
  const workspaceId = validId(args.workspaceId)
  const state = store.read()
  const persona = state.personas.find((p) => p.id === personaId && !p.archived)
  if (!persona) {
    throw new MemoryError('人格不存在或已归档')
  }
  const workspaceRegistry = getHostService<HubWorkspaceRegistry>(host, 'workspaceRegistry')
  const workspace = workspaceRegistry?.list?.().find((w) => w.id === workspaceId)
  if (!workspace) {
    throw new MemoryError('请先添加或选择有效工作区')
  }
  const existing = state.bindings[id]
  if (
    existing &&
    (existing.personaId !== personaId ||
      existing.creationWorkspaceId !== workspaceId ||
      existing.createdFrom ||
      existing.handoff ||
      existing.channel)
  ) {
    throw new MemoryError('此请求已经用于另一项会话创建', 409)
  }
  const controller = getHostService<HubSessionController>(host, 'sessionController')
  if (!controller?.create) {
    throw new MemoryError('原生会话创建服务不可用', 503)
  }
  return createOwnedNativeSession(host, store, id, {
    creation: { kind: 'hub', cwd: workspace.path, workspaceId, complete: false },
    binding: { personaId, creationWorkspaceId: workspaceId }
  })
}

export function registerPersonaHub(
  ctx: unknown,
  store: MemoryStore,
  navigation?: PersonaNavigation
): () => void {
  const pluginCtx = ctx as HubPluginContext
  const once = continuationRequests()
  const injection = pluginCtx.inject(['connection', 'webServer', 'sessionController'], (host) =>
    host.webServer.register({
      kind: 'exact',
      path: '/dsh-px-personas',
      handler: async (req: HostHttpRequest, res: HostHttpResponse) => {
        if (rejectUnauthenticatedRequest(req, res, host.connection)) {
          return
        }
        const send = (status: number, value: unknown) => {
          res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
          })
          res.end(JSON.stringify(value))
        }
        try {
          if (req.method === 'GET') {
            const query = new URL(req.url ?? '', 'http://127.0.0.1').searchParams
            if (query.get('view') === 'resources') {
              const access = getHostService<PersonaResourcesHostService>(host, 'pxPersonaResources')
              if (!access) {
                throw new MemoryError('人格资源服务未就绪', 503)
              }
              return send(200, {
                ...access.inspect(validId(query.get('personaId'))),
                tools: resourceToolCatalog(host)
              })
            }
            return send(
              200,
              await personaHubView(
                host,
                store,
                query.get('personaId') ?? undefined,
                Number(query.get('offset') ?? 0),
                query.get('currentSessionId') ?? undefined
              )
            )
          }
          if (req.method !== 'POST') {
            return send(405, { error: '请使用 GET 或 POST' })
          }
          if (!String(req.headers['content-type']).startsWith('application/json')) {
            throw new MemoryError('请使用 JSON', 415)
          }
          const chunks: Buffer[] = []
          let length = 0
          for await (const chunk of req) {
            length += Buffer.byteLength(chunk)
            if (length > 96000) {
              throw new MemoryError('请求过大', 413)
            }
            chunks.push(Buffer.from(chunk))
          }
          let parsed: unknown
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            throw new MemoryError('JSON 无效')
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new MemoryError('操作无效')
          }
          const args = parsed as Record<string, unknown>
          if (args.type === 'navigate-new') {
            if (!navigation) {
              throw new MemoryError('人格导航服务未就绪', 503)
            }
            return send(200, await navigation.create(host, args))
          }
          if (args.type === 'create-persona') {
            return send(200, store.createPersona(args.name))
          }
          if (args.type === 'resources') {
            const access = getHostService<PersonaResourcesHostService>(host, 'pxPersonaResources')
            if (!access) {
              throw new MemoryError('人格资源服务未就绪', 503)
            }
            const targetPersonaId = validId(args.personaId)
            access.save(targetPersonaId, args.revision, args.policy)
            return send(200, access.inspect(targetPersonaId))
          }
          if (args.type !== 'create-session') {
            throw new MemoryError('操作无效')
          }
          const requestId =
            typeof args.requestId === 'string' ? args.requestId : creationSessionId(args.requestId)
          const createdSessionId = await once(
            requestId,
            JSON.stringify([args.personaId, args.workspaceId]),
            () => createHubSession(host, store, args)
          )
          return send(200, { createdSessionId })
        } catch (error) {
          send(error instanceof MemoryError ? error.status : 503, {
            error: error instanceof Error ? error.message : '人格目录不可用'
          })
        }
      }
    })
  )
  return () => injection.dispose()
}
