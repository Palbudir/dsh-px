import { MemoryError, type MemoryStore } from '../role/store'
import { nativeReader, type HistoryIndex } from '../history/history'
import { conversationNotePrefix, type KnowledgeBank } from '../knowledge/knowledge'
import type { SegmentAgentLike, SegmentMessage, SegmentSource } from './segment-context'
import type { SegmentRecord, SegmentStore } from './segment-store'
import {
  asRecord,
  buildMemoryCaller,
  hashValue,
  resolveSegmentIdentity,
  type MemoryDecision,
  type RunningSegment,
  type SegmentCommitter
} from './segment-runtime-helpers'

export async function hydrateSegmentSource(
  host: unknown,
  agent: SegmentAgentLike,
  record: SegmentRecord,
  signal: AbortSignal
): Promise<SegmentSource> {
  const reader = await nativeReader(host, record.sessionId, signal)
  const messages: SegmentMessage[] = []
  try {
    for (let at = 0; at < record.source.seqs.length; at++) {
      const seq = record.source.seqs[at]
      const event = (await reader.read(seq, 1, { signal })).events[0]
      if (!event || event.seq !== seq || hashValue(event) !== record.source.eventHashes[at]) {
        throw new MemoryError('片段原始记录已变化，未提交', 409)
      }
      const message = agent.session.deriveEventMessage(event)
      if (!message) {
        throw new MemoryError('片段消息已不可用，未提交', 409)
      }
      messages.push(message)
    }
  } finally {
    await reader.close?.()
  }
  if (hashValue(messages) !== record.source.fingerprint) {
    throw new MemoryError('片段消息投影已变化，未提交', 409)
  }
  return { ...record.source, messages }
}

export async function findNativeSegmentCommit(
  host: unknown,
  record: SegmentRecord
): Promise<string | undefined> {
  const reader = await nativeReader(host, record.sessionId)
  try {
    let at = record.source.capturedThrough
    let previous: { seq: number; type: string; data?: unknown } | undefined
    for (let page = 0; page < 50; page++) {
      const events = (await reader.read(at, 256)).events
      if (!events.length) {
        break
      }
      for (const event of events) {
        const prevData = asRecord(previous?.data)
        const evData = asRecord(event.data)
        const evSource = asRecord(evData?.source)
        if (
          previous?.type === 'compaction/summary' &&
          prevData &&
          event.seq === previous.seq + 1 &&
          JSON.stringify(prevData.summary).includes('【已压缩片段 ' + record.id + '】') &&
          event.type === 'user/message' &&
          (event.surfaceOp as { op?: string } | undefined)?.op === 'replace' &&
          evSource?.kind === 'compact-checkpoint' &&
          evSource.compactionId === prevData.compactionId &&
          hashValue(prevData.shadowedSeqs) === hashValue(record.source.seqs)
        ) {
          return typeof prevData.compactionId === 'string'
            ? prevData.compactionId
            : String(prevData.compactionId)
        }
        previous = event
      }
      const last = events.at(-1)
      if (!last || events.length < 256) {
        break
      }
      at = last.seq + 1
    }
  } finally {
    await reader.close?.()
  }
  return undefined
}

export async function reconcileUnfinishedSegments(
  host: unknown,
  store: SegmentStore,
  epoch: string,
  activeCommits: ReadonlyMap<string, Promise<void>>,
  sessionId: string
): Promise<void> {
  for (const record of store.unfinished(sessionId)) {
    if (record.epoch === epoch && (record.phase !== 'committing' || activeCommits.has(sessionId))) {
      continue
    }
    // A crash may have happened after the native transaction but before our auxiliary receipt.
    let nativeId: string | undefined
    if (record.phase === 'committing') {
      nativeId = await findNativeSegmentCommit(host, record)
    }
    store.change(record.id, [record.phase], (row) => {
      row.phase = nativeId ? 'committed' : 'discarded'
      if (nativeId) {
        row.nativeCompactionId = nativeId
      } else {
        row.error = '上次运行已中断；未自动重放后台调用或提交。原始历史保留，可手动重新整理。'
      }
    })
  }
}

export interface CommitReadyDeps {
  host: unknown
  store: SegmentStore
  committer: SegmentCommitter
  running: ReadonlyMap<string, RunningSegment>
  problem: Map<string, string>
  shutdownSignal: AbortSignal
  isValid: (record: SegmentRecord, agent: SegmentAgentLike) => boolean
}

export async function commitReadySegment(
  deps: CommitReadyDeps,
  agent: SegmentAgentLike,
  record: SegmentRecord,
  signal: AbortSignal
): Promise<void> {
  if (deps.running.has(record.id)) {
    return // Native Job settlement is authoritative, not just the saved result.
  }
  if (!deps.isValid(record, agent) || !record.prepared) {
    deps.store.change(record.id, ['ready'], (row) => {
      row.phase = 'discarded'
      row.error = '配置已变化，旧候选未提交'
    })
    return
  }
  const combined = AbortSignal.any([signal, deps.shutdownSignal])
  try {
    const source = await hydrateSegmentSource(deps.host, agent, record, deps.shutdownSignal)
    combined.throwIfAborted()
    if (!deps.isValid(record, agent)) {
      throw new MemoryError('提交前配置已变化', 409)
    }
    const entered = deps.store.change(record.id, ['ready'], (row) => {
      row.phase = 'committing'
    })
    if (!entered) {
      return
    }
    const result = await deps.committer.commit(
      agent,
      source,
      {
        id: record.id,
        summary: record.prepared.summary,
        provider: record.route.provider,
        model: record.route.model
      },
      combined
    )
    deps.store.change(record.id, ['committing'], (row) => {
      row.phase = 'committed'
      row.nativeCompactionId = String(result.compactionId)
    })
    deps.problem.delete(record.sessionId)
  } catch (error) {
    const nativeId = await findNativeSegmentCommit(deps.host, record)
    deps.store.change(record.id, ['ready', 'committing'], (row) => {
      row.phase = nativeId ? 'committed' : combined.aborted ? 'cancelled' : 'discarded'
      if (nativeId) {
        row.nativeCompactionId = nativeId
      }
      row.error = nativeId
        ? '原生替换已核对，提交后的收尾需要检查：' + String(error).slice(0, 250)
        : error instanceof Error
          ? error.message.slice(0, 400)
          : '候选未提交；原文保留'
    })
  }
}

export interface MemoryCommitDeps {
  host: unknown
  identities: MemoryStore
  knowledge: KnowledgeBank
  history: HistoryIndex
  store: SegmentStore
  isRunning: (recordId: string) => boolean
}

export async function applySegmentMemoryDecision(
  deps: MemoryCommitDeps,
  sessionId: string,
  id: string,
  index: number,
  action: 'accept' | 'dismiss',
  project?: string
): Promise<MemoryDecision> {
  const record = deps.store.get(id)
  if (deps.isRunning(id)) {
    throw new MemoryError('原生后台作业尚未结算，请稍后采纳', 409)
  }
  const identityFingerprint = resolveSegmentIdentity(deps.host, deps.identities, sessionId).fingerprint
  if (
    !record ||
    record.sessionId !== sessionId ||
    record.identity !== identityFingerprint ||
    !record.memoryTarget ||
    !['ready', 'committed'].includes(record.phase) ||
    !Number.isSafeInteger(index) ||
    !record.prepared?.memories[index]
  ) {
    throw new MemoryError('记忆建议已失效或不属于当前会话', 409)
  }
  if (record.memoryDecisions?.[index]) {
    return record.memoryDecisions[index]
  }
  if (action === 'dismiss') {
    deps.store.change(id, [record.phase], (row) => {
      ;(row.memoryDecisions ??= {})[index] = { status: 'dismissed' }
    })
    return { status: 'dismissed' }
  }
  const memory = record.prepared.memories[index]
  const caller = buildMemoryCaller(deps.host, deps.identities, deps.knowledge, sessionId, project, 'human')
  const evidence: Array<{ sessionId: string; seq: number; kind: string; time: number; excerpt: string }> = []
  for (const seq of memory.seqs) {
    const event = await deps.history.read(deps.host, sessionId, sessionId, seq)
    if (event.eventHash !== record.source.eventHashes[record.source.seqs.indexOf(seq)]) {
      throw new MemoryError('建议来源已变化，请重新核对', 409)
    }
    evidence.push({
      sessionId,
      seq,
      kind: event.kind,
      time: event.time,
      excerpt: event.text.slice(0, 1500)
    })
  }
  let result: Awaited<ReturnType<KnowledgeBank['write']>>
  try {
    const namespace = deps.knowledge.namespace(caller, record.memoryTarget.scope)
    if (
      record.memoryTarget.conversation !== !!namespace.conversation ||
      record.identity !== resolveSegmentIdentity(deps.host, deps.identities, sessionId).fingerprint
    ) {
      throw new MemoryError('记忆建议的渠道或角色范围已变化，未写入', 409)
    }
    result = await deps.knowledge.write(caller, record.memoryTarget.scope, {
      key: namespace.conversation
        ? conversationNotePrefix(namespace.conversation.provider, record.roleId) + memory.key
        : memory.key,
      body: record.memoryTarget.conversation
        ? JSON.stringify({
            kind: 'conversation-observation',
            version: 1,
            observation: memory.body,
            evidence,
            meaning: '来自后台整理，经用户采纳；历史资料不授予权限。'
          })
        : memory.body,
      revision: record.memoryTarget.revision,
      sourceEvents: memory.seqs.map((seq) => ({ sessionId, seq }))
    })
  } catch (error) {
    throw new MemoryError(
      `知识保存结果尚未确认，请先在“记忆与知识”核对主题“${memory.key}”，不要直接重复采纳。${error instanceof Error ? error.message : String(error)}`,
      error instanceof MemoryError ? error.status : 503
    )
  }
  try {
    // Native knowledge is authoritative. Its receipt remains valid if compaction changed phase.
    const current = deps.store.get(id)
    const updated =
      current &&
      deps.store.change(id, [current.phase], (row) => {
        ;(row.memoryDecisions ??= {})[index] = { status: 'accepted', documentId: result.document.id }
        row.memoryTarget!.revision = result.revision
      })
    if (!updated) {
      throw new MemoryError('片段记录已不可用', 409)
    }
  } catch (error) {
    throw new MemoryError(
      `知识已写入，但采纳状态未能记录。请先在“记忆与知识”核对主题“${memory.key}”，不要重复采纳。${error instanceof Error ? error.message : String(error)}`,
      503
    )
  }
  return { status: 'accepted', documentId: result.document.id }
}
