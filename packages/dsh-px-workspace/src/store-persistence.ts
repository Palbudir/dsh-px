import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import type { Dispatch, Schedule, Timing, WorkspaceState } from './model'

export class InputError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message)
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined
}

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) {
    throw new InputError('记录标识无效')
  }
  return value
}

export function text(value: unknown, max: number, required = true): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new InputError(`文本不能为空且不能超过 ${max} 字符`)
  }
  return value
}

export function timing(value: unknown): Timing {
  if (isRecord(value)) {
    if (
      value.kind === 'once' &&
      typeof value.at === 'number' &&
      Number.isSafeInteger(value.at) &&
      value.at > 0 &&
      value.at < 8640000000000000
    ) {
      return { kind: 'once', at: value.at }
    }
    if (
      value.kind === 'interval' &&
      typeof value.minutes === 'number' &&
      Number.isInteger(value.minutes) &&
      value.minutes >= 1 &&
      value.minutes <= 525600
    ) {
      return { kind: 'interval', minutes: value.minutes }
    }
    if (
      value.kind === 'daily' &&
      typeof value.time === 'string' &&
      /^([01]\d|2[0-3]):[0-5]\d$/.test(value.time)
    ) {
      return { kind: 'daily', time: value.time }
    }
  }
  throw new InputError('请选择有效时间；间隔至少 1 分钟')
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0
}

const DISPATCH_STATUSES = new Set([
  'dispatching',
  'queued',
  'uncertain',
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
])

export function validateWorkspaceState(v: unknown): asserts v is WorkspaceState {
  if (
    !isRecord(v) ||
    v.version !== 1 ||
    !Array.isArray(v.annotations) ||
    !Array.isArray(v.schedules) ||
    v.annotations.length > 2000 ||
    v.schedules.length > 100
  ) {
    throw new Error('工作区数据格式不受支持')
  }
  const ids = new Set<string>()
  for (const a of v.annotations) {
    if (!isRecord(a)) {
      throw new Error('批注数据损坏')
    }
    const id = identifier(a.id)
    identifier(a.sessionId)
    identifier(a.messageId)
    text(a.quote, 8000)
    text(a.note, 4000, false)
    if (
      typeof a.seq !== 'number' ||
      !Number.isInteger(a.seq) ||
      a.seq < 0 ||
      (a.role !== 'user' && a.role !== 'assistant') ||
      typeof a.sourceHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(a.sourceHash) ||
      !finite(a.updatedAt) ||
      ids.has(id)
    ) {
      throw new Error('批注数据损坏')
    }
    ids.add(id)
  }
  for (const s of v.schedules) {
    if (!isRecord(s)) {
      throw new Error('定时任务数据损坏')
    }
    const id = identifier(s.id)
    identifier(s.sessionId)
    text(s.title, 100)
    text(s.prompt, 4000)
    timing(s.timing)
    if (
      typeof s.enabled !== 'boolean' ||
      !(s.nextAt === null || finite(s.nextAt)) ||
      (s.enabled && s.nextAt === null) ||
      !finite(s.updatedAt) ||
      !Array.isArray(s.history) ||
      s.history.length > 20 ||
      ids.has(id)
    ) {
      throw new Error('定时任务数据损坏')
    }
    if (typeof s.timeZone !== 'string') {
      throw new Error('任务时区缺失')
    }
    new Intl.DateTimeFormat('en', { timeZone: s.timeZone })
    for (const h of s.history) {
      if (
        !isRecord(h) ||
        !finite(h.time) ||
        typeof h.status !== 'string' ||
        !DISPATCH_STATUSES.has(h.status) ||
        typeof h.requestId !== 'string' ||
        (h.detail !== undefined && typeof h.detail !== 'string') ||
        (h.turn !== undefined &&
          (typeof h.turn !== 'number' || !Number.isSafeInteger(h.turn) || h.turn < 0)) ||
        (h.startedAt !== undefined && !finite(h.startedAt)) ||
        (h.finishedAt !== undefined && !finite(h.finishedAt))
      ) {
        throw new Error('投递记录损坏')
      }
    }
    ids.add(id)
  }
}

export const MAX_WORKSPACE_BYTES = 32 * 1024 * 1024

export function readState(path: string): WorkspaceState {
  if (statSync(path).size > MAX_WORKSPACE_BYTES) {
    throw new Error('工作区数据文件过大')
  }
  const state: unknown = JSON.parse(readFileSync(path, 'utf8'))
  validateWorkspaceState(state)
  return state
}

export function writeAtomic(path: string, value: string): void {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, value, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temporary, path)
  } finally {
    try {
      unlinkSync(temporary)
    } catch (error: unknown) {
      if (errorCode(error) !== 'ENOENT') {
        throw error
      }
    }
  }
}

export interface StorageStatus {
  ready: boolean
  revision: string
  error?: string
  snapshots: Array<{ id: string; createdAt: number; annotations: number; schedules: number }>
}

export function fileRevision(path: string): string {
  try {
    const stat = statSync(path)
    return createHash('sha256')
      .update(
        stat.size <= MAX_WORKSPACE_BYTES
          ? readFileSync(path)
          : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
      )
      .digest('hex')
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') {
      return 'missing'
    }
    throw error
  }
}

export function withFact(previous: Dispatch, fact: Dispatch): Dispatch {
  return {
    ...previous,
    status: fact.status,
    detail: fact.detail,
    turn: fact.turn,
    startedAt: fact.startedAt,
    finishedAt: fact.finishedAt
  }
}

export function markInterruptedDispatches(schedules: Schedule[], now: number): void {
  for (const s of schedules) {
    if (s.history.some((h) => h.status === 'dispatching')) {
      s.enabled = false
      s.nextAt = null
      s.updatedAt = now
      for (const h of s.history) {
        if (h.status === 'dispatching') {
          h.status = 'uncertain'
          h.detail = '上次投递期间服务中断；请先检查目标会话，确认后再启用或立即投递。'
        }
      }
    }
  }
}
