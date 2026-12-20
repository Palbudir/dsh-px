import {
  getHostService,
  type HostContextLike,
  type HostHttpRequest,
  type HostHttpResponse,
  type HostWebServerService
} from '../../../shared/host-contracts'
import { rejectUnauthenticatedRequest, type HostAuthentication } from '../../../shared/request-trust'
import {
  isValidScheduleId,
  isValidScheduleReportTarget,
  scheduleReportTargetKey,
  type PxChannelProactiveTarget,
  type PxScheduleChannelsBridge,
  type ScheduleReportTarget,
  type ScheduleRolesHttpView,
  type ScheduleRoleTaskView
} from '../../../shared/schedule-role-contract'
import { MemoryError, type MemoryStore } from '../role/store'
import type { ScheduleRoleStore } from '../role/schedule-role-store'

export interface ScheduleTargetLike {
  kind: 'session' | 'new_once' | 'new'
  sessionId?: string
}

export interface ScheduleCatalogEntryLike {
  id: string
  title: string
  status: string
  scheduledAt: string
  target: ScheduleTargetLike
  involvedSessionIds?: readonly string[]
}

export interface HostScheduleServiceLike {
  catalog(): Promise<readonly ScheduleCatalogEntryLike[]>
  view?(request: { id: string }): Promise<ScheduleCatalogEntryLike | { code: string }>
}

export interface ScheduleRoleHttpDeps {
  ctx: HostContextLike
  store: MemoryStore
  scheduleRoles: ScheduleRoleStore
  getScheduleService: () => HostScheduleServiceLike | undefined
  getChannelsBridge: () => PxScheduleChannelsBridge | undefined
  syncFromCatalog: () => Promise<void>
  resolveRoleForCatalogEntry: (entry: ScheduleCatalogEntryLike) => {
    roleId: string
    source: 'agent' | 'inherited' | 'manual'
  }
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

export function registerScheduleRoleHttp(deps: ScheduleRoleHttpDeps): void {
  const {
    ctx,
    store,
    scheduleRoles,
    getScheduleService,
    getChannelsBridge,
    syncFromCatalog,
    resolveRoleForCatalogEntry
  } = deps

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
              if (body.reportTarget !== undefined && !isValidScheduleReportTarget(body.reportTarget)) {
                throw new MemoryError('主动汇报目标格式无效', 400)
              }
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
              const schedule = getScheduleService()
              if (schedule?.catalog) {
                const entries = await schedule.catalog()
                const matched = entries.find((item) => item.id === scheduleId)
                if (matched?.target.kind === 'session') {
                  const lockedRole = resolveRoleForCatalogEntry(matched).roleId
                  if (lockedRole !== roleId) {
                    throw new MemoryError('固定会话定时任务不可更改归属角色', 400)
                  }
                }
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
