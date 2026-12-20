import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeAtomic } from '../../../shared/atomic-fs'
import {
  isValidScheduleId,
  isValidScheduleReportTarget,
  type ScheduleReportStatus,
  type ScheduleReportTarget,
  type ScheduleRoleRecord
} from '../../../shared/schedule-role-contract'

interface ScheduleRoleFile {
  schemaVersion: 1
  records: Record<string, ScheduleRoleRecord>
}

const VALID_ROLE_ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/

function validRoleId(value: unknown): value is string {
  return typeof value === 'string' && VALID_ROLE_ID_RE.test(value)
}

function cloneCleanReportTarget(raw: unknown): ScheduleReportTarget {
  if (!isValidScheduleReportTarget(raw)) {
    return { kind: 'none' }
  }
  if (raw.kind === 'official-im') {
    return {
      kind: 'official-im',
      provider: raw.provider,
      accountId: raw.accountId,
      conversationId: raw.conversationId
    }
  }
  if (raw.kind === 'qq-onebot') {
    return { kind: 'qq-onebot', conversationId: raw.conversationId }
  }
  if (raw.kind === 'vm-dropzone') {
    return { kind: 'vm-dropzone' }
  }
  return { kind: 'none' }
}

function sanitizeRecord(key: string, raw: unknown): ScheduleRoleRecord | undefined {
  if (!isValidScheduleId(key) || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined
  }
  const obj = raw as Record<string, unknown>
  if (!validRoleId(obj.roleId)) {
    return undefined
  }
  const source = obj.source === 'manual' ? 'manual' : 'agent'
  const reportTarget: ScheduleReportTarget = cloneCleanReportTarget(obj.reportTarget)
  const updatedAt =
    typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : new Date(0).toISOString()
  const lastReportedKey =
    typeof obj.lastReportedKey === 'string' && obj.lastReportedKey.length <= 240
      ? obj.lastReportedKey
      : undefined
  const rawStatus = obj.lastReportStatus
  let lastReportStatus: ScheduleReportStatus | undefined
  if (rawStatus && typeof rawStatus === 'object' && !Array.isArray(rawStatus)) {
    const s = rawStatus as Record<string, unknown>
    if (typeof s.at === 'string' && typeof s.ok === 'boolean' && typeof s.detail === 'string') {
      lastReportStatus = { at: s.at, ok: s.ok, detail: s.detail.slice(0, 300) }
    }
  }
  return {
    scheduleId: key,
    roleId: obj.roleId,
    source,
    reportTarget,
    updatedAt,
    ...(lastReportedKey ? { lastReportedKey } : {}),
    ...(lastReportStatus ? { lastReportStatus } : {})
  }
}

export class ScheduleRoleStore {
  private cache: ScheduleRoleFile | undefined

  constructor(private readonly filePath: string) {}

  read(): Readonly<Record<string, ScheduleRoleRecord>> {
    return this.load().records
  }

  get(scheduleId: string): ScheduleRoleRecord | undefined {
    if (!isValidScheduleId(scheduleId)) {
      return undefined
    }
    return this.load().records[scheduleId]
  }

  upsert(
    scheduleId: string,
    patch: {
      roleId: string
      source: 'agent' | 'manual'
      reportTarget?: ScheduleReportTarget
    }
  ): ScheduleRoleRecord {
    if (!isValidScheduleId(scheduleId)) {
      throw new Error('自动化任务编号无效')
    }
    if (!validRoleId(patch.roleId)) {
      throw new Error('角色标识无效')
    }
    const state = structuredClone(this.load())
    const existing = state.records[scheduleId]
    if (patch.reportTarget !== undefined && !isValidScheduleReportTarget(patch.reportTarget)) {
      throw new Error('主动汇报目标格式无效')
    }
    const nextTarget: ScheduleReportTarget =
      patch.reportTarget !== undefined
        ? cloneCleanReportTarget(patch.reportTarget)
        : existing && existing.roleId === patch.roleId
          ? cloneCleanReportTarget(existing.reportTarget)
          : { kind: 'none' }
    const next: ScheduleRoleRecord = {
      scheduleId,
      roleId: patch.roleId,
      source: patch.source,
      reportTarget: nextTarget,
      updatedAt: new Date().toISOString(),
      ...(existing?.lastReportedKey ? { lastReportedKey: existing.lastReportedKey } : {}),
      ...(existing?.lastReportStatus ? { lastReportStatus: existing.lastReportStatus } : {})
    }
    state.records[scheduleId] = next
    this.save(state)
    return next
  }

  markReported(
    scheduleId: string,
    deliveryKey: string,
    status: ScheduleReportStatus
  ): ScheduleRoleRecord | undefined {
    const state = structuredClone(this.load())
    const existing = state.records[scheduleId]
    if (!existing) {
      return undefined
    }
    const updated: ScheduleRoleRecord = {
      ...existing,
      ...(status.ok ? { lastReportedKey: deliveryKey.slice(0, 240) } : {}),
      lastReportStatus: {
        at: status.at,
        ok: status.ok,
        detail: status.detail.slice(0, 300)
      }
    }
    state.records[scheduleId] = updated
    this.save(state)
    return updated
  }

  pruneMissing(activeIds: ReadonlySet<string>): number {
    const state = structuredClone(this.load())
    let removed = 0
    for (const id of Object.keys(state.records)) {
      if (!activeIds.has(id)) {
        delete state.records[id]
        removed++
      }
    }
    if (removed > 0) {
      this.save(state)
    }
    return removed
  }

  private load(): ScheduleRoleFile {
    if (this.cache) {
      return this.cache
    }
    const empty: ScheduleRoleFile = { schemaVersion: 1, records: {} }
    if (!existsSync(this.filePath)) {
      this.cache = empty
      return empty
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as { records?: Record<string, unknown> }
      const records: Record<string, ScheduleRoleRecord> = {}
      if (parsed?.records && typeof parsed.records === 'object') {
        for (const [key, value] of Object.entries(parsed.records)) {
          const clean = sanitizeRecord(key, value)
          if (clean) {
            records[key] = clean
          }
        }
      }
      this.cache = { schemaVersion: 1, records }
      return this.cache
    } catch {
      try {
        copyFileSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`)
      } catch {
        /* best-effort quarantine backup */
      }
      this.cache = empty
      return empty
    }
  }

  private save(next: ScheduleRoleFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeAtomic(this.filePath, JSON.stringify(next, null, 2) + '\n')
    this.cache = next
  }
}
