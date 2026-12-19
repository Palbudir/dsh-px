import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ChannelInbox } from './core/channel-inbox'
import type { ChannelDispatch } from './core/channel-dispatch'
import { ChannelInteractions } from './core/channel-interactions'
import { recoverStoredAdmission } from './core/channel-recovery'
import { reconcileChannelAdmission } from './core/channel-admission'
import { channelTaskOutput } from './channel-task-output'
import { providerDisplayName } from './core/official-im'
import { ChannelError, type ChannelAccount, type ChannelProvider } from './channel-settings'
import {
  taskServiceOf,
  type DeliverTaskReplyFn,
  type TaskAgentsService,
  type TaskHostContext,
  type TaskMemoryService,
  type TaskReceipt,
  type TaskSessionsService
} from './feishu-task-lifecycle'

export interface TaskDeliveryState {
  closed: boolean
  activated: boolean
  receptionPaused: boolean
  recovery?: Promise<void>
  outputFlush?: Promise<void>
  flushAgain: boolean
}
export interface TaskDeliveryDeps {
  host: TaskHostContext
  account: ChannelAccount
  epoch: string
  inbox: ChannelInbox
  dispatch: ChannelDispatch
  interactions: ChannelInteractions
  state: TaskDeliveryState
  stop: AbortController
  errors: Map<string, string>
  sends: Map<string, Promise<void>>
  outputScans: Map<string, Promise<void>>
  outputControllers: Map<string, AbortController>
  stoppingRoots: Set<string>
  leaseActive: () => boolean
  memory: () => TaskMemoryService
  rootSource: (id: string) => { id: string; receipt: TaskReceipt } | undefined
  owns: (agent: unknown, ignorePause?: boolean) => boolean
  origin: (agent: Agent | undefined, allowChild?: boolean) => { id: string; receipt: TaskReceipt }
  signalFor: (taskId: string) => AbortSignal
  deliver: DeliverTaskReplyFn
  recoverOutputs: (sessionId: string, throughSeq?: number) => Promise<void>
  flushOutputs: () => Promise<void>
}
interface SessionPersistenceReader {
  header: { id: string }
  access: string
  inheritedEventCount?: number
  read(cursor: number, limit: number, options: { signal: AbortSignal }): Promise<{ events: SessionEvent[] }>
  close(): Promise<void>
}

export function createTaskInteractions(deps: {
  host: TaskHostContext
  provider: ChannelProvider
  inbox: ChannelInbox
  stop: AbortController
  errors: Map<string, string>
  origin: (agent: Agent | undefined, allowChild?: boolean) => { id: string; receipt: TaskReceipt }
  flushOutputs: () => Promise<void>
}): ChannelInteractions {
  return new ChannelInteractions(
    async (_chat, text, source) => {
      if (!source) {
        throw new ChannelError('请求交付缺少原生会话', 409)
      }
      const svc = taskServiceOf(deps.host)
      const agents = svc<TaskAgentsService>('agents')
      const origin = deps.origin(agents.get(source.sessionId), true)
      const signal = source.signal ? AbortSignal.any([source.signal, deps.stop.signal]) : deps.stop.signal
      const key = 'interaction:' + source.sessionId + ':' + source.interactionId
      if (origin.receipt.phase !== 'admitted') {
        const agent = agents.get(origin.receipt.claim!.sessionId)
        if (agent) {
          await reconcileChannelAdmission(
            deps.inbox,
            origin.id,
            { agent, sessions: svc<TaskSessionsService>('sessions') },
            signal
          )
        }
      }
      deps.inbox.queueReply(key, origin.id, origin.receipt.claim!.sessionId, text)
      const cancel = () => {
        deps.inbox.cancelQueuedReply(origin.receipt.claim!.sessionId, origin.id, key)
      }
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) {
        cancel()
      }
      void deps.flushOutputs().catch((error) => deps.errors.set(source.sessionId, String(error)))
      return { queued: true }
    },
    10 * 60_000,
    {
      label: providerDisplayName(deps.provider),
      maxCharacters: 4000,
      remoteAnswers: true,
      plainAnswers: false,
      error: (message, status) => new ChannelError(message, status)
    }
  )
}

export function activateTaskRecovery(deps: TaskDeliveryDeps): Promise<void> {
  if (deps.state.recovery) {
    return deps.state.recovery
  }
  if (deps.state.activated) {
    deps.dispatch.schedule()
    return deps.flushOutputs()
  }
  if (!deps.leaseActive() || deps.stop.signal.aborted) {
    throw new ChannelError('渠道接收租约未就绪', 409)
  }
  deps.inbox.recoverInterrupted(deps.epoch)
  deps.inbox.retireQueuedInteractions()
  const work = (async () => {
    let after = 0
    for (;;) {
      deps.stop.signal.throwIfAborted()
      const batch = deps.inbox.uncertainInputs(20, after)
      if (!batch.length) {
        break
      }
      for (const first of batch) {
        let row = first
        try {
          for (;;) {
            const outcome = await recoverStoredAdmission(deps.host, deps.inbox, row, deps.stop.signal)
            if (outcome !== 'partial') {
              if (outcome === 'missing') {
                deps.errors.set(row.id, '没有找到原生收件依据，未重新执行任务')
              } else {
                deps.errors.delete(row.id)
              }
              break
            }
            const next = deps.inbox.uncertainInputs(1, row.seq - 1)[0]
            if (next?.id !== row.id) {
              break
            }
            row = next
            await new Promise((done) => setTimeout(done, 0))
          }
        } catch (error) {
          deps.stop.signal.throwIfAborted()
          deps.errors.set(row.id, String(error))
        }
        after = first.seq
      }
    }
    deps.stop.signal.throwIfAborted()
    for (const row of deps.memory().channelBindings(deps.account.accountId, deps.account.provider)) {
      if (row.channel.task?.rootSessionId === row.sessionId) {
        await deps
          .recoverOutputs(row.sessionId)
          .catch((error) => deps.errors.set('output-scan:' + row.sessionId, String(error)))
      }
    }
    deps.state.activated = true
    deps.dispatch.schedule()
    await deps.flushOutputs()
  })().finally(() => {
    if (deps.state.recovery === work) {
      deps.state.recovery = undefined
    }
  })
  deps.state.recovery = work
  return work
}

export function recoverTaskOutputs(
  deps: TaskDeliveryDeps,
  sessionId: string,
  throughSeq?: number
): Promise<void> {
  const pending = deps.outputScans.get(sessionId)
  if (pending) {
    return pending.then(() =>
      throughSeq !== undefined && deps.inbox.outputScan(sessionId).nextSeq <= throughSeq
        ? deps.recoverOutputs(sessionId, throughSeq)
        : undefined
    )
  }
  if (deps.state.closed || deps.stop.signal.aborted) {
    return Promise.resolve()
  }
  const source = deps.rootSource(sessionId)
  const paused = deps.inbox.outputScan(sessionId).paused
  if (!source || (!paused && !deps.owns({ id: sessionId, session: { id: sessionId } }, true))) {
    return Promise.resolve()
  }
  const work = (async () => {
    const svc = taskServiceOf(deps.host)
    const sessions = svc<TaskSessionsService>('sessions')
    const live = sessions.get(sessionId)
    if (live && !(await sessions.flush(live))) {
      throw new ChannelError('原生输出未确认保存', 503)
    }
    if (source.receipt.phase !== 'admitted') {
      const agent = svc<TaskAgentsService>('agents').get(sessionId)
      if (!agent) {
        return
      }
      await reconcileChannelAdmission(deps.inbox, source.id, { agent, sessions }, deps.stop.signal)
    }
    const persistence = svc<{
      open(id: string, mode: string, options: { signal: AbortSignal }): Promise<SessionPersistenceReader>
    }>('sessionPersistence')
    const reader = await persistence.open(sessionId, 'read', { signal: deps.stop.signal })
    try {
      if (reader.header.id !== sessionId || reader.access !== 'read') {
        throw new ChannelError('原生输出读取归属不匹配', 409)
      }
      let cursor = Math.max(deps.inbox.outputScan(sessionId).nextSeq, reader.inheritedEventCount ?? 0)
      for (;;) {
        deps.stop.signal.throwIfAborted()
        const page = await reader.read(cursor, 256, { signal: deps.stop.signal })
        const scanPaused = deps.inbox.outputScan(sessionId).paused
        for (const event of page.events) {
          if (!scanPaused) {
            const outputs = channelTaskOutput(event as Parameters<typeof channelTaskOutput>[0])
            if (outputs.length && !deps.owns({ id: sessionId, session: { id: sessionId } }, true)) {
              return
            }
            for (const output of outputs) {
              deps.inbox.queueReply(output.key, source.id, sessionId, output.body)
            }
          }
          cursor = event.seq + 1
        }
        // A crash before this checkpoint re-reads the page; stable part keys deduplicate it.
        deps.inbox.advanceOutputScan(sessionId, cursor)
        if (page.events.length < 256) {
          deps.errors.delete('output-scan:' + sessionId)
          return
        }
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    } finally {
      await reader.close()
    }
  })().finally(() => {
    if (deps.outputScans.get(sessionId) === work) {
      deps.outputScans.delete(sessionId)
    }
  })
  deps.outputScans.set(sessionId, work)
  return work
}

export function flushTaskOutputs(deps: TaskDeliveryDeps): Promise<void> {
  if (deps.state.outputFlush) {
    deps.state.flushAgain = true
    return deps.state.outputFlush
  }
  if (deps.state.closed || deps.stop.signal.aborted || !deps.leaseActive()) {
    return Promise.resolve()
  }
  const work = (async () => {
    deps.state.flushAgain = false
    const blockedSessions = new Set<string>()
    let cursor = 0
    for (;;) {
      const rows = deps.inbox.queuedReplies(100, cursor)
      if (!rows.length) {
        return
      }
      const groups = new Map<string, typeof rows>()
      for (const row of rows) {
        cursor = row.seq
        const group = groups.get(row.sessionId) ?? []
        group.push(row)
        groups.set(row.sessionId, group)
      }
      await Promise.all(
        [...groups].map(async ([sessionId, group]) => {
          if (blockedSessions.has(sessionId)) {
            return
          }
          const previous = deps.sends.get(sessionId) ?? Promise.resolve()
          const pending = previous
            .catch(() => {})
            .then(async () => {
              for (const row of group) {
                if (!deps.leaseActive() || !deps.owns({ id: sessionId, session: { id: sessionId } })) {
                  blockedSessions.add(sessionId)
                  return
                }
                const receipt = deps.inbox.receipt(row.sourceId)
                if (!receipt || !row.draft) {
                  continue
                }
                try {
                  await deps.deliver(
                    deps.inbox,
                    { id: row.sourceId, receipt },
                    sessionId,
                    row.callId,
                    row.draft,
                    deps.signalFor(sessionId)
                  )
                  deps.errors.delete(sessionId)
                } catch (error) {
                  blockedSessions.add(sessionId)
                  deps.errors.set(sessionId, String(error))
                  return
                }
              }
            })
          deps.sends.set(sessionId, pending)
          try {
            await pending
          } finally {
            if (deps.sends.get(sessionId) === pending) {
              deps.sends.delete(sessionId)
            }
          }
        })
      )
      if (rows.length < 100) {
        return
      }
    }
  })().finally(() => {
    if (deps.state.outputFlush === work) {
      deps.state.outputFlush = undefined
    }
    if (deps.state.flushAgain && !deps.state.closed && !deps.stop.signal.aborted) {
      void deps.flushOutputs().catch((error) => deps.errors.set('delivery', String(error)))
    }
  })
  deps.state.outputFlush = work
  return work
}

export function buildTaskStatus(
  deps: TaskDeliveryDeps,
  filter?: { conversationId: string; requesterId: string }
) {
  const agents = taskServiceOf(deps.host)<TaskAgentsService>('agents')
  const records = deps
    .memory()
    .channelBindings(deps.account.accountId, deps.account.provider)
    .filter(
      (r) =>
        r.channel.task?.rootSessionId === r.sessionId &&
        (!filter ||
          (r.channel.conversationId === filter.conversationId &&
            r.channel.task.requesterId === filter.requesterId))
    )
  return {
    total: records.length,
    partial: records.length > 100,
    records: records
      .slice(-100)
      .reverse()
      .map((r) => ({
        taskId: r.sessionId,
        requesterId: r.channel.task!.requesterId,
        conversationId: r.channel.conversationId,
        roleId: r.roleId,
        state: agents.get(r.sessionId)?.status ?? 'stored',
        paused:
          deps.outputControllers.get(r.sessionId)?.signal.aborted === true ||
          deps.inbox.outputScan(r.sessionId).paused,
        stopping: deps.stoppingRoots.has(r.sessionId),
        authorized: deps.owns({ id: r.sessionId, session: { id: r.sessionId } })
      })),
    // Account-wide diagnostics are local UI data, never exported to a channel participant.
    ...(!filter
      ? {
          errors: [...deps.errors].map(([id, error]) => ({ id, error })),
          admissionBlocked:
            deps.dispatch.unavailable() ||
            deps.dispatch.blockedIds().some((id) => deps.inbox.receipt(id)?.phase === 'received'),
          receipts: deps.inbox.counts(),
          queuedReplies: deps.inbox.queuedReplies(20),
          replies: deps.inbox.pendingReplies(20),
          connected: deps.leaseActive(),
          receptionPaused: deps.state.receptionPaused,
          pendingInteractions: deps.interactions.list()
        }
      : {})
  }
}

export async function pauseFeishuTasks(deps: {
  state: TaskDeliveryState
  creation: Map<string, AbortController>
  inbox: ChannelInbox
  opening: Map<string, Promise<Agent>>
  actors: Map<string, Agent>
  memory: () => TaskMemoryService
  stopTask: (taskId: string) => Promise<void>
}): Promise<void> {
  deps.state.receptionPaused = true
  for (const controller of deps.creation.values()) {
    controller.abort(Error('渠道处理已停止'))
  }
  let cursor = 0
  for (;;) {
    const rows = deps.inbox.pending(100, cursor)
    if (!rows.length) {
      break
    }
    for (const row of rows) {
      cursor = row.seq
      deps.inbox.cancelPending(row.id)
    }
  }
  await Promise.allSettled([...deps.opening.values()])
  await Promise.all(
    [...deps.actors.values()]
      .filter((agent) => deps.memory().inspect(agent.id)?.binding?.channel?.task?.rootSessionId === agent.id)
      .map((agent) => deps.stopTask(agent.id))
  )
}
