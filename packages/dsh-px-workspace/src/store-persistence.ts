import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { writeAtomic as sharedWriteAtomic, type AtomicOperations } from '../../shared/atomic-fs'
import type { WorkspaceState } from './model'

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

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0
}

export function validateWorkspaceState(v: unknown): asserts v is WorkspaceState {
  if (
    !isRecord(v) ||
    v.version !== 1 ||
    !Array.isArray(v.annotations) ||
    (v.schedules !== undefined && !Array.isArray(v.schedules)) ||
    v.annotations.length > 2000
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

export function writeAtomic(path: string, value: string, operations?: AtomicOperations): void {
  mkdirSync(dirname(path), { recursive: true })
  sharedWriteAtomic(path, value, operations)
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
