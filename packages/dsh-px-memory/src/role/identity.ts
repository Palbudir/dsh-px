import { MemoryError, MemoryStore, type Role } from './store'
import { conversationalSource, channelMessageOrigin } from '../../../shared/channel-source'
import type { RoleInteraction } from '../../../shared/role-expression'

interface SessionEventLike {
  type?: unknown
  seq?: unknown
  data?: unknown
}

function asSessionEvent(value: unknown): SessionEventLike | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  return value as SessionEventLike
}

function eventSource(event: SessionEventLike): unknown {
  if (!event.data || typeof event.data !== 'object') {
    return undefined
  }
  return (event.data as { source?: unknown }).source
}

export interface AgentIdentity {
  session: {
    id: string
    header: { id: string; cwd?: string; parentSession?: string }
    snapshotEvents?: () => readonly unknown[]
  }
}

/** Capture before prompt rendering, not agent/pre-step (which runs after assembly in pinned DSH). */
export class TurnIdentity {
  private active = new WeakMap<AgentIdentity, { turnSeq: number; role: Role; interaction: RoleInteraction }>()
  private claimed = new WeakMap<
    AgentIdentity,
    { turn: number; provider: string; accountId: string; conversationId: string; participants: Set<string> }
  >()

  constructor(
    private store: MemoryStore,
    private boundary?: (agent: AgentIdentity) => { lastTurn: number } | undefined
  ) {}

  /** Native inbox claims precede prompt assembly; user/message persistence happens only afterwards. */
  claim(agent: AgentIdentity, message: { source?: unknown }, turn: number): void {
    if (!Number.isSafeInteger(turn) || turn < 1) {
      return
    }
    const origin = channelMessageOrigin(message.source)
    if (!origin) {
      return
    }
    const channel = this.store.read().bindings[agent.session.id]?.channel
    if (
      channel?.provider !== origin.provider ||
      origin.accountId !== channel.accountId ||
      origin.conversationId !== channel.conversationId
    ) {
      return
    }
    // Do not change an already assembled turn when later steering is claimed.
    if (this.boundary?.(agent)?.lastTurn === turn && this.active.get(agent)?.turnSeq === turn - 1) {
      return
    }
    let pending = this.claimed.get(agent)
    if (
      !pending ||
      pending.turn !== turn ||
      pending.provider !== origin.provider ||
      pending.accountId !== origin.accountId ||
      pending.conversationId !== origin.conversationId
    ) {
      pending = {
        turn,
        provider: origin.provider,
        accountId: origin.accountId,
        conversationId: origin.conversationId,
        participants: new Set()
      }
      this.claimed.set(agent, pending)
    }
    pending.participants.add(origin.senderId)
  }

  current(agent: AgentIdentity): Role {
    const boundary = this.boundary?.(agent)
    let turnSeq = boundary ? boundary.lastTurn - 1 : -1
    if (!boundary) {
      const events = agent.session.snapshotEvents?.() ?? []
      for (let i = events.length - 1; i >= 0; i--) {
        const event = asSessionEvent(events[i])
        if (event?.type === 'turn/start' && typeof event.seq === 'number') {
          turnSeq = event.seq
          break
        }
      }
    }
    const previous = this.active.get(agent)
    if (previous && previous.turnSeq === turnSeq) {
      return previous.role
    }
    const state = this.store.bind(agent.session.id, {
      parent: agent.session.header.parentSession,
      locked: !!agent.session.header.parentSession || turnSeq >= 0
    })
    const role = this.store.role(state, agent.session.id)
    if (role.archived) {
      throw new MemoryError('本会话角色已归档；请新建其他角色的接续会话', 409)
    }
    const channel = state.bindings[agent.session.id]?.channel
    const participants = new Set<string>()
    if (channel?.task) {
      participants.add(channel.task.requesterId)
    }
    if (channel && role.expression?.scenes?.some((rule) => rule.participantId)) {
      const claimed = this.claimed.get(agent)
      if (
        claimed?.turn === boundary?.lastTurn &&
        claimed?.provider === channel.provider &&
        claimed?.accountId === channel.accountId &&
        claimed?.conversationId === channel.conversationId
      ) {
        for (const id of claimed.participants) {
          participants.add(id)
        }
      }
      const events = agent.session.snapshotEvents?.() ?? []
      for (let i = events.length - 1; i >= 0; i--) {
        const event = asSessionEvent(events[i])
        if (event?.type === 'turn/start') {
          break
        }
        if (event?.type !== 'user/message') {
          continue
        }
        const origin = channelMessageOrigin(eventSource(event))
        if (
          origin?.provider === channel.provider &&
          origin.accountId === channel.accountId &&
          origin.conversationId === channel.conversationId
        ) {
          participants.add(origin.senderId)
        }
      }
    }
    const interaction: RoleInteraction = {
      provider: channel?.provider ?? 'local',
      accountId: channel?.accountId,
      conversationId: channel?.conversationId,
      participants: [...participants],
      activity: channel?.task ? 'work' : channel ? 'conversation' : 'auto'
    }
    this.active.set(agent, { turnSeq, role, interaction })
    return role
  }

  interaction(agent: AgentIdentity): RoleInteraction {
    this.current(agent)
    return structuredClone(this.active.get(agent)!.interaction)
  }
}

export function hasStarted(events: readonly unknown[]): boolean {
  return events.some((item) => {
    const e = asSessionEvent(item)
    if (!e) {
      return false
    }
    return e.type === 'turn/start' || (e.type === 'user/message' && conversationalSource(eventSource(e)))
  })
}
