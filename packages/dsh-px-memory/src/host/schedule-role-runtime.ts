import {
  getHostService,
  type HostAgentHandle,
  type HostContextLike,
  type HostSessionEvent,
  type HostSessionHandle,
  type HostToolsService
} from '../../../shared/host-contracts'
import {
  extractScheduleReminderInfo,
  isValidScheduleId,
  type PxScheduleChannelsBridge
} from '../../../shared/schedule-role-contract'
import { MemoryStore, publicSession } from '../role/store'
import { ScheduleRoleStore } from '../role/schedule-role-store'
import {
  registerScheduleRoleHttp,
  type HostScheduleServiceLike,
  type ScheduleCatalogEntryLike
} from './schedule-role-http'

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

function extractCreatedScheduleId(result: unknown): string | undefined {
  if (typeof result === 'string') {
    try {
      const parsed = JSON.parse(result) as { id?: unknown; schedule?: { id?: unknown } }
      const id = parsed?.id ?? parsed?.schedule?.id
      if (isValidScheduleId(id)) {
        return id
      }
    } catch {
      const matched = result.match(/"id"\s*:\s*"([^"]+)"/)
      if (matched && isValidScheduleId(matched[1])) {
        return matched[1]
      }
    }
    return undefined
  }
  if (result && typeof result === 'object') {
    const obj = result as { id?: unknown; schedule?: { id?: unknown } }
    const id = obj.id ?? obj.schedule?.id
    return isValidScheduleId(id) ? id : undefined
  }
  return undefined
}

export function registerScheduleRoleRuntime(
  ctx: HostContextLike,
  scheduleRolesPath: string,
  store: MemoryStore
): void {
  const scheduleRoles = new ScheduleRoleStore(scheduleRolesPath)
  const activeRuns = new Map<string, { scheduleId: string; occurrenceKey: string }>()
  const abnormalTurns = new Set<string>()
  const inFlightReports = new Set<string>()

  const getScheduleService = (): HostScheduleServiceLike | undefined =>
    getHostService<HostScheduleServiceLike>(ctx, 'schedule')

  const getChannelsBridge = (): PxScheduleChannelsBridge | undefined =>
    getHostService<PxScheduleChannelsBridge>(ctx, 'pxScheduleChannels')

  const resolveRoleForCatalogEntry = (
    entry: ScheduleCatalogEntryLike
  ): { roleId: string; source: 'agent' | 'inherited' | 'manual' } => {
    const state = store.read()
    const activeRole = (roleId: string | undefined): string | undefined =>
      roleId && state.roles.some((r) => r.id === roleId && !r.archived) ? roleId : undefined

    if (entry.target.kind === 'session' && entry.target.sessionId) {
      const bound = state.bindings[entry.target.sessionId]
      const valid = activeRole(bound?.roleId)
      if (valid) {
        return { roleId: valid, source: 'inherited' }
      }
    }
    const existing = scheduleRoles.get(entry.id)
    if (existing) {
      const valid = activeRole(existing.roleId)
      if (valid) {
        return { roleId: valid, source: existing.source }
      }
    }
    for (const sid of entry.involvedSessionIds ?? []) {
      const bound = state.bindings[sid]
      if (!bound || publicSession(bound)) {
        continue
      }
      const valid = activeRole(bound.roleId)
      if (valid) {
        return { roleId: valid, source: 'agent' }
      }
    }
    return {
      roleId: activeRole('default') ?? state.roles.find((r) => !r.archived)?.id ?? 'default',
      source: 'inherited'
    }
  }

  let syncing = false
  let resyncRequested = false
  const syncFromCatalog = async (): Promise<void> => {
    if (syncing) {
      resyncRequested = true
      return
    }
    const schedule = getScheduleService()
    if (!schedule?.catalog) {
      return
    }
    syncing = true
    try {
      const entries = await schedule.catalog()
      const activeIds = new Set<string>()
      for (const entry of entries) {
        activeIds.add(entry.id)
        const existing = scheduleRoles.get(entry.id)
        if (!existing) {
          const resolved = resolveRoleForCatalogEntry(entry)
          const source = resolved.source === 'manual' ? 'manual' : 'agent'
          scheduleRoles.upsert(entry.id, { roleId: resolved.roleId, source })
        }
        const effectiveRoleId = scheduleRoles.get(entry.id)?.roleId
        if (effectiveRoleId && entry.target.kind === 'new_once' && entry.target.sessionId) {
          bindSessionToRole(store, entry.target.sessionId, effectiveRoleId, true)
        }
      }
      scheduleRoles.pruneMissing(activeIds)
    } catch (error) {
      ctx.logger?.warn?.('同步定时任务角色归属失败：%s', String(error))
    } finally {
      syncing = false
      if (resyncRequested) {
        resyncRequested = false
        void syncFromCatalog()
      }
    }
  }

  ctx.inject(['tools'], (host) => {
    const tools = getHostService<HostToolsService>(host, 'tools')
    return host.effect(
      () =>
        tools?.guard((exec) => {
          if (!exec.name.startsWith('schedule_')) {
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

  // Synchronously capture creator Role when schedule_create returns, closing startup/creation race.
  ctx.on(
    'tools/post-execute',
    (payload: { name?: string; agent?: HostAgentHandle; result?: unknown } | undefined) => {
      if (payload?.name !== 'schedule_create') {
        return
      }
      const createdId = extractCreatedScheduleId(payload.result)
      const sessionId = payload.agent?.session?.id
      if (!createdId || !sessionId) {
        return
      }
      const state = store.read()
      const binding = state.bindings[sessionId]
      if (!binding || publicSession(binding)) {
        return
      }
      if (!state.roles.some((r) => r.id === binding.roleId && !r.archived)) {
        return
      }
      if (!scheduleRoles.get(createdId)) {
        scheduleRoles.upsert(createdId, { roleId: binding.roleId, source: 'agent' })
      }
    }
  )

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
      const rawKey = `${primaryId}@${info.occurrenceAt ?? `${agent.session.id}:${turn}`}`
      const occurrenceKey = rawKey.slice(0, 240)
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
    if (
      !record ||
      record.reportTarget.kind === 'none' ||
      record.lastReportedKey === run.occurrenceKey ||
      inFlightReports.has(run.occurrenceKey)
    ) {
      return
    }
    // Verify the session actually executed as this non-archived, non-public Role (no cross-role leak).
    const memState = store.read()
    const binding = memState.bindings[agent.session.id]
    if (
      !binding ||
      publicSession(binding) ||
      binding.roleId !== record.roleId ||
      !memState.roles.some((r) => r.id === record.roleId && !r.archived)
    ) {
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
    inFlightReports.add(run.occurrenceKey)
    void (async () => {
      try {
        let title = run.scheduleId
        try {
          const viewed = await getScheduleService()?.view?.({ id: run.scheduleId })
          if (viewed && 'title' in viewed && typeof viewed.title === 'string' && viewed.title.trim()) {
            title = viewed.title.trim()
          }
        } catch {
          /* fallback to scheduleId */
        }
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
      } finally {
        inFlightReports.delete(run.occurrenceKey)
      }
    })()
  })

  ctx.on('agent/disposed', ({ agent }: { agent: HostAgentHandle }) => {
    activeRuns.delete(agent.session.id)
    abnormalTurns.delete(agent.session.id)
  })

  registerScheduleRoleHttp({
    ctx,
    store,
    scheduleRoles,
    getScheduleService,
    getChannelsBridge,
    syncFromCatalog,
    resolveRoleForCatalogEntry
  })
}
