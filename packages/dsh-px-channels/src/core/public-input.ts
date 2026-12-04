import { randomUUID } from 'node:crypto'

interface BoundaryMessage {
  id?: string
  role?: string
  source?: { kind?: string }
  content?: Array<{ type: string; text: string }>
}

interface PreStepDecision {
  messages?: BoundaryMessage[]
  [key: string]: unknown
}

interface BoundaryScope {
  on: (
    event: string,
    handler: (payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>,
    options?: { prepend?: boolean }
  ) => () => void
}

interface BoundaryContext extends BoundaryScope {
  on: (event: string, handler: (...args: never[]) => unknown, options?: { prepend?: boolean }) => () => void
  effect: (fn: () => () => void, label: string) => unknown
}

/** Mnemon and AgentInstructions append native messages after prompt assembly, outside contexts[].
 * Refresh after assembly: the pinned Mnemon installs a later prepend hook at agent/created.
 * A setup-time filter alone would run inside that hook and miss the appended snapshots.
 */
export function publicInputBoundary(
  ctx: unknown,
  authority?: (agent: unknown, messages: BoundaryMessage[]) => string | undefined,
  channel = {
    sourceKind: 'plugin:dsh-onebot',
    noticeKind: 'px-qq-authority',
    label: 'qq: public input boundary'
  }
): (agentCtx?: unknown, agent?: unknown) => void {
  const host = ctx as BoundaryContext
  const active = new Map<BoundaryScope, () => void>()
  const release = (scope: BoundaryScope) => {
    active.get(scope)?.()
    active.delete(scope)
  }
  host.on('agent/disposed', ({ agent }: { agent: { ctx: BoundaryScope } }) => release(agent.ctx))
  host.effect(
    () => () => {
      for (const scope of active.keys()) {
        release(scope)
      }
    },
    channel.label
  )
  return (scopeArg = ctx, agent?: unknown) => {
    const scope = scopeArg as BoundaryScope
    release(scope)
    active.set(
      scope,
      scope.on(
        'agent/pre-step',
        async (_payload: unknown, next: () => Promise<PreStepDecision>) => {
          const decision = await next()
          if (!Array.isArray(decision.messages)) {
            return decision
          }
          const messages = decision.messages.filter(
            (message) =>
              !['dsh-mnemon', 'plugin:dsh-mnemon', 'agent-instructions'].includes(
                String(message.source?.kind ?? '')
              )
          )
          // The native inbox is claimed before prompt assembly, but persisted after pre-step.
          // Describe that actual pending batch; execution still revalidates committed provenance.
          const notice = agent ? authority?.(agent, messages) : undefined
          if (notice && messages.some((message) => message.source?.kind === channel.sourceKind)) {
            messages.push({
              id: randomUUID(),
              role: 'user',
              source: { kind: channel.noticeKind },
              content: [{ type: 'text', text: notice }]
            })
          }
          return {
            ...decision,
            messages
          }
        },
        { prepend: true }
      )
    )
  }
}
