import { createHash, randomUUID } from 'node:crypto'
import { MemoryError, isInternalSession, publicSession, projectKey, type MemoryStore } from '../persona/store'
import { service, type HistoryIndex } from '../history/history'
import {
  captureSegment,
  segmentBudget,
  segmentStillVisible,
  type SegmentAgentLike,
  type SegmentSource,
  type createSegmentCommitter
} from './segment-context'
import { summarizeSegment, SegmentSummaryError } from './segment-summarizer'
import type { SegmentRecord, SegmentStore } from './segment-store'
import { scopedService } from '../skills/native-resources'
import type { KnowledgeBank, KnowledgeCaller } from '../knowledge/knowledge'

export const hashValue = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const isJobFinished = (status: string): boolean => ['completed', 'failed', 'killed'].includes(status)

export type SegmentCommitter = Awaited<ReturnType<typeof createSegmentCommitter>>

export type MemoryDecision = NonNullable<SegmentRecord['memoryDecisions']>[string]

export interface ScopedHostLookup {
  get: (name: string) => unknown
}

export interface SegmentJobsService {
  start: (spec: {
    kind: string
    label: string
    owner: string | undefined
    outputLimitBytes: number
    run: () => {
      done: Promise<{ status: string; result?: string; detail?: string }>
      cancel: (reason?: string) => void
    }
  }) => string
  wait: (jobId: string, timeoutMs: number, owner: string | undefined) => Promise<{ status: string }>
  read: (jobId: string, owner: string | undefined) => unknown
  kill: (jobId: string, owner: string | undefined, reason?: string) => string
  attachController: unknown
}

export interface RunningSegment {
  agent: SegmentAgentLike
  controller: AbortController
  settled?: Promise<void>
  work?: Promise<unknown>
  jobs?: SegmentJobsService
  jobId?: string
}

interface CompactionConfigService {
  config?: { auto?: unknown }
}

interface SessionProjectionsService {
  stateOf?: (
    session: SegmentAgentLike['session'],
    key: string
  ) => { pending?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } } | undefined
}

interface PersonaResourcesService {
  allowsChannel?: (personaId: string, provider: string, accountId: string) => boolean
}

interface ContextPolicyService {
  describe?: (
    agent: SegmentAgentLike,
    route: SegmentRecord['route'],
    signal: AbortSignal
  ) => Promise<{ capacity?: number } | undefined>
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

export function resolveSegmentSettings(host: unknown, store: SegmentStore, sessionId: string) {
  const saved = store.settings(sessionId)
  const compaction = scopedService(host, { sessionId }, 'compaction') as CompactionConfigService | undefined
  const nativeAuto = compaction?.config?.auto
  const inheritedNativeAutoOff = saved.revision === 0 && nativeAuto === false
  const inheritedNativeAutoUnknown = saved.revision === 0 && typeof nativeAuto !== 'boolean'
  return {
    ...saved,
    enabled: saved.enabled && !inheritedNativeAutoOff && !inheritedNativeAutoUnknown,
    inheritedNativeAutoOff,
    inheritedNativeAutoUnknown
  }
}

export function resolveSegmentRoute(host: unknown, agent: SegmentAgentLike): SegmentRecord['route'] {
  const projections = service<SessionProjectionsService>(host, 'sessionProjections')
  const pending = projections?.stateOf?.(agent.session, 'modelSelection')?.pending
  const header = agent.session.requestHeader?.()
  const value = pending ?? header?.config ?? agent.options
  if (!value?.provider || !value?.model) {
    throw new MemoryError('会话尚未选定模型', 409)
  }
  return {
    provider: String(value.provider),
    model: String(value.model),
    ...(value.reasoningEffort && (pending || header?.adapterDefaults?.reasoningEffort !== true)
      ? { reasoningEffort: String(value.reasoningEffort) }
      : {})
  }
}

export function resolveSegmentIdentity(host: unknown, identities: MemoryStore, sessionId: string) {
  const state = identities.read()
  const binding = state.bindings[sessionId]
  const persona = state.personas.find((p) => p.id === binding?.personaId)
  if (
    !binding ||
    binding.pending ||
    binding.purpose ||
    !persona ||
    persona.archived ||
    isInternalSession(sessionId)
  ) {
    throw new MemoryError('此会话当前不能整理上下文', 409)
  }
  const resources = service<PersonaResourcesService>(host, 'pxPersonaResources')
  if (
    binding.channel &&
    resources?.allowsChannel?.(persona.id, binding.channel.provider, binding.channel.accountId) === false
  ) {
    throw new MemoryError('本人格的渠道授权已撤销', 403)
  }
  return {
    binding,
    persona,
    fingerprint: hashValue([
      binding.personaId,
      binding.personaRevision,
      binding.channel ?? null,
      persona.memoryEnabled,
      persona.resources ?? null
    ])
  }
}

export function createScopedHost(host: unknown, agent: SegmentAgentLike): ScopedHostLookup {
  return {
    get: (name: string) => service(agent.ctx, name) ?? service(host, name)
  }
}

export function buildMemoryCaller(
  host: unknown,
  identities: MemoryStore,
  knowledge: KnowledgeBank,
  sessionId: string,
  project?: string,
  actor: 'human' | 'model' = 'model'
): KnowledgeCaller {
  const binding = resolveSegmentIdentity(host, identities, sessionId).binding
  return publicSession(binding)
    ? knowledge.conversationCaller({ sessionId, project: binding.channel!.workspace, actor })
    : { sessionId, project, actor }
}

export interface PrepareSegmentDeps {
  host: unknown
  identities: MemoryStore
  knowledge: KnowledgeBank
  history: HistoryIndex
  store: SegmentStore
  epoch: string
  retry: Set<string>
  problem: Map<string, string>
  running: Map<string, RunningSegment>
  shutdownSignal: AbortSignal
  isValid: (record: SegmentRecord, agent: SegmentAgentLike) => boolean
}

async function collectSegmentProvenance(
  host: unknown,
  history: HistoryIndex,
  sessionId: string,
  source: SegmentSource,
  memoryEnabled: boolean,
  signal: AbortSignal
): Promise<number[]> {
  const allowedSeqs: number[] = []
  source.readableSeqs = []
  source.coordinationSeqs = []
  for (const seq of source.seqs) {
    try {
      const event = await history.read(host, sessionId, sessionId, seq, 0, signal)
      source.readableSeqs.push(seq)
      if (event.kind === 'coordination') {
        source.coordinationSeqs.push(seq)
      }
      if (memoryEnabled && ['user', 'tool-result', 'native-state', 'ledger'].includes(event.kind)) {
        allowedSeqs.push(seq)
      }
    } catch (error) {
      const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined
      if (status !== 403) {
        throw error
      }
    }
  }
  return allowedSeqs
}

export async function prepareSegmentJob(
  deps: PrepareSegmentDeps,
  agent: SegmentAgentLike,
  owner: RunningSegment
): Promise<void> {
  const signal = AbortSignal.any([owner.controller.signal, deps.shutdownSignal, AbortSignal.timeout(15000)])
  const id = agent.session.id
  const identity = resolveSegmentIdentity(deps.host, deps.identities, id)
  const route = resolveSegmentRoute(deps.host, agent)
  const scoped = createScopedHost(deps.host, agent)
  const contextPolicy = service<ContextPolicyService>(deps.host, 'pxContextPolicy')
  const description = await contextPolicy?.describe?.(agent, route, signal)
  const capacity =
    typeof description?.capacity === 'number' &&
    Number.isSafeInteger(description.capacity) &&
    description.capacity > 0
      ? description.capacity
      : 32768
  const source = await captureSegment(
    { get: (name: string) => service(deps.host, name) },
    agent,
    segmentBudget(capacity),
    signal
  )
  if (!source) {
    return
  }
  const retryRequested = deps.retry.delete(id)
  if (deps.store.seen(id, source.fingerprint, identity.fingerprint, route) && !retryRequested) {
    return
  }
  let memoryTarget: SegmentRecord['memoryTarget']
  if (identity.persona.memoryEnabled) {
    const cwd = agent.session.header?.cwd
    const caller = buildMemoryCaller(deps.host, deps.identities, deps.knowledge, id, cwd)
    const scope = publicSession(identity.binding)
      ? 'project'
      : projectKey(cwd)
        ? 'persona-project'
        : 'persona'
    memoryTarget = {
      scope,
      conversation: publicSession(identity.binding),
      revision: (await deps.knowledge.catalog(caller, scope)).revision
    }
  }
  const allowedSeqs = await collectSegmentProvenance(
    deps.host,
    deps.history,
    id,
    source,
    identity.persona.memoryEnabled,
    signal
  )
  signal.throwIfAborted()
  if (
    resolveSegmentIdentity(deps.host, deps.identities, id).fingerprint !== identity.fingerprint ||
    hashValue(resolveSegmentRoute(deps.host, agent)) !== hashValue(route) ||
    !segmentStillVisible(agent.session, source)
  ) {
    return
  }
  const jobs = scoped.get('jobs') as SegmentJobsService | undefined
  if (!jobs?.start || !jobs.wait || !jobs.read || !jobs.attachController) {
    throw new MemoryError('原生后台 Job 服务未就绪', 503)
  }
  const now = new Date().toISOString()
  const { messages: _messages, ...sourceMetadata } = source
  const record: SegmentRecord = {
    id: randomUUID(),
    sessionId: id,
    personaId: identity.persona.id,
    identity: identity.fingerprint,
    epoch: deps.epoch,
    phase: 'preparing',
    source: sourceMetadata,
    route,
    capacity,
    createdAt: now,
    updatedAt: now,
    ...(memoryTarget ? { memoryTarget } : {})
  }
  deps.store.create(record)
  deps.problem.delete(id)
  const running: RunningSegment = { agent, controller: new AbortController(), jobs }
  deps.running.set(record.id, running)
  const timer = setTimeout(() => running.controller.abort(new Error('后台整理超时，未自动重试')), 180000)
  const abort = AbortSignal.any([running.controller.signal, deps.shutdownSignal])
  try {
    running.jobId = jobs.start({
      kind: 'px-context-segments',
      label: '后台整理上下文（主任务无需等待）',
      owner: agent.id,
      outputLimitBytes: 2000,
      run: () => ({
        done: (running.work = (async () => {
          try {
            if (!deps.isValid(record, agent)) {
              throw new MemoryError('会话配置或受众已变化，取消后台整理', 409)
            }
            const prepared = await summarizeSegment(scoped, record, source, allowedSeqs, abort)
            abort.throwIfAborted()
            if (!deps.isValid(record, agent) || !segmentStillVisible(agent.session, source)) {
              throw new MemoryError('后台整理期间上下文或配置已变化，未提交结果', 409)
            }
            const saved = deps.store.change(record.id, ['preparing'], (row) => {
              row.phase = 'ready'
              row.prepared = prepared
              if (prepared.usage) {
                row.usage = prepared.usage
              }
            })
            if (!saved) {
              throw new MemoryError('后台片段已取消', 409)
            }
            return {
              status: 'completed',
              result: '摘要已准备，等待会话下一安全步骤提交；记忆建议尚未采纳。'
            }
          } catch (error) {
            deps.store.change(record.id, ['preparing', 'stopping'], (row) => {
              row.phase = abort.aborted ? 'cancelled' : 'failed'
              row.error = error instanceof Error ? error.message.slice(0, 400) : '后台整理失败'
              if (error instanceof SegmentSummaryError && error.usage) {
                row.usage = error.usage
              }
            })
            return {
              status: abort.aborted ? 'killed' : 'failed',
              detail: abort.aborted ? '后台整理已停止，原文保留' : '后台整理未完成，原生压力压缩仍可继续'
            }
          }
        })()),
        cancel: (reason?: string) => {
          running.controller.abort(new Error(reason ?? '后台整理已停止'))
          deps.store.change(record.id, ['preparing'], (row) => {
            row.phase = 'stopping'
            row.error = reason ?? '正在停止原生后台作业'
          })
        }
      })
    })
    deps.store.change(record.id, ['preparing', 'ready'], (row) => {
      row.jobId = running.jobId
    })
    running.settled = (async () => {
      try {
        let result: { status: string }
        do {
          result = await jobs.wait(running.jobId!, 190000, agent.id)
        } while (!isJobFinished(result.status))
        jobs.read(running.jobId!, agent.id)
        if (result.status !== 'completed') {
          deps.store.change(record.id, ['preparing', 'stopping', 'ready'], (row) => {
            row.phase = result.status === 'killed' ? 'cancelled' : 'failed'
            row.error ??= '原生后台作业未成功结束'
          })
        }
      } catch (error) {
        running.controller.abort(error)
        deps.store.change(record.id, ['preparing', 'stopping', 'ready'], (row) => {
          row.phase = 'failed'
          row.error = '无法核对原生 Job 终态，未提交候选'
        })
      } finally {
        await running.work?.catch(() => {})
        clearTimeout(timer)
        deps.running.delete(record.id)
      }
    })()
    void running.settled.catch((error) => deps.problem.set(id, String(error).slice(0, 400)))
  } catch (error) {
    clearTimeout(timer)
    running.controller.abort(error)
    deps.running.delete(record.id)
    deps.store.change(record.id, ['preparing'], (row) => {
      row.phase = 'failed'
      row.error = '原生 Job 未启动，原文保留'
    })
    throw error
  }
}
