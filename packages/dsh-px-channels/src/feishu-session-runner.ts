import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionChannel } from '../../shared/subject-context'
import type { ChannelInbox, PendingChannelMessage } from './core/channel-inbox'
import type { ChannelDispatch } from './core/channel-dispatch'
import type { ChannelInteractions } from './core/channel-interactions'
import { nativeModelSelection } from './core/native-model-selection'
import { ChannelError, channelRoute, type ChannelAccount } from './channel-settings'
import type { FeishuTasks } from './feishu-tasks'
import type { FeishuAttention } from './feishu-attention'

type AgentContext = Parameters<typeof import('@deepseek-ai/dsh-agent').installModelSelection>[0] & {
  effect(fn: () => unknown, label: string): void
}
export const feishuHash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const feishuPathKey = (value: string): string => resolve(value).replaceAll('\\', '/').toLowerCase()
export interface FeishuHostContext {
  get?: (key: string) => unknown
  [key: string]: unknown
}
export const feishuServiceOf =
  (ctx: FeishuHostContext) =>
  <T>(key: string): T =>
    (ctx.get ? ctx.get(key) : ctx[key]) as T

export type FeishuReceipt = NonNullable<ReturnType<ChannelInbox['receipt']>>
export interface FeishuOrigin {
  id: string
  receipt: FeishuReceipt
  text: string
}
export interface FeishuAgentHandle {
  agent: Agent
  dispose(): Promise<void>
}
export interface FeishuMemoryService {
  inspect(
    sessionId?: string
  ): { binding?: { pending?: boolean; personaId: string; channel?: SessionChannel } } | undefined
  bind(sessionId: string, personaId: string, channel: SessionChannel): void
  conversationNotes(sessionId: string, args: unknown, signal: AbortSignal): Promise<unknown>
  sharedKnowledge(sessionId: string, cwd: string | undefined, args: unknown): Promise<unknown>
}
export interface FeishuToolExec {
  agent: Agent
  signal: AbortSignal
  callId: string
  rootCallId?: string
}
export interface FeishuToolArgs {
  requestMessageId?: string
  action?: string
  taskId?: string
  limit?: number
  text?: unknown
  [key: string]: unknown
}
export interface FeishuPendingMessage {
  role?: string
  id?: string
  source?: { kind?: string; ingressId?: string }
  content?: Array<{ type?: string; text?: string }>
}
export interface FeishuImService {
  historyChecked(
    accountId: string,
    reply: Record<string, string>,
    args: Record<string, unknown>,
    options: { expectedFingerprint: string; signal: AbortSignal }
  ): Promise<unknown>
  describeBot(
    accountId: string
  ): Promise<{ botId?: string; connected?: boolean; account?: { fingerprint?: string } } | undefined>
  replyChecked(
    accountId: string,
    reply: Record<string, string>,
    text: string,
    options: { expectedFingerprint: string; signal: AbortSignal }
  ): Promise<{ sent?: boolean; messageId?: string } | undefined>
}
export interface FeishuRunnerDeps {
  host: FeishuHostContext
  account: ChannelAccount
  epoch: string
  inbox: ChannelInbox
  tasks: FeishuTasks
  stop: AbortController
  handles: Map<string, FeishuAgentHandle>
  borrowed: Map<string, Agent>
  hasLease: () => boolean
  current: () => ChannelAccount | undefined
  memory: () => FeishuMemoryService
  allowed: (row?: PendingChannelMessage) => boolean
  owns: (agent: unknown) => boolean
  sessionId: (row: PendingChannelMessage) => string
  deliverReply: (
    inbox: ChannelInbox,
    origin: { id: string; receipt: FeishuReceipt },
    sessionId: string,
    key: string,
    text: string,
    signal: AbortSignal
  ) => Promise<unknown>
  scheduleDeliveryRetry: () => void
}

export async function openFeishuSession(
  deps: FeishuRunnerDeps,
  row: PendingChannelMessage,
  signal: AbortSignal
): Promise<Agent> {
  const svc = feishuServiceOf(deps.host)
  const id = deps.sessionId(row)
  const agents = svc<{
    get(sessionId: string): Agent | undefined
    withoutInitiator<T>(fn: () => Promise<T>): Promise<T>
    resume(options: Record<string, unknown>): Promise<FeishuAgentHandle>
    create(options: Record<string, unknown>): Promise<FeishuAgentHandle>
  }>('agents')
  const memory = deps.memory()
  const cwd = join(
    deps.account.workspace,
    'feishu',
    feishuHash([deps.account.accountId, deps.account.fingerprint, row.event.conversationId])
  )
  const channel: SessionChannel = {
    provider: 'feishu',
    accountId: deps.account.accountId,
    conversationId: row.event.conversationId,
    access: 'public',
    publicInstructions: deps.account.publicInstructions,
    workspace: cwd
  }
  const live = agents.get(id)
  if (live) {
    if (!deps.owns(live)) {
      throw new ChannelError('原生会话归属不匹配', 409)
    }
    deps.borrowed.set(id, live)
    return live
  }
  const binding = memory.inspect(id)?.binding
  let existing: { meta: { cwd?: string } } | undefined
  try {
    const controller = svc<{ inspect(sessionId: string): Promise<{ meta: { cwd?: string } }> }>(
      'sessionController'
    )
    existing = await controller.inspect(id)
  } catch (error: unknown) {
    const err = error as { code?: string; constructor?: { name?: string } } | undefined
    if (err?.code !== 'session/not-found' && err?.constructor?.name !== 'ApiSessionNotFound') {
      throw error
    }
  }
  signal.throwIfAborted()
  if (
    existing &&
    (!binding ||
      binding.personaId !== row.recipient.personaId ||
      JSON.stringify(binding.channel) !== JSON.stringify(channel) ||
      feishuPathKey(existing.meta.cwd ?? '') !== feishuPathKey(cwd))
  ) {
    throw new ChannelError('已有原生会话与渠道归属不同，未重新绑定', 409)
  }
  if (binding && !binding.pending && !existing) {
    throw new ChannelError('原生会话已不存在，需要明确新建接续会话', 409)
  }
  memory.bind(id, row.recipient.personaId, channel)
  mkdirSync(cwd, { recursive: true })
  const route = svc<{ currentSelection(): ModelSelection | undefined }>(
    'agentDefaultModel'
  ).currentSelection()
  if (!route?.provider || !route?.model) {
    throw new ChannelError('请先在原生设置中选择默认模型', 409)
  }
  const effectiveRoute = nativeModelSelection(deps.host, id, route).current ?? route
  const setup = async (ctx: AgentContext) => {
    const presets = svc<{ mount(target: AgentContext, presetId: string): Promise<void> }>('agentPresets')
    await presets.mount(ctx, 'px-channel-public')
    const { installModelSelection } = await import('@deepseek-ai/dsh-agent')
    ctx.effect(() => installModelSelection(ctx), 'channels: native model selection')
    return {
      commit: () => {
        signal.throwIfAborted()
        if (!deps.allowed(row)) {
          throw new ChannelError('创建期间渠道授权已变化', 409)
        }
      }
    }
  }
  const handle = await agents.withoutInitiator(() =>
    existing
      ? agents.resume({ resumeSessionId: id, agentOptions: effectiveRoute, signal, setup })
      : agents.create({
          sessionId: id,
          agentOptions: effectiveRoute,
          meta: { cwd, agentPreset: 'px-channel-public' },
          signal,
          setup
        })
  )
  deps.handles.set(id, handle)
  if (signal.aborted || !deps.allowed(row)) {
    await handle.dispose()
    deps.handles.delete(id)
    signal.throwIfAborted()
    throw new ChannelError('渠道已停止', 409)
  }
  memory.bind(id, row.recipient.personaId, channel)
  const sessions = svc<SessionStore>('sessions')
  if (!(await sessions.flush(handle.agent.session))) {
    throw new ChannelError('原生会话未持久保存', 503)
  }
  const titles = svc<
    { get(session: unknown): unknown; rename(session: unknown, title: string): void } | undefined
  >('sessionTitle')
  if (!existing && titles && !titles.get(handle.agent.session)) {
    titles.rename(handle.agent.session, '飞书 · ' + row.event.conversationId)
  }
  return handle.agent
}

export async function attachFeishuWorkspace(host: FeishuHostContext, agent: Agent): Promise<void> {
  const svc = feishuServiceOf(host)
  const registry = svc<{
    list(): Array<{ path: string; sessionIds?: string[]; attachSession?: (id: string) => Promise<void> }>
  }>('workspaceRegistry')
  // Respect an existing native workspace association, including one the user moved manually.
  if (registry.list().some((workspace) => workspace.sessionIds?.includes(agent.session.id))) {
    return
  }
  const cwd = agent.session.header.cwd ?? ''
  await svc<{ create(spec: { path: string }): Promise<void> }>('workspaceController').create({ path: cwd })
  const workspace = registry.list().find((row) => feishuPathKey(row.path) === feishuPathKey(cwd))
  if (!workspace?.attachSession) {
    throw new ChannelError('原生工作区挂接不可用', 503)
  }
  await workspace.attachSession(agent.session.id)
}

export function buildFeishuStatus(deps: {
  host: FeishuHostContext
  account: ChannelAccount
  current: () => ChannelAccount | undefined
  hasLease: () => boolean
  aborted: boolean
  inbox: ChannelInbox
  failures: Map<string, string>
  dispatch: ChannelDispatch
  recovering: boolean
  checked: { admitted: number; missing: number; errors: number }
  tasks: FeishuTasks
  interactions: ChannelInteractions
  attention: FeishuAttention
}) {
  const sessions = feishuServiceOf(deps.host)<
    | {
        get(id: string):
          | {
              seq: number
              snapshotEvents(from?: number): Array<{
                type: string
                data: { id?: string; content?: Array<{ type?: string; text?: string }> }
              }>
            }
          | undefined
      }
    | undefined
  >('sessions')
  return {
    accountId: deps.account.accountId,
    accepting: deps.hasLease() && !deps.aborted,
    leaseHeld: deps.hasLease(),
    pending: deps.inbox.pending(20).map((row) => ({
      id: row.id,
      conversationId: row.event.conversationId,
      personaId: row.recipient.personaId,
      preview: row.event.text.slice(0, 160)
    })),
    failures: [...deps.failures].map(([id, error]) => ({ id, error })),
    blocked: deps.dispatch.blockedIds(),
    recovering: deps.recovering,
    checked: { ...deps.checked },
    uncertain: deps.inbox.uncertainInputs(20).map((row) => ({
      id: row.id,
      seq: row.seq,
      cursor: row.cursor,
      preview: row.preview,
      conversationId: row.receipt.source.conversationId,
      personaId: row.receipt.recipient.personaId,
      retiredRoute:
        JSON.stringify(channelRoute(deps.current() ?? deps.account, row.receipt.source.conversationId)) !==
        JSON.stringify(row.receipt.recipient),
      sessionId: row.receipt.claim?.sessionId
    })),
    replies: deps.inbox.pendingReplies(20),
    counts: deps.inbox.counts(),
    tasks: deps.tasks.status(),
    pendingInteractions: deps.interactions.list(),
    controls: deps.inbox.controls(),
    attention: deps.attention.status(),
    observedMembers: deps.inbox.observedMembers().map((member) => {
      if (member.preview || !member.nativeSessionId || !member.nativeMessageId) {
        return member
      }
      const session = sessions?.get(member.nativeSessionId)
      const event = session
        ?.snapshotEvents(Math.max(0, session.seq - 256))
        ?.find((e) => e.type === 'user/message' && e.data.id === member.nativeMessageId)
      return {
        ...member,
        preview: (event?.data.content ?? [])
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
          .slice(0, 120)
      }
    }),
    conversations: deps.inbox.conversations()
  }
}

export function evictUnownedFeishuAgents(deps: {
  handles: Map<string, FeishuAgentHandle>
  borrowed: Map<string, Agent>
  failures: Map<string, string>
  owns: (agent: unknown) => boolean
}): void {
  for (const [id, handle] of deps.handles) {
    if (!deps.owns(handle.agent)) {
      void handle
        .dispose()
        .then(() => {
          if (deps.handles.get(id) === handle) {
            deps.handles.delete(id)
          }
        })
        .catch((error: unknown) => deps.failures.set(id, String(error)))
    }
  }
  for (const [id, agent] of deps.borrowed) {
    if (!deps.owns(agent)) {
      agent.cancel({ kind: 'user' })
      void agent.whenIdle().then(() => deps.borrowed.delete(id))
    }
  }
}

export function collectFeishuRoutingBusy(
  deps: {
    current: () => ChannelAccount | undefined
    opening: Map<string, Promise<Agent>>
    handles: Map<string, FeishuAgentHandle>
    borrowed: Map<string, Agent>
    memory: () => FeishuMemoryService
    sessionId: (row: PendingChannelMessage) => string
    sendQueueBusy: (conversationId: string) => boolean
  },
  conversationId: string
): string[] {
  const reasons: string[] = []
  const current = deps.current()
  if (
    current &&
    deps.opening.has(
      deps.sessionId({
        event: { conversationId },
        recipient: channelRoute(current, conversationId)
      } as PendingChannelMessage)
    )
  ) {
    reasons.push('聊天会话正在创建')
  }
  if (
    [...deps.handles.values()].some(
      (handle) =>
        deps.memory().inspect(handle.agent.id)?.binding?.channel?.conversationId === conversationId &&
        handle.agent.status === 'running'
    ) ||
    [...deps.borrowed.values()].some(
      (agent) =>
        deps.memory().inspect(agent.id)?.binding?.channel?.conversationId === conversationId &&
        agent.status === 'running'
    )
  ) {
    reasons.push('聊天正在处理消息')
  }
  if (deps.sendQueueBusy(conversationId)) {
    reasons.push('消息正在发送或排队交付')
  }
  return reasons
}

export async function drainFeishuSessions(deps: {
  opening: Map<string, Promise<Agent>>
  handles: Map<string, FeishuAgentHandle>
  borrowed: Map<string, Agent>
  tools: Map<Promise<unknown>, { sessionId: string; name: string }>
}): Promise<void> {
  await Promise.allSettled([...deps.opening.values()])
  for (const agent of deps.borrowed.values()) {
    agent.cancel({ kind: 'user' })
  }
  const waits: Array<Promise<unknown>> = [
    ...[...deps.handles.values()].map((handle) => handle.dispose()),
    ...[...deps.borrowed.values()].map((agent) => agent.whenIdle())
  ]
  const results = await Promise.allSettled(waits)
  await Promise.allSettled([...deps.tools.keys()])
  if (results.some((result) => result.status === 'rejected')) {
    throw new ChannelError('部分原生渠道会话尚未完成停止，请检查宿主状态', 503)
  }
}
