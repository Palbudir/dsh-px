import {
  getHostService,
  type HostAgentHandle,
  type HostContextLike,
  type HostHttpRequest,
  type HostHttpResponse,
  type HostSessionEvent,
  type HostSessionHandle,
  type HostToolsService,
  type HostWebServerService
} from '../../../shared/host-contracts'
import { rejectUnauthenticatedRequest, type HostAuthentication } from '../../../shared/request-trust'
import {
  extractScheduleReminderInfo,
  isValidScheduleId,
  isValidScheduleReportTarget,
  scheduleReportTargetKey,
  type PxChannelProactiveTarget,
  type PxScheduleChannelsBridge,
  type ScheduleReportTarget,
  type ScheduleRolesHttpView,
  type ScheduleRoleTaskView
} from '../../../shared/schedule-role-contract'
import { MemoryError, MemoryStore, publicSession } from '../role/store'
import { ScheduleRoleStore } from '../role/schedule-role-store'

interface ScheduleTargetLike {
  kind: 'session' | 'new_once' | 'new'
  sessionId?: string
}

interface ScheduleCatalogEntryLike {
  id: string
  title: string
  status: string
  scheduledAt: string
  target: ScheduleTargetLike
  involvedSessionIds?: readonly string[]
}

interface HostScheduleServiceLike {
  catalog(): Promise<readonly ScheduleCatalogEntryLike[]>
  view?(request: { id: string }): Promise<ScheduleCatalogEntryLike | { code: string }>
}

async function readJsonPayload(req: HostHttpRequest): Promise<Record<string, unknown>> {
  if (!String(req.headers['content-type']).startsWith('application/json')) {
    throw new MemoryError('请使用 JSON', 415)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk)
    if (size > 16384) {
      throw new MemoryError('请求过大', 413)
    }
    chunks.push(Buffer.from(chunk))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new MemoryError('JSON 内容无效', 400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryError('操作内容无效', 400)
  }
  return parsed as Record<string, unknown>
}

const PUBLIC_BLOCKED_SCHEDULE_TOOLS = new Set([
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view'
])
const MAX_REPORT_SUMMARY_CHARS = 1500
const ABNORMAL_TURN_REASONS = new Set(['aborted', 'interrupted', 'error', 'blocked', 'max-tokens'])

function extractLatestAssistantSummary(events: readonly HostSessionEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'turn/start') {
      break
    }
    if (ev?.type !== 'assistant/message') {
      continue
    }
    const content = ev.data?.content
    const parts: string[] = []
    if (typeof content === 'string' && content.trim()) {
      parts.push(content.trim())
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
          const text = (block as { text?: unknown }).text
          if (typeof text === 'string' && text.trim()) {
            parts.push(text.trim())
          }
        }
      }
    }
    const joined = parts.join('\n').trim()
    if (joined) {
      return joined.length > MAX_REPORT_SUMMARY_CHARS
        ? joined.slice(0, MAX_REPORT_SUMMARY_CHARS) + '…'
        : joined
    }
  }
  return ''
}

function bindSessionToRole(store: MemoryStore, sessionId: string, roleId: string, pending = false): void {
  const state = store.read()
  const role = state.roles.find((r) => r.id === roleId && !r.archived)
  if (!role) {
    return
  }
  const existing = state.bindings[sessionId]
  if (!existing) {
    store.bind(sessionId, { roleId: role.id, locked: true, ...(pending ? { pending: true } : {}) })
    return
  }
  if (existing.roleId === role.id) {
    if (!existing.locked || (existing.pending && !pending)) {
      store.bind(sessionId, { roleId: role.id, locked: true, ...(pending ? { pending: true } : {}) })
    }
    return
  }
  if (!existing.locked) {
    const selected = store.action(state.revision, { type: 'select', roleId: role.id }, sessionId, null)
    if (!pending || !selected.bindings[sessionId]?.locked) {
      store.bind(sessionId, { roleId: role.id, locked: true, ...(pending ? { pending: true } : {}) })
    }
  }
}

export function registerScheduleRoleRuntime(
  ctx: HostContextLike,
  storagePath: string,
  store: MemoryStore
): void {
  const scheduleRoles = new ScheduleRoleStore(storagePath)
  const activeRuns = new Map<string, { scheduleId: string; occurrenceKey: string }>()
  const abnormalTurns = new Set<string>()

  const getScheduleService = (): HostScheduleServiceLike | undefined =>
    getHostService<HostScheduleServiceLike>(ctx, 'schedule')

  const getChannelsBridge = (): PxScheduleChannelsBridge | undefined => {
    const service = getHostService<PxScheduleChannelsBridge>(ctx, 'pxScheduleChannels')
    return service?.version === 1 ? service : undefined
  }

  const resolveRoleForCatalogEntry = (
    entry: ScheduleCatalogEntryLike
  ): { roleId: string; source: 'agent' | 'manual' | 'inherited' } => {
    const saved = scheduleRoles.get(entry.id)
    const state = store.read()
    if (saved && state.roles.some((r) => r.id === saved.roleId && !r.archived)) {
      return { roleId: saved.roleId, source: saved.source }
    }
    if (entry.target.kind === 'session' && entry.target.sessionId) {
      const bound = state.bindings[entry.target.sessionId]
      if (bound && state.roles.some((r) => r.id === bound.roleId && !r.archived)) {
        return { roleId: bound.roleId, source: 'inherited' }
      }
    }
    for (const sid of entry.involvedSessionIds ?? []) {
      const bound = state.bindings[sid]
      if (bound && state.roles.some((r) => r.id === bound.roleId && !r.archived)) {
        return { roleId: bound.roleId, source: 'agent' }
      }
    }
    return { roleId: 'default', source: 'inherited' }
  }

  let syncing: Promise<void> | undefined
  const syncFromCatalog = async (): Promise<void> => {
    const schedule = getScheduleService()
    if (!schedule?.catalog) {
      return
    }
    if (syncing) {
      return syncing
    }
    syncing = (async () => {
      try {
        const entries = await schedule.catalog()
        const activeIds = new Set<string>()
        const state = store.read()
        for (const entry of entries) {
          activeIds.add(entry.id)
          let record = scheduleRoles.get(entry.id)
          if (!record) {
            const creator = (entry.involvedSessionIds ?? [])
              .map((sid) => state.bindings[sid])
              .find((b) => b && state.roles.some((r) => r.id === b.roleId && !r.archived))
            if (creator) {
              record = scheduleRoles.upsert(entry.id, { roleId: creator.roleId, source: 'agent' })
            }
          }
          if (record && entry.target.kind === 'new_once' && entry.target.sessionId) {
            try {
              bindSessionToRole(store, entry.target.sessionId, record.roleId, true)
            } catch {
              /* reserved session already bound to another role */
            }
          }
        }
        scheduleRoles.pruneMissing(activeIds)
      } catch (error) {
        ctx.logger?.warn?.('自动化任务角色映射同步失败：%s', String(error))
      } finally {
        syncing = undefined
      }
    })()
    return syncing
  }

  ctx.inject(['tools'], (host) => {
    const tools = getHostService<HostToolsService>(host, 'tools')
    return host.effect(
      () =>
        tools?.guard((exec) => {
          if (!PUBLIC_BLOCKED_SCHEDULE_TOOLS.has(exec.name)) {
            return undefined
          }
          const sessionId = exec.agent?.session?.id
          if (!sessionId) {
            return undefined
          }
          const binding = store.read().bindings[sessionId]
          return publicSession(binding) ? '公共渠道会话不允许读取或修改本机自动化任务' : undefined
        }),
      'memory: public channel schedule tool guard'
    )
  })

  ctx.inject(['schedule'], () => {
    void syncFromCatalog()
  })
  ctx.on('schedule/changed', () => {
    void syncFromCatalog()
  })

  ctx.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }: { agent: HostAgentHandle; message: unknown; turn: number }) => {
      const info = extractScheduleReminderInfo(message)
      if (!info?.scheduleIds.length) {
        return
      }
      const primaryId = info.scheduleIds[0]
      const occurrenceKey = `${primaryId}@${info.occurrenceAt ?? String(turn)}`
      abnormalTurns.delete(agent.session.id)
      activeRuns.set(agent.session.id, { scheduleId: primaryId, occurrenceKey })
      const record = scheduleRoles.get(primaryId)
      if (!record) {
        return
      }
      try {
        bindSessionToRole(store, agent.session.id, record.roleId, false)
      } catch (error) {
        ctx.logger?.warn?.('定时任务会话绑定角色失败：%s', String(error))
      }
    },
    { prepend: true }
  )

  ctx.on('session/event', (session: HostSessionHandle, event: HostSessionEvent) => {
    if (event.type !== 'turn/end') {
      return
    }
    const reasonKind = (event.data?.reason as { kind?: string } | undefined)?.kind
    if (reasonKind && ABNORMAL_TURN_REASONS.has(reasonKind)) {
      abnormalTurns.add(session.id)
    }
  })

  ctx.on('agent/turn-stopping', ({ agent, signal }: { agent: HostAgentHandle; signal: AbortSignal }) => {
    const run = activeRuns.get(agent.session.id)
    if (!run) {
      return
    }
    activeRuns.delete(agent.session.id)
    const abnormal = signal.aborted || abnormalTurns.delete(agent.session.id)
    if (abnormal) {
      return
    }
    const record = scheduleRoles.get(run.scheduleId)
    if (!record || record.reportTarget.kind === 'none' || record.lastReportedKey === run.occurrenceKey) {
      return
    }
    const summary = extractLatestAssistantSummary(agent.session.snapshotEvents?.() ?? [])
    if (!summary) {
      return
    }
    const bridge = getChannelsBridge()
    if (!bridge) {
      scheduleRoles.markReported(run.scheduleId, run.occurrenceKey, {
        at: new Date().toISOString(),
        ok: false,
        detail: '渠道主动汇报服务未启用'
      })
      return
    }
    const reportTarget = record.reportTarget
    void (async () => {
      let title = run.scheduleId
      try {
        const viewed = await getScheduleService()?.view?.({ id: run.scheduleId })
        if (viewed && 'title' in viewed && typeof viewed.title === 'string' && viewed.title.trim()) {
          title = viewed.title.trim()
        }
      } catch {
        /* fallback to scheduleId */
      }
      try {
        const result = await bridge.deliverScheduleReport({
          scheduleId: run.scheduleId,
          title,
          roleId: record.roleId,
          sessionId: agent.session.id,
          summary,
          deliveryKey: run.occurrenceKey,
          target: reportTarget
        })
        scheduleRoles.markReported(run.scheduleId, run.occurrenceKey, {
          at: new Date().toISOString(),
          ok: result.delivered,
          detail: result.detail
        })
      } catch (error) {
        scheduleRoles.markReported(run.scheduleId, run.occurrenceKey, {
          at: new Date().toISOString(),
          ok: false,
          detail: error instanceof Error ? error.message : String(error)
        })
      }
    })()
  })

  ctx.on('agent/disposed', ({ agent }: { agent: HostAgentHandle }) => {
    activeRuns.delete(agent.session.id)
    abnormalTurns.delete(agent.session.id)
  })

  ctx.inject(['connection', 'webServer'], (host) => {
    const webServer = getHostService<HostWebServerService>(host, 'webServer')
    const buildView = async (): Promise<ScheduleRolesHttpView> => {
      const schedule = getScheduleService()
      const state = store.read()
      const bridge = getChannelsBridge()
      const targetsByRole: Record<string, PxChannelProactiveTarget[]> = {}
      for (const role of state.roles) {
        if (!role.archived) {
          targetsByRole[role.id] = bridge?.listAuthorizedTargets(role.id) ?? []
        }
      }
      if (!schedule?.catalog) {
        return { available: false, tasks: [], targetsByRole }
      }
      await syncFromCatalog()
      const entries = await schedule.catalog()
      const tasks: ScheduleRoleTaskView[] = entries.map((entry) => {
        const resolved = resolveRoleForCatalogEntry(entry)
        const saved = scheduleRoles.get(entry.id)
        return {
          id: entry.id,
          title: entry.title,
          status: entry.status,
          targetKind: entry.target.kind,
          scheduledAt: entry.scheduledAt,
          roleId: resolved.roleId,
          source: resolved.source,
          reportTarget: saved?.reportTarget ?? { kind: 'none' },
          ...(saved?.lastReportStatus ? { lastReportStatus: saved.lastReportStatus } : {})
        }
      })
      return { available: true, tasks, targetsByRole }
    }

    host.effect(
      () =>
        webServer?.register({
          kind: 'exact',
          path: '/dsh-px-schedule-roles',
          handler: async (req: HostHttpRequest, res: HostHttpResponse) => {
            if (rejectUnauthenticatedRequest(req, res, host.connection as HostAuthentication | undefined)) {
              return
            }
            const send = (status: number, data: unknown) => {
              res.writeHead(status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store'
              })
              res.end(JSON.stringify(data))
            }
            try {
              if (req.method === 'GET') {
                send(200, await buildView())
                return
              }
              if (req.method !== 'POST') {
                send(405, { error: '不支持的请求方法' })
                return
              }
              const body = await readJsonPayload(req)
              const scheduleId = body.scheduleId
              const roleId = body.roleId
              const reportTarget: ScheduleReportTarget = isValidScheduleReportTarget(body.reportTarget)
                ? body.reportTarget
                : { kind: 'none' }
              if (!isValidScheduleId(scheduleId) || typeof roleId !== 'string') {
                throw new MemoryError('自动化任务编号或角色无效', 400)
              }
              const state = store.read()
              if (!state.roles.some((r) => r.id === roleId && !r.archived)) {
                throw new MemoryError('所选角色不存在或已归档', 400)
              }
              if (reportTarget.kind !== 'none') {
                const allowed = getChannelsBridge()?.listAuthorizedTargets(roleId) ?? []
                const key = scheduleReportTargetKey(reportTarget)
                if (!allowed.some((item) => item.targetKey === key)) {
                  throw new MemoryError('所选主动汇报目标未获该角色授权，无法保存', 403)
                }
              }
              scheduleRoles.upsert(scheduleId, { roleId, source: 'manual', reportTarget })
              await syncFromCatalog()
              send(200, await buildView())
            } catch (error) {
              const status = error instanceof MemoryError ? error.status : 400
              send(status, { error: error instanceof Error ? error.message : '操作失败' })
            }
          }
        }),
      'memory: schedule role HTTP API'
    )
  })
}
