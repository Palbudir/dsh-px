import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import { ChannelInbox, type PendingChannelMessage } from './core/channel-inbox'
import { ChannelDispatch } from './core/channel-dispatch'
import type { NativeChannelAdmission } from './core/channel-admission'
import { startFeishuConsumer } from './core/feishu-consumer'
import { ChannelError, channelRoute, sameChannelAccount, type ChannelAccount } from './channel-settings'
import { FeishuTasks } from './feishu-tasks'
import { ChannelInteractions } from './core/channel-interactions'
import { FeishuControls } from './feishu-controls'
import { ChannelSendQueue } from './core/channel-send-queue'
import { FeishuAttention } from './feishu-attention'
import {
  attachFeishuWorkspace,
  buildFeishuStatus,
  collectFeishuRoutingBusy,
  drainFeishuSessions,
  evictUnownedFeishuAgents,
  feishuHash,
  feishuServiceOf,
  openFeishuSession,
  type FeishuAgentHandle,
  type FeishuHostContext,
  type FeishuMemoryService,
  type FeishuPendingMessage,
  type FeishuReceipt,
  type FeishuRunnerDeps,
  type FeishuToolArgs,
  type FeishuToolExec
} from './feishu-session-runner'
import {
  buildFeishuTaskAuthority,
  performFeishuDelivery,
  performFeishuTool,
  reconcileFeishuInbox,
  selectFeishuMessage
} from './feishu-channel-tools'

/** One account's native consumer and its owned native roots. It owns no model loop or task state. */
export class FeishuChannel {
  private readonly host: FeishuHostContext
  private readonly account: ChannelAccount
  readonly inbox: ChannelInbox
  readonly epoch = randomUUID()
  readonly dispatch: ChannelDispatch
  readonly tasks: FeishuTasks
  readonly interactions: ChannelInteractions
  readonly attention: FeishuAttention
  private readonly controls: FeishuControls
  private readonly sendQueue = new ChannelSendQueue()
  private readonly stop = new AbortController()
  private readonly consumerStop = new AbortController()
  private readonly borrowed = new Map<string, Agent>()
  private readonly tools = new Map<Promise<unknown>, { sessionId: string; name: string }>()
  private closed = false
  private disposal?: Promise<void>
  private lease?: { dispose(): void }
  private readonly handles = new Map<string, FeishuAgentHandle>()
  private readonly opening = new Map<string, Promise<Agent>>()
  private readonly failures = new Map<string, string>()
  private recovery?: Promise<void>
  private checked = { admitted: 0, missing: 0, errors: 0 }
  private deliveryRetry?: ReturnType<typeof setTimeout>
  constructor(
    host: unknown,
    account: ChannelAccount,
    private readonly current: () => ChannelAccount | undefined,
    directory: string,
    tasks: FeishuTasks
  ) {
    this.host = host as FeishuHostContext
    this.account = structuredClone(account)
    this.inbox = new ChannelInbox(
      join(directory, feishuHash([account.accountId, account.fingerprint]) + '.sqlite'),
      { provider: 'feishu', accountId: account.accountId, fingerprint: account.fingerprint }
    )
    this.dispatch = new ChannelDispatch(this.inbox, this.epoch, {
      selection: (row) => this.selection(row),
      prepare: (row, signal) => this.prepare(row, signal),
      failed: (row, error) =>
        this.failures.set(row?.id ?? 'storage', error instanceof Error ? error.message : '投递失败')
    })
    this.tasks = tasks
    this.interactions = tasks.interactions
    this.attention = new FeishuAttention(
      host,
      current,
      this.inbox,
      () => this.connected(),
      (row) =>
        this.allowed({
          event: { conversationId: row.chatId },
          recipient: row.recipient
        } as PendingChannelMessage),
      () => this.dispatch.schedule()
    )
    this.controls = new FeishuControls(
      host,
      this.inbox,
      this.interactions,
      this.tasks,
      current,
      () => !!this.lease && this.allowed(),
      this.epoch,
      (id, text) => this.failures.set(id, text),
      (conversation, signal, work) => this.sendQueue.run(conversation, signal, work)
    )
  }
  private runnerDeps(): FeishuRunnerDeps {
    return {
      host: this.host,
      account: this.account,
      epoch: this.epoch,
      inbox: this.inbox,
      tasks: this.tasks,
      stop: this.stop,
      handles: this.handles,
      borrowed: this.borrowed,
      hasLease: () => !!this.lease,
      current: this.current,
      memory: () => this.memory(),
      allowed: (row) => this.allowed(row),
      owns: (agent) => this.owns(agent),
      sessionId: (row) => this.sessionId(row),
      deliverReply: (inbox, origin, sessionId, key, text, signal) =>
        this.deliverReply(inbox, origin, sessionId, key, text, signal),
      scheduleDeliveryRetry: () => this.scheduleDeliveryRetry()
    }
  }
  get accountId(): string {
    return this.account.accountId
  }
  matches(account: ChannelAccount): boolean {
    return (
      !this.closed &&
      !this.stop.signal.aborted &&
      account.enabled &&
      sameChannelAccount(account, this.account)
    )
  }
  refreshAttention(): void {
    this.attention.refresh()
    this.dispatch.schedule()
    this.tasks.refreshAuthorization()
    evictUnownedFeishuAgents({
      handles: this.handles,
      borrowed: this.borrowed,
      failures: this.failures,
      owns: (agent) => this.owns(agent)
    })
  }
  private memory(): FeishuMemoryService {
    return feishuServiceOf(this.host)<FeishuMemoryService>('pxMemoryChannels')
  }
  connected(): boolean {
    return !!this.lease && this.allowed()
  }
  routingBusy(conversationId: string): string[] {
    return collectFeishuRoutingBusy(
      {
        current: this.current,
        opening: this.opening,
        handles: this.handles,
        borrowed: this.borrowed,
        memory: () => this.memory(),
        sessionId: (row) => this.sessionId(row),
        sendQueueBusy: (id) => this.sendQueue.busy(id)
      },
      conversationId
    )
  }
  private allowed(row?: PendingChannelMessage): boolean {
    const current = this.current()
    const route = current && row ? channelRoute(current, row.event.conversationId) : undefined
    const svc = feishuServiceOf(this.host)
    const pxChannels = svc<{ routeAvailable?: (accountId: string, chat: string) => boolean } | undefined>(
      'pxChannels'
    )
    const resources = svc<
      { allowsChannel(personaId: string, provider: string, accountId: string): boolean } | undefined
    >('pxPersonaResources')
    return (
      !this.stop.signal.aborted &&
      current?.enabled === true &&
      sameChannelAccount(current, this.account) &&
      (!row ||
        (row.recipient.personaId === route!.personaId &&
          row.recipient.routeRevision === route!.routeRevision &&
          pxChannels?.routeAvailable?.(current.accountId, row.event.conversationId) !== false &&
          resources?.allowsChannel(route!.personaId, 'feishu', current.accountId) === true))
    )
  }
  async start(): Promise<void> {
    if (!this.allowed()) {
      throw new ChannelError('人格或渠道接收权限不可用', 403)
    }
    this.lease = await startFeishuConsumer(
      feishuServiceOf(this.host)('dshIm'),
      { botId: this.account.accountId, fingerprint: this.account.fingerprint },
      this.inbox,
      {
        epoch: this.epoch,
        signal: this.consumerStop.signal,
        authorize: () => this.allowed(),
        destination: (event) => channelRoute(this.current()!, event.conversationId),
        available: () => {
          this.dispatch.schedule()
          this.attention.schedule()
          void this.tasks.flushOutputs().catch((error) => this.failures.set('task-delivery', String(error)))
        },
        intercept: (id, event, signal) => this.controls.receive(id, event, signal),
        failed: (error) => {
          this.failures.set('consumer', String(error))
        }
      }
    )
    await this.tasks.activate()
    void this.reconcile()
    await this.controls.retirePrevious(this.stop.signal)
    this.attention.schedule()
  }
  reconcile(): Promise<void> {
    if (this.recovery) {
      return this.recovery
    }
    if (this.closed || this.stop.signal.aborted || !this.lease) {
      return Promise.resolve()
    }
    this.checked = { admitted: 0, missing: 0, errors: 0 }
    const work = reconcileFeishuInbox(
      this.host,
      this.inbox,
      this.stop.signal,
      this.checked,
      this.failures,
      () => this.dispatch.schedule()
    )
      .catch((error) => {
        if (!this.stop.signal.aborted) {
          this.failures.set('recovery', String(error))
        }
      })
      .finally(() => {
        if (this.recovery === work) {
          this.recovery = undefined
        }
      })
    this.recovery = work
    return work
  }
  resolveReply(id: string, revision: string, decision: 'sent' | 'release'): void {
    if (this.closed || this.stop.signal.aborted) {
      throw new ChannelError('渠道已停止，请先重新启用后核对', 409)
    }
    const reply = this.inbox.pendingReply(id)
    if (!reply) {
      throw new ChannelError('回复已结算，请刷新查看', 409)
    }
    if (
      [...this.tools.values()].some(
        (tool) =>
          tool.name === 'channel_reply' &&
          this.memory().inspect(tool.sessionId)?.binding?.channel?.conversationId === reply.conversationId
      )
    ) {
      throw new ChannelError('本聊天仍有回复正在发送，请等其结束后核对', 409)
    }
    this.inbox.resolveReply(id, revision, decision)
  }
  retry(id: string): void {
    this.failures.delete(id)
    this.dispatch.retry(id)
  }
  private selection(row: PendingChannelMessage): 'wake' | 'context' | 'hold' {
    return selectFeishuMessage(row, {
      hasLease: !!this.lease,
      allowed: this.allowed(row),
      attention: this.attention,
      inbox: this.inbox
    })
  }
  private sessionId(row: PendingChannelMessage): string {
    return (
      'px-channel-' +
      feishuHash([this.account.accountId, this.account.fingerprint, row.event.conversationId, row.recipient])
    )
  }
  private async prepare(row: PendingChannelMessage, signal: AbortSignal): Promise<NativeChannelAdmission> {
    if (!this.allowed(row)) {
      throw new ChannelError('渠道路由已变化，旧消息没有转交新人格', 409)
    }
    const id = this.sessionId(row)
    let pending = this.opening.get(id)
    if (!pending) {
      pending = openFeishuSession(this.runnerDeps(), row, signal).finally(() => this.opening.delete(id))
      this.opening.set(id, pending)
    }
    const agent = await pending
    await attachFeishuWorkspace(this.host, agent)
    return {
      agent,
      sessions: feishuServiceOf(this.host)<Pick<SessionStore, 'flush'>>('sessions'),
      validate: () => this.allowed(row) && this.owns(agent)
    }
  }
  owns(agentInput: unknown): boolean {
    const agent = agentInput as { session: { id: string } } | undefined
    const binding = this.memory().inspect(agent?.session.id)?.binding
    const channel = binding?.channel
    const current = this.current()
    const route = current && channel ? channelRoute(current, channel.conversationId) : undefined
    return (
      !!binding &&
      !binding.pending &&
      !!route &&
      binding.personaId === route.personaId &&
      channel?.provider === 'feishu' &&
      channel.accountId === this.account.accountId &&
      channel.access === 'public' &&
      !channel.task &&
      agent?.session.id ===
        this.sessionId({
          event: { conversationId: channel.conversationId },
          recipient: route
        } as PendingChannelMessage)
    )
  }
  taskAuthority(agentInput: unknown, pending: FeishuPendingMessage[]): string | undefined {
    return buildFeishuTaskAuthority(this.runnerDeps(), agentInput as Agent, pending)
  }
  interaction(kind: 'approval' | 'question', requestInput: unknown, next: () => Promise<unknown>) {
    const request = requestInput as { agent: Agent }
    if (!this.tasks.owns(request.agent)) {
      return next()
    }
    const channel = this.memory().inspect(request.agent.session.id)!.binding!.channel!
    return this.interactions.request(kind, requestInput, channel.conversationId, next, {
      requesterId: channel.task!.requesterId,
      allowed: () => this.tasks.owns(request.agent)
    })
  }
  answerInteraction(input: { id: string; [key: string]: unknown }) {
    const pending = this.interactions.list().find((row) => row.id === input.id)
    if (!pending) {
      throw new ChannelError('请求已处理或取消', 409)
    }
    return this.interactions.respond(pending.chatId, input, pending.requesterId)
  }
  tool(name: string, args: unknown, execInput: unknown): Promise<unknown> {
    const exec = execInput as FeishuToolExec
    const work = performFeishuTool(this.runnerDeps(), name, args as FeishuToolArgs, exec)
    this.tools.set(work, { sessionId: exec.agent?.session.id, name })
    void work.finally(() => this.tools.delete(work)).catch(() => {})
    return work
  }
  deliverReply(
    inbox: ChannelInbox,
    origin: { id: string; receipt: FeishuReceipt },
    sessionId: string,
    key: string,
    text: string,
    signal: AbortSignal
  ) {
    return this.sendQueue.run(origin.receipt.source.conversationId, signal, () =>
      performFeishuDelivery(this.runnerDeps(), inbox, origin, sessionId, key, text, signal)
    )
  }
  private scheduleDeliveryRetry(): void {
    if (this.deliveryRetry || !this.lease || this.stop.signal.aborted) {
      return
    }
    this.deliveryRetry = setTimeout(() => {
      this.deliveryRetry = undefined
      if (!this.lease || !this.allowed()) {
        return
      }
      void this.tasks.flushOutputs().catch((error) => this.failures.set('task-delivery', String(error)))
    }, 3000)
    this.deliveryRetry.unref?.()
  }
  status() {
    return buildFeishuStatus({
      host: this.host,
      account: this.account,
      current: this.current,
      hasLease: () => !!this.lease,
      aborted: this.stop.signal.aborted,
      inbox: this.inbox,
      failures: this.failures,
      dispatch: this.dispatch,
      recovering: !!this.recovery,
      checked: this.checked,
      tasks: this.tasks,
      interactions: this.interactions,
      attention: this.attention
    })
  }
  requestStop(): void {
    clearTimeout(this.deliveryRetry)
    this.deliveryRetry = undefined
    this.stop.abort(Error('渠道接收已停止'))
    if (!this.lease) {
      this.consumerStop.abort()
    }
  }
  dispose(): Promise<void> {
    if (this.closed) {
      return Promise.resolve()
    }
    if (this.disposal) {
      return this.disposal
    }
    const work = this.finishDispose().finally(() => {
      if (this.disposal === work) {
        this.disposal = undefined
      }
    })
    this.disposal = work
    return work
  }
  private async finishDispose(): Promise<void> {
    if (this.closed) {
      return
    }
    this.requestStop()
    await this.attention.dispose()
    await this.controls.drain()
    await this.sendQueue.drain()
    await this.dispatch.dispose()
    await this.recovery
    await drainFeishuSessions({
      opening: this.opening,
      handles: this.handles,
      borrowed: this.borrowed,
      tools: this.tools
    })
    this.consumerStop.abort()
    this.lease?.dispose()
    this.lease = undefined
    this.handles.clear()
    this.borrowed.clear()
    this.inbox.close()
    this.closed = true
  }
}
