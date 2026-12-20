import { isAgentOwnedBy, type HostAgentHandle, type HostAgentsService } from '../../../shared/host-contracts'

interface ContextLike {
  get?: (key: string) => unknown
  on?: (event: string, handler: (...args: never[]) => unknown, options?: { prepend?: boolean }) => () => void
  [key: string]: unknown
}

interface GoalHandle {
  id: string
  revision: number
  phase: string
}

interface JobRecord {
  id: string
  owner: string
  status: string
}

interface NativeTaskAgent {
  id: string
  ctx: ContextLike
  session: { id: string }
  inbox: { remove: (id: string) => boolean }
  cancel: (reason: { kind: string }) => void
  whenIdle: () => Promise<unknown>
}

const getService = (ctx: ContextLike, key: string): unknown => (ctx.get ? ctx.get(key) : ctx[key])

export function isTaskAgentOwnedBy(host: unknown, agents: unknown, child: unknown, parent: unknown): boolean {
  return isAgentOwnedBy(
    agents as HostAgentsService | undefined,
    child as HostAgentHandle | undefined,
    parent as HostAgentHandle | undefined,
    host
  )
}

function stopAgent(agent: NativeTaskAgent) {
  try {
    const goals = getService(agent.ctx, 'goals') as
      | {
          get: (target: NativeTaskAgent) => GoalHandle | undefined
          pause: (target: NativeTaskAgent, info: { id: string; revision: number }) => void
        }
      | undefined
    const goal = goals?.get(agent)
    if (goal?.phase === 'active') {
      goals?.pause(agent, { id: goal.id, revision: goal.revision })
    }
  } finally {
    agent.cancel({ kind: 'user' })
  }
}

/** Cancel native actors and drain selected children; unrelated owners and future delegation survive. */
export async function stopNativeTaskActors(
  hostInput: unknown,
  agentsInput: unknown[],
  stopping: Map<string, number>
): Promise<void> {
  const host = hostInput as ContextLike
  const agents = agentsInput as NativeTaskAgent[]
  // A native Team Lead can be idle while its members are working. Cancel every owned
  // task actor before awaiting quiescence; cancelling the Lead alone does not stop Teams.
  const byId = new Map(agents.map((agent) => [agent.session.id, agent]))
  const canceledWakes = new Set<string>()
  for (const id of byId.keys()) {
    stopping.set(id, (stopping.get(id) ?? 0) + 1)
  }
  const agentsRegistry = () =>
    getService(host, 'agents') as
      | {
          get: (id: string) => NativeTaskAgent | undefined
          isOwnedBy?: (sessionId: string, candidate: NativeTaskAgent) => boolean
        }
      | undefined
  // Native teardown still delivers a settlement notice. Cancel only notices from the exact
  // actors being stopped, through the native inbox; its durable splice preserves the receipt.
  const unlisten = host.on?.(
    'agent/inbox/inserted',
    ({
      agent,
      message
    }: {
      agent: { id: string }
      message: { id: string; source?: { kind?: string; senderSessionId?: string } }
    }) => {
      const target = byId.get(agent.id)
      if (
        target &&
        agentsRegistry()?.get(agent.id) === target &&
        message.source?.kind === 'subagent-settled' &&
        message.source.senderSessionId &&
        byId.has(message.source.senderSessionId)
      ) {
        if (target.inbox.remove(message.id)) {
          canceledWakes.add(agent.id)
        }
      }
    }
  )
  // Native followup still wakes an idle Agent after a listener removes its message.
  // Reject only that empty wake; an independent new user input is never consumed here.
  const unguard = host.on?.(
    'agent/pre-step',
    async (
      { agent, messages }: { agent: { id: string }; messages: unknown[] },
      next: () => Promise<unknown>
    ) => {
      const target = byId.get(agent.id)
      if (
        target &&
        agentsRegistry()?.get(agent.id) === target &&
        canceledWakes.delete(agent.id) &&
        !messages.length
      ) {
        target.cancel({ kind: 'user' })
        return { kind: 'reject' }
      }
      return next()
    },
    { prepend: true }
  )
  try {
    const jobWaits: Promise<unknown>[] = []
    const stopErrors: unknown[] = []
    for (const agent of agents) {
      try {
        stopAgent(agent)
      } catch (error) {
        stopErrors.push(error)
      }
      try {
        const jobs = getService(agent.ctx, 'jobs') as
          | {
              list: (owner: string) => JobRecord[]
              kill: (jobId: string, owner: string, reason: string) => void
              wait: (jobId: string, timeoutMs: number, owner: string) => Promise<{ status: string }>
            }
          | undefined
        for (const job of jobs?.list(agent.session.id) ?? []) {
          if (job.owner !== agent.session.id || !['running', 'stopping'].includes(job.status)) {
            continue
          }
          try {
            jobs?.kill(job.id, agent.session.id, '渠道任务已停止')
            jobWaits.push(
              Promise.resolve(jobs!.wait(job.id, 30000, agent.session.id)).then((state) => {
                if (['running', 'stopping'].includes(state.status)) {
                  throw Error('后台作业尚未确认停止：' + job.id)
                }
              })
            )
          } catch (error) {
            stopErrors.push(error)
          }
        }
      } catch (error) {
        stopErrors.push(error)
      }
    }
    // Selected-child teardown preserves future delegation by the same live parent.
    const subagents = getService(host, 'subagents') as
      | {
          drainDescendants?: (parents: readonly NativeTaskAgent[]) => Promise<unknown>
          drainChildren?: (parent: NativeTaskAgent, ids: string[]) => Promise<unknown>
        }
      | undefined
    const draining: Promise<unknown>[] = []
    if (typeof subagents?.drainDescendants === 'function') {
      draining.push(subagents.drainDescendants(agents))
    } else if (typeof subagents?.drainChildren === 'function') {
      const parents = new Map<NativeTaskAgent, string[]>()
      const registry = agentsRegistry()
      for (const agent of agents) {
        // Fresh native children need not have fork lineage; runtime ownership is authoritative.
        const parent = agents.find((candidate) =>
          isAgentOwnedBy(
            registry as unknown as HostAgentsService | undefined,
            agent as unknown as HostAgentHandle,
            candidate as unknown as HostAgentHandle,
            host
          )
        )
        if (!parent) {
          continue
        }
        const ids = parents.get(parent) ?? []
        ids.push(agent.session.id)
        parents.set(parent, ids)
      }
      for (const [parent, ids] of parents) {
        draining.push(subagents.drainChildren(parent, ids))
      }
    }
    const settled = await Promise.allSettled([...draining, ...jobWaits])
    // Native settlement may have opened an empty parent turn while children were draining.
    // Sample whenIdle after those receipts, keeping the step fence until that wake has settled.
    const idle = await Promise.allSettled(agents.map((agent) => agent.whenIdle()))
    const failed = [...settled, ...idle].find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') {
      throw failed.reason
    }
    if (stopErrors.length) {
      throw new AggregateError(stopErrors, '部分任务停止状态尚未确认')
    }
  } finally {
    unguard?.()
    unlisten?.()
    for (const id of byId.keys()) {
      const remaining = (stopping.get(id) ?? 1) - 1
      if (remaining) {
        stopping.set(id, remaining)
      } else {
        stopping.delete(id)
      }
    }
  }
}
