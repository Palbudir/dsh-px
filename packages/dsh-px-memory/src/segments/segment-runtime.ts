import { randomUUID } from 'node:crypto'
import { MemoryError, isInternalSession, type MemoryStore } from '../persona/store'
import { service, type HistoryIndex } from '../history/history'
import {
  createSegmentCommitter,
  segmentStillVisible,
  type SegmentAgentLike,
  type SegmentSessionLike
} from './segment-context'
import { SegmentStore, type SegmentRecord } from './segment-store'
import type { KnowledgeBank } from '../knowledge/knowledge'
import {
  hashValue,
  prepareSegmentJob,
  resolveSegmentIdentity,
  resolveSegmentRoute,
  resolveSegmentSettings,
  type MemoryDecision,
  type RunningSegment,
  type SegmentCommitter
} from './segment-runtime-helpers'
import {
  applySegmentMemoryDecision,
  commitReadySegment,
  reconcileUnfinishedSegments
} from './segment-memory-commit'

interface AgentsLookupService {
  get?: (sessionId: string) => SegmentAgentLike | undefined
}

/** Native Job prepares immutable older evidence; only a native pre-step boundary can commit it. */
export class SegmentRuntime {
  readonly epoch = randomUUID()
  readonly store: SegmentStore
  private stopped = false
  private disposing?: Promise<void>
  private committer?: SegmentCommitter
  private starting?: Promise<void>
  private running = new Map<string, RunningSegment>()
  private admissions = new Map<string, RunningSegment>()
  private commits = new Map<string, Promise<void>>()
  private memoryDecisions = new Map<string, { request: string; settled: Promise<MemoryDecision> }>()
  private shutdown = new AbortController()
  private retry = new Set<string>()
  private problem = new Map<string, string>()

  constructor(
    private host: unknown,
    private identities: MemoryStore,
    private knowledge: KnowledgeBank,
    private history: HistoryIndex,
    path: string
  ) {
    this.store = new SegmentStore(path)
  }

  ready(): Promise<void> {
    return (this.starting ??= createSegmentCommitter(this.host).then(async (committer) => {
      if (this.stopped) {
        await committer.dispose()
      } else {
        this.committer = committer
      }
    }))
  }

  private valid(record: SegmentRecord, agent: SegmentAgentLike): boolean {
    try {
      return (
        !this.stopped &&
        resolveSegmentSettings(this.host, this.store, record.sessionId).enabled &&
        resolveSegmentIdentity(this.host, this.identities, record.sessionId).fingerprint ===
          record.identity &&
        hashValue(resolveSegmentRoute(this.host, agent)) === hashValue(record.route)
      )
    } catch {
      return false
    }
  }

  async boundary(agent: SegmentAgentLike, signal: AbortSignal): Promise<void> {
    if (this.stopped || !this.committer || isInternalSession(agent.session.id)) {
      return
    }
    try {
      resolveSegmentIdentity(this.host, this.identities, agent.session.id)
      await reconcileUnfinishedSegments(this.host, this.store, this.epoch, this.commits, agent.session.id)
      if (!resolveSegmentSettings(this.host, this.store, agent.session.id).enabled) {
        return
      }
      const ready = this.store.unfinished(agent.session.id).find((row) => row.phase === 'ready')
      if (ready && !this.commits.has(agent.session.id)) {
        const committing = commitReadySegment(
          {
            host: this.host,
            store: this.store,
            committer: this.committer,
            running: this.running,
            problem: this.problem,
            shutdownSignal: this.shutdown.signal,
            isValid: (record, targetAgent) => this.valid(record, targetAgent)
          },
          agent,
          ready,
          signal
        )
        this.commits.set(agent.session.id, committing)
        try {
          await committing
        } finally {
          this.commits.delete(agent.session.id)
        }
      }
      this.schedule(agent)
    } catch (error) {
      this.problem.set(agent.session.id, error instanceof Error ? error.message : '后台整理暂不可用')
    }
  }

  schedule(agent: SegmentAgentLike): void {
    const id = agent.session.id
    if (
      this.stopped ||
      !this.committer ||
      this.admissions.has(id) ||
      this.running.size + this.admissions.size >= 2 ||
      this.store.unfinished(id).length ||
      !resolveSegmentSettings(this.host, this.store, id).enabled ||
      isInternalSession(id)
    ) {
      return
    }
    const owner: RunningSegment = { agent, controller: new AbortController() }
    this.admissions.set(id, owner)
    owner.settled = prepareSegmentJob(
      {
        host: this.host,
        identities: this.identities,
        knowledge: this.knowledge,
        history: this.history,
        store: this.store,
        epoch: this.epoch,
        retry: this.retry,
        problem: this.problem,
        running: this.running,
        shutdownSignal: this.shutdown.signal,
        isValid: (record, targetAgent) => this.valid(record, targetAgent)
      },
      agent,
      owner
    )
      .catch((error) => {
        if (!this.stopped) {
          this.problem.set(id, error instanceof Error ? error.message : '后台整理未启动')
        }
      })
      .finally(() => {
        if (this.admissions.get(id) === owner) {
          this.admissions.delete(id)
        }
      })
  }

  cancel(sessionId: string, reason = '用户停止后台整理'): void {
    this.admissions.get(sessionId)?.controller.abort(new Error(reason))
    for (const record of this.store.unfinished(sessionId)) {
      if (record.phase === 'committing') {
        continue // Native transaction owns its short commit boundary.
      }
      const run = this.running.get(record.id)
      let stopping = !!run
      try {
        if (run?.jobId && run.jobs) {
          stopping = run.jobs.kill(run.jobId, run.agent.id, reason) === 'requested'
        }
      } catch {
        /* Owner teardown may already have retired the registry row; still stop our exact producer. */
      }
      run?.controller.abort(new Error(reason))
      this.store.change(record.id, ['preparing', 'stopping', 'ready'], (row) => {
        row.phase = stopping ? 'stopping' : 'cancelled'
        row.error = reason
      })
    }
  }

  changed(): void {
    for (const [id, run] of this.admissions) {
      try {
        resolveSegmentIdentity(this.host, this.identities, id)
      } catch {
        run.controller.abort(new Error('人格状态已变化'))
      }
    }
    for (const [id, run] of this.running) {
      const record = this.store.get(id)
      if (record && !this.valid(record, run.agent)) {
        this.cancel(record.sessionId, '人格、模型或受众已变化')
      }
    }
  }

  surfaceChanged(session: Pick<SegmentSessionLike, 'id' | 'surface'>): void {
    if (this.stopped) {
      return
    }
    for (const record of this.store.unfinished(session.id)) {
      if (
        ['preparing', 'ready'].includes(record.phase) &&
        !segmentStillVisible(session, { ...record.source, messages: [] })
      ) {
        this.cancel(session.id, '原生上下文已替换此范围，旧后台候选不再提交')
        break
      }
    }
  }

  snapshot(sessionId: string) {
    const records = this.store.list(sessionId)
    const totals: Record<string, number> = {}
    for (const record of records) {
      for (const [key, value] of Object.entries(record.usage ?? {})) {
        if (Number.isFinite(value)) {
          totals[key] = (totals[key] ?? 0) + value
        }
      }
    }
    return {
      ready: !!this.committer,
      preparingAdmission: this.admissions.has(sessionId),
      settings: resolveSegmentSettings(this.host, this.store, sessionId),
      problem: this.problem.get(sessionId),
      records: records.map((row) => ({ ...row, nativeJobPending: this.running.has(row.id) })),
      cost: {
        usage: totals,
        measuredJobs: records.filter((row) => row.usage).length,
        unknownJobs: records.filter((row) => row.jobId && !row.usage).length,
        note: '仅统计当前页后台调用；不与原生主请求重复相加，未知用量不是零。'
      }
    }
  }

  modelSnapshot(sessionId: string) {
    return this.store
      .list(sessionId, 20)
      .filter((row) => row.phase === 'committed')
      .map((row) => ({
        id: row.id,
        phase: row.phase,
        sourceSessionId: sessionId,
        sourceEvents: row.source.readableSeqs ?? row.source.seqs,
        summary: row.prepared?.summary
      }))
  }

  configure(sessionId: string, revision: number, enabled: boolean) {
    const before = resolveSegmentSettings(this.host, this.store, sessionId)
    const value = this.store.configure(sessionId, revision, enabled)
    if (!enabled) {
      this.cancel(sessionId, '本会话已关闭后台整理')
    } else if (!before.enabled) {
      this.retry.add(sessionId)
    }
    return value
  }

  requestRetry(sessionId: string) {
    if (this.store.unfinished(sessionId).length) {
      throw new MemoryError('请先结束当前后台整理或等待提交', 409)
    }
    this.retry.add(sessionId)
    const agent = service<AgentsLookupService>(this.host, 'agents')?.get?.(sessionId)
    if (agent) {
      this.schedule(agent)
    }
  }

  async decideMemory(
    sessionId: string,
    id: string,
    index: number,
    action: 'accept' | 'dismiss',
    project?: string
  ): Promise<MemoryDecision> {
    if (this.stopped) {
      throw new MemoryError('后台整理服务已停止，请重新打开客户端后核对记忆', 503)
    }
    if (!['accept', 'dismiss'].includes(action)) {
      throw new MemoryError('记忆建议操作无效')
    }
    const identity = resolveSegmentIdentity(this.host, this.identities, sessionId)
    const request = hashValue([sessionId, index, action, project, identity.fingerprint])
    const pending = this.memoryDecisions.get(id)
    if (pending) {
      if (pending.request !== request) {
        throw new MemoryError('本片段的记忆建议正在处理，请等待结果后再操作', 409)
      }
      return pending.settled
    }
    // Register before entering asynchronous evidence/knowledge work. One record shares a revision.
    const settled = Promise.resolve()
      .then(() =>
        applySegmentMemoryDecision(
          {
            host: this.host,
            identities: this.identities,
            knowledge: this.knowledge,
            history: this.history,
            store: this.store,
            isRunning: (recordId) => this.running.has(recordId)
          },
          sessionId,
          id,
          index,
          action,
          project
        )
      )
      .finally(() => this.memoryDecisions.delete(id))
    this.memoryDecisions.set(id, { request, settled })
    return settled
  }

  dispose(): Promise<void> {
    return (this.disposing ??= this.disposeWork())
  }

  private async disposeWork(): Promise<void> {
    this.stopped = true
    this.shutdown.abort(new Error('后台整理服务已停止'))
    await Promise.allSettled(
      [...this.admissions.values(), ...this.running.values()].map((run) => run.settled)
    )
    await Promise.allSettled([...this.commits.values()])
    await Promise.allSettled([...this.memoryDecisions.values()].map((run) => run.settled))
    await this.starting?.catch(() => {})
    await this.committer?.dispose()
    this.store.close()
  }
}
