import { constants, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { diagnostic } from './diagnostics'
import type { Annotation, Message, Schedule, WorkspaceState } from './model'
import { quoteMatches } from './quote-text'
import {
  errorCode,
  fileRevision,
  identifier,
  InputError,
  isRecord,
  MAX_WORKSPACE_BYTES,
  readState,
  text,
  validateWorkspaceState,
  writeAtomic,
  type StorageStatus
} from './store-persistence'

export {
  InputError,
  identifier,
  timing,
  validateWorkspaceState,
  type StorageStatus
} from './store-persistence'
export { Scheduler, type ScheduleInput } from './scheduler'

export class WorkspaceStore {
  private state: WorkspaceState
  private revision: string

  constructor(readonly path: string) {
    try {
      this.state = readState(path)
    } catch (error: unknown) {
      if (
        errorCode(error) !== 'ENOENT' ||
        ['last-good', 'previous'].some((id) => existsSync(`${path}.${id}.json`))
      ) {
        throw new Error('无法读取会话工作区数据，请保留原文件并检查日志。' + String(error))
      }
      this.state = { version: 1, annotations: [], schedules: [] }
    }
    this.revision = fileRevision(path)
    if (this.revision !== 'missing') {
      try {
        writeAtomic(this.path + '.last-good.json', JSON.stringify(this.state))
      } catch {
        diagnostic('workspace.backup-failed', { path: this.path })
      }
    }
  }

  static status(path: string): StorageStatus {
    let ready = true
    let error: string | undefined
    try {
      readState(path)
    } catch (failure: unknown) {
      if (errorCode(failure) !== 'ENOENT') {
        ready = false
        error = '批注与定时配置无法读取。原文件已保留；可恢复有效快照，会话正文和产物仍可查看。'
      }
    }
    const snapshots: StorageStatus['snapshots'] = []
    for (const id of ['last-good', 'previous']) {
      const snapshotPath = `${path}.${id}.json`
      try {
        const state = readState(snapshotPath)
        snapshots.push({
          id,
          createdAt: statSync(snapshotPath).mtimeMs,
          annotations: state.annotations.length,
          schedules: state.schedules.length
        })
      } catch {
        /* Only validated snapshots are offered for recovery. */
      }
    }
    if (!existsSync(path) && ['last-good', 'previous'].some((id) => existsSync(`${path}.${id}.json`))) {
      ready = false
      error = '批注与定时配置文件缺失。现有快照已保留，可恢复后继续使用。'
    }
    return { ready, revision: fileRevision(path), ...(error ? { error } : {}), snapshots }
  }

  static restore(path: string, snapshotId: unknown, revision: unknown, now = Date.now()): WorkspaceStore {
    if (snapshotId !== 'last-good' && snapshotId !== 'previous') {
      throw new InputError('恢复快照无效')
    }
    const status = this.status(path)
    if (status.ready) {
      throw new InputError('当前数据可读取，无需恢复', 409)
    }
    if (typeof revision !== 'string' || revision !== status.revision) {
      throw new InputError('存储文件已变化，请刷新后重试', 409)
    }
    const recovered = readState(`${path}.${snapshotId}.json`)
    for (const schedule of recovered.schedules) {
      schedule.enabled = false
      schedule.nextAt = null
      schedule.updatedAt = Math.max(now, schedule.updatedAt + 1)
      for (const dispatch of schedule.history) {
        if (['dispatching', 'queued', 'running'].includes(dispatch.status)) {
          dispatch.status = 'uncertain'
          dispatch.detail = '从备份恢复；请先检查目标会话的执行结果，再决定是否继续。'
        }
      }
    }
    validateWorkspaceState(recovered)
    // Copy first: a failed replacement still leaves both the original and its preserved copy intact.
    if (revision !== 'missing') {
      copyFileSync(path, `${path}.corrupt-${now}-${randomUUID()}.json`, constants.COPYFILE_EXCL)
    }
    if (fileRevision(path) !== revision) {
      throw new InputError('存储文件在恢复前已变化，请刷新后重试', 409)
    }
    writeAtomic(path, JSON.stringify(recovered))
    return new WorkspaceStore(path)
  }

  snapshot(): WorkspaceState {
    return structuredClone(this.state)
  }

  schedules(): Schedule[] {
    return structuredClone(this.state.schedules)
  }

  annotations(
    sessionId: string,
    before?: string
  ): { annotations: Annotation[]; total: number; nextBefore: string | null } {
    const all = this.state.annotations
      .filter((a) => a.sessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    let rows = all
    if (before !== undefined) {
      const match = /^(\d{1,15}):([a-zA-Z0-9_-]{1,200})$/.exec(before)
      if (!match) {
        throw new InputError('批注分页参数无效')
      }
      const time = Number(match[1])
      const id = match[2]
      rows = rows.filter((a) => a.updatedAt < time || (a.updatedAt === time && a.id < id))
    }
    const page = rows.slice(0, 20)
    const last = page[page.length - 1]
    return {
      annotations: structuredClone(page),
      total: all.length,
      nextBefore: rows.length > 20 ? `${last.updatedAt}:${last.id}` : null
    }
  }

  update(fn: (state: WorkspaceState) => void): void {
    const next = this.snapshot()
    fn(next)
    validateWorkspaceState(next)
    const serialized = JSON.stringify(next)
    if (Buffer.byteLength(serialized) > MAX_WORKSPACE_BYTES) {
      throw new InputError('工作区记录已达 32 MB 上限，请先清理旧批注或任务')
    }
    mkdirSync(dirname(this.path), { recursive: true })
    if (fileRevision(this.path) !== this.revision) {
      throw new InputError('存储文件已被其他操作修改；为保留数据，请重新加载服务后重试。', 409)
    }
    // Preserve the last committed state before replacement. Never rotate an unreadable source into a backup.
    try {
      const disk = readState(this.path)
      writeAtomic(this.path + '.previous.json', JSON.stringify(disk))
    } catch (error: unknown) {
      if (errorCode(error) !== 'ENOENT') {
        throw new InputError('现有数据或备份无法读取；未写入修改，请检查数据目录。', 503)
      }
    }
    // Publish memory only after the atomic replacement succeeds.
    writeAtomic(this.path, serialized)
    this.state = next
    this.revision = createHash('sha256').update(serialized).digest('hex')
    try {
      writeAtomic(this.path + '.last-good.json', serialized)
    } catch {
      // The primary commit succeeded. Do not report a failed mutation and invite an unsafe retry.
      diagnostic('workspace.backup-failed', { path: this.path })
    }
  }

  saveAnnotation(input: unknown, source: Message, now = Date.now()): Annotation {
    const data = isRecord(input) ? input : {}
    const sessionId = identifier(data.sessionId)
    const quote = text(data.quote, 8000)
    const note = text(data.note, 4000, false)
    if (source.id !== data.messageId || !quoteMatches(source.text, quote)) {
      throw new InputError('引用必须是所选消息中的连续原文')
    }
    const id = data.id === undefined ? randomUUID() : identifier(data.id)
    const sourceHash = createHash('sha256').update(source.text).digest('hex')
    let saved!: Annotation
    this.update((state) => {
      const old = state.annotations.find((a) => a.id === id)
      if (data.id !== undefined && !old) {
        throw new InputError('批注已删除', 404)
      }
      if (
        old &&
        (old.sessionId !== sessionId || old.messageId !== source.id || old.updatedAt !== data.updatedAt)
      ) {
        throw new InputError('批注已变化，请刷新后重试', 409)
      }
      if (!old && state.annotations.length >= 2000) {
        throw new InputError('批注已达上限，请先清理旧批注')
      }
      saved = {
        id,
        sessionId,
        messageId: source.id,
        seq: source.seq,
        role: source.role,
        sourceHash,
        quote,
        note,
        updatedAt: Math.max(now, (old?.updatedAt ?? 0) + 1)
      }
      state.annotations = [...state.annotations.filter((a) => a.id !== id), saved]
    })
    return saved
  }

  deleteAnnotation(input: unknown): void {
    const data = isRecord(input) ? input : {}
    const id = identifier(data.id)
    this.update((state) => {
      const old = state.annotations.find((a) => a.id === id)
      if (!old) {
        throw new InputError('批注已删除', 404)
      }
      if (old.updatedAt !== data.updatedAt) {
        throw new InputError('批注已变化，请刷新', 409)
      }
      state.annotations = state.annotations.filter((a) => a.id !== id)
    })
  }
}
