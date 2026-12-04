import { randomUUID } from 'node:crypto'
import { diagnostic } from './diagnostics'
import { nextOccurrence, type Dispatch, type Schedule, type Timing } from './model'
import {
  identifier,
  InputError,
  isRecord,
  markInterruptedDispatches,
  text,
  timing,
  withFact
} from './store-persistence'
import type { WorkspaceStore } from './store'

export interface ScheduleInput {
  id?: string
  updatedAt?: number
  title: string
  sessionId: string
  prompt: string
  timing: Timing
  enabled: boolean
}

const isPendingDispatch = (h: Dispatch): boolean => h.status === 'queued' || h.status === 'running'
const isUnsettledDispatch = (h: Dispatch): boolean => isPendingDispatch(h) || h.status === 'uncertain'

export class Scheduler {
  private busy = new Set<string>()
  private stopped = false
  private ticking = false
  constructor(
    readonly store: WorkspaceStore,
    private readonly deliver: (schedule: Schedule, requestId: string) => Promise<void>,
    private readonly zoneSource: string | (() => string) = () =>
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    private readonly now = Date.now,
    private readonly observe?: (schedule: Schedule) => Promise<Dispatch[]>
  ) {
    if (store.schedules().some((s) => s.history.some((h) => h.status === 'dispatching'))) {
      store.update((state) => markInterruptedDispatches(state.schedules, this.now()))
    }
  }
  get zone(): string {
    return typeof this.zoneSource === 'function' ? this.zoneSource() : this.zoneSource
  }
  stop(): void {
    this.stopped = true
  }
  save(input: ScheduleInput): Schedule {
    const id = input.id === undefined ? randomUUID() : identifier(input.id)
    this.guard(id)
    const title = text(input.title, 100)
    const prompt = text(input.prompt, 4000)
    const sessionId = identifier(input.sessionId)
    const rule = timing(input.timing)
    if (typeof input.enabled !== 'boolean') {
      throw new InputError('启用状态无效')
    }
    const now = this.now()
    if (input.enabled && rule.kind === 'once' && rule.at <= now) {
      throw new InputError('一次性任务请选择将来的时间')
    }
    let saved!: Schedule
    this.store.update((state) => {
      const old = state.schedules.find((s) => s.id === id)
      if (input.id !== undefined && !old) {
        throw new InputError('任务已删除', 404)
      }
      if (old && old.updatedAt !== input.updatedAt) {
        throw new InputError('任务已变化，请刷新后重试', 409)
      }
      if (old && old.sessionId !== sessionId && old.history.some(isUnsettledDispatch)) {
        throw new InputError(
          '上次触发尚未确认结束，不能更改目标会话；请先核对原会话。结果仍不确定时，请为新目标新建任务。',
          409
        )
      }
      if (!old && state.schedules.length >= 100) {
        throw new InputError('任务已达上限，请先清理')
      }
      if (input.enabled && state.schedules.filter((s) => s.id !== id && s.enabled).length >= 20) {
        throw new InputError('最多同时启用 20 个定时任务')
      }
      const unchanged =
        old?.enabled && old.timeZone === this.zone && JSON.stringify(old.timing) === JSON.stringify(rule)
      saved = {
        id,
        title,
        sessionId,
        prompt,
        timing: rule,
        enabled: input.enabled,
        nextAt: input.enabled ? (unchanged ? old!.nextAt : nextOccurrence(rule, now)) : null,
        timeZone: this.zone,
        history: old?.history ?? [],
        updatedAt: Math.max(now, (old?.updatedAt ?? 0) + 1)
      }
      state.schedules = [...state.schedules.filter((s) => s.id !== id), saved]
    })
    return saved
  }
  remove(input: { id: string; updatedAt: number }): void {
    this.guard(identifier(input.id))
    this.store.update((state) => {
      const s = state.schedules.find((row) => row.id === input.id)
      if (!s) {
        throw new InputError('任务已删除', 404)
      }
      if (s.updatedAt !== input.updatedAt) {
        throw new InputError('任务已变化，请刷新', 409)
      }
      state.schedules = state.schedules.filter((row) => row.id !== input.id)
    })
  }
  private guard(id: string): void {
    if (this.stopped) {
      throw new InputError('调度服务已停止', 503)
    }
    if (this.busy.has(id)) {
      throw new InputError('任务正在投递，请稍后操作', 409)
    }
  }
  async tick(): Promise<void> {
    if (this.stopped || this.ticking) {
      return
    }
    this.ticking = true
    try {
      await this.reconcile()
      if (this.stopped) {
        return
      }
      // Bound one tick and skip already claimed jobs. Recurrences are calculated from now, never replayed in a burst.
      const due = this.store
        .schedules()
        .filter(
          (s) =>
            s.enabled &&
            (s.timeZone !== this.zone ||
              (s.nextAt !== null && s.nextAt <= this.now() && !s.history.some(isPendingDispatch))) &&
            !this.busy.has(s.id)
        )
        .slice(0, 3)
      for (const snapshot of due) {
        if (this.stopped) {
          return
        }
        // An earlier delivery awaited host I/O. Re-read before acting on the next selected task.
        const s = this.store.schedules().find((item) => item.id === snapshot.id)
        if (
          !s ||
          !s.enabled ||
          s.updatedAt !== snapshot.updatedAt ||
          s.nextAt !== snapshot.nextAt ||
          this.busy.has(s.id)
        ) {
          continue
        }
        if (s.timeZone !== this.zone) {
          this.store.update((state) => {
            const row = state.schedules.find((r) => r.id === s.id)!
            row.enabled = false
            row.nextAt = null
            row.updatedAt = Math.max(this.now(), row.updatedAt + 1)
            row.history = [
              {
                requestId: randomUUID(),
                time: this.now(),
                status: 'uncertain' as const,
                detail: '本机时区已变化，任务暂停；请编辑确认时间后启用。'
              },
              ...row.history
            ].slice(0, 20)
          })
        } else if (s.nextAt !== null && s.nextAt <= this.now()) {
          await this.run(s.id)
        }
      }
    } finally {
      this.ticking = false
    }
  }
  async reconcile(): Promise<void> {
    if (!this.observe || this.stopped) {
      return
    }
    const candidates = this.store.schedules().filter((s) => s.history.some(isUnsettledDispatch))
    for (const schedule of candidates) {
      if (this.stopped) {
        return
      }
      let facts: Dispatch[]
      try {
        facts = await this.observe(schedule)
      } catch (error: unknown) {
        const failure = isRecord(error) ? error : undefined
        if (failure?.status !== 404 && failure?.code !== 'SESSION_NOT_FOUND') {
          continue
        }
        facts = schedule.history.filter(isPendingDispatch).map((h) => ({
          ...h,
          status: 'interrupted',
          finishedAt: this.now(),
          detail: '目标会话已不存在；定时任务已暂停，请选择有效会话。'
        }))
      }
      if (this.stopped) {
        return
      }
      const current = this.store.schedules().find((s) => s.id === schedule.id)
      if (!current || this.busy.has(current.id)) {
        continue
      }
      const changed = facts.filter((fact) => {
        const old = current.history.find((h) => h.requestId === fact.requestId)
        return old && isUnsettledDispatch(old) && JSON.stringify(withFact(old, fact)) !== JSON.stringify(old)
      })
      if (!changed.length) {
        continue
      }
      this.store.update((state) => {
        const row = state.schedules.find((s) => s.id === schedule.id)!
        for (const fact of changed) {
          const old = row.history.find((h) => h.requestId === fact.requestId)!
          Object.assign(old, withFact(old, fact))
          if (fact.status === 'failed' || fact.status === 'interrupted') {
            row.enabled = false
            row.nextAt = null
          }
        }
        row.updatedAt = Math.max(this.now(), row.updatedAt + 1)
      })
    }
  }
  async run(id: string): Promise<Schedule> {
    this.guard(identifier(id))
    const schedule = this.store.schedules().find((s) => s.id === id)
    if (!schedule) {
      throw new InputError('任务不存在', 404)
    }
    if (schedule.history.some(isPendingDispatch)) {
      throw new InputError('上次触发仍在队列或执行中，请先查看目标会话。', 409)
    }
    const now = this.now()
    const requestId = randomUUID()
    this.busy.add(id)
    try {
      this.store.update((state) => {
        const s = state.schedules.find((row) => row.id === id)!
        s.history = [{ requestId, time: now, status: 'dispatching' as const }, ...s.history].slice(0, 20)
        s.updatedAt = Math.max(now, s.updatedAt + 1)
        if (s.timing.kind === 'once') {
          s.enabled = false
          s.nextAt = null
        } else if (s.enabled && (s.nextAt ?? 0) <= now) {
          s.nextAt = nextOccurrence(s.timing, now)
        }
      })
      diagnostic('schedule.dispatching', { taskId: id, sessionId: schedule.sessionId, requestId })
      let detail: string | undefined
      try {
        await this.deliver(schedule, requestId)
      } catch (error) {
        detail = '投递未确认，请先检查目标会话再重试。' + String(error).slice(0, 500)
      }
      // A reloaded plugin may already have recovered this claim into a new store.
      // Never let the retired instance overwrite that store with stale memory.
      if (this.stopped) {
        throw new InputError('服务在投递期间停止；重启后请先检查目标会话。', 503)
      }
      // If this save fails the durable dispatching claim is recovered as uncertain on restart.
      try {
        this.store.update((state) => {
          const s = state.schedules.find((row) => row.id === id)!
          const h = s.history.find((entry) => entry.requestId === requestId)!
          h.status = detail ? 'uncertain' : 'queued'
          h.detail = detail
          s.updatedAt = Math.max(this.now(), s.updatedAt + 1)
          if (detail) {
            s.enabled = false
            s.nextAt = null
          }
        })
      } catch {
        this.stop()
        throw new InputError('投递结果无法保存；调度已停止。请检查目标会话与数据目录后重启应用。', 503)
      }
      diagnostic('schedule.settled', {
        taskId: id,
        sessionId: schedule.sessionId,
        requestId,
        status: detail ? 'uncertain' : 'queued'
      })
      return this.store.schedules().find((s) => s.id === id)!
    } finally {
      this.busy.delete(id)
    }
  }
}
