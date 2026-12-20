import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ChannelInbox, type PendingChannelMessage } from './core/channel-inbox'
import { ChannelDispatch } from './core/channel-dispatch'
import { isTaskAgentOwnedBy, stopNativeTaskActors } from './core/native-task-stop'
import { installChannelTaskAudience } from './channel-task-audience'
import { ChannelError, channelRoute, sameChannelAccount, type ChannelAccount } from './channel-settings'
import type { ChannelInteractions } from './core/channel-interactions'
import {
  collectTaskRoutingBusy,
  getTaskService,
  prepareFeishuTaskStep,
  prepareTaskInput,
  stopFeishuTask,
  submitFeishuTask,
  taskHash,
  type DeliverTaskReplyFn,
  type TaskAgentHandle,
  type TaskAgentsService,
  type TaskHostContext,
  type TaskLifecycleDeps,
  type TaskMemoryService,
  type TaskReceipt,
  type TaskRequest
} from './feishu-task-lifecycle'
import {
  activateTaskRecovery,
  buildTaskStatus,
  createTaskInteractions,
  flushTaskOutputs,
  pauseFeishuTasks,
  recoverTaskOutputs,
  type TaskDeliveryDeps,
  type TaskDeliveryState
} from './feishu-task-delivery'

export type { TaskRequest }

/** Channel adapter over native roots/queues/Goal/Team. The inbox contains admission receipts, not task status. */
export class FeishuTasks {
  readonly inbox: ChannelInbox
  readonly dispatch: ChannelDispatch
  readonly interactions: ChannelInteractions
  private readonly host: TaskHostContext
  private readonly handles = new Map<string, TaskAgentHandle>()
  private readonly actors = new Map<string, Agent>()
  private readonly opening = new Map<string, Promise<Agent>>()
  private readonly creation = new Map<string, AbortController>()
  private readonly stoppingRoots = new Set<string>()
  private readonly outputControllers = new Map<string, AbortController>()
  private readonly prepared = new Map<string, PendingChannelMessage>()
  private readonly stopping = new Map<string, number>()
  private readonly sends = new Map<string, Promise<void>>()
  private readonly errors = new Map<string, string>()
  private readonly stop = new AbortController()
  private readonly outputScans = new Map<string, Promise<void>>()
  private readonly state: TaskDeliveryState = {
    closed: false,
    activated: false,
    receptionPaused: false,
    flushAgain: false
  }
  private disposal?: Promise<void>
  private get activated(): boolean {
    return this.state.activated
  }
  private set activated(value: boolean) {
    this.state.activated = value
  }
  constructor(
    host: unknown,
    private readonly account: ChannelAccount,
    private readonly current: () => ChannelAccount | undefined,
    private readonly leaseActive: () => boolean,
    directory: string,
    private readonly epoch: string,
    private readonly deliver: DeliverTaskReplyFn
  ) {
    this.host = host as TaskHostContext
    this.inbox = new ChannelInbox(
      join(directory, taskHash([account.accountId, account.fingerprint]) + '-tasks.sqlite'),
      { provider: account.provider, accountId: account.accountId, fingerprint: account.fingerprint }
    )
    this.dispatch = new ChannelDispatch(this.inbox, epoch, {
      selection: (row) =>
        this.state.activated && this.leaseActive() && !this.state.receptionPaused && this.authorized(row)
          ? 'wake'
          : 'hold',
      prepare: (row, signal) => this.prepare(row, signal),
      failed: (row, error) => this.errors.set(row?.id ?? 'storage', String(error))
    })
    this.interactions = createTaskInteractions({
      host: this.host,
      provider: this.account.provider,
      inbox: this.inbox,
      stop: this.stop,
      errors: this.errors,
      origin: (agent, allowChild) => this.origin(agent, allowChild),
      flushOutputs: () => this.flushOutputs()
    })
  }
  private prepare(row: PendingChannelMessage, signal: AbortSignal) {
    return prepareTaskInput(this.lifecycleDeps(), row, signal)
  }
  private lifecycleDeps(): TaskLifecycleDeps {
    return {
      host: this.host,
      account: this.account,
      inbox: this.inbox,
      handles: this.handles,
      actors: this.actors,
      opening: this.opening,
      creation: this.creation,
      stoppingRoots: this.stoppingRoots,
      outputControllers: this.outputControllers,
      prepared: this.prepared,
      stopping: this.stopping,
      sends: this.sends,
      errors: this.errors,
      stop: this.stop,
      isReceptionPaused: () => this.state.receptionPaused,
      memory: () => this.memory(),
      authorized: (row) => this.authorized(row),
      rootSource: (id) => this.rootSource(id),
      owns: (agent, ignorePause) => this.owns(agent, ignorePause),
      created: (agent) => this.created(agent),
      recoverOutputs: (sessionId, throughSeq) => this.recoverOutputs(sessionId, throughSeq)
    }
  }
  private deliveryDeps(): TaskDeliveryDeps {
    return {
      host: this.host,
      account: this.account,
      epoch: this.epoch,
      inbox: this.inbox,
      dispatch: this.dispatch,
      interactions: this.interactions,
      state: this.state,
      stop: this.stop,
      errors: this.errors,
      sends: this.sends,
      outputScans: this.outputScans,
      outputControllers: this.outputControllers,
      stoppingRoots: this.stoppingRoots,
      leaseActive: this.leaseActive,
      memory: () => this.memory(),
      rootSource: (id) => this.rootSource(id),
      owns: (agent, ignorePause) => this.owns(agent, ignorePause),
      origin: (agent, allowChild) => this.origin(agent, allowChild),
      signalFor: (taskId) => this.signalFor(taskId),
      deliver: this.deliver,
      recoverOutputs: (sessionId, throughSeq) => this.recoverOutputs(sessionId, throughSeq),
      flushOutputs: () => this.flushOutputs()
    }
  }
  matches(account: ChannelAccount): boolean {
    return !this.state.closed && !this.stop.signal.aborted && sameChannelAccount(account, this.account)
  }
  interaction(kind: 'approval' | 'question', requestInput: unknown, next: () => Promise<unknown>) {
    const request = requestInput as { agent: Agent }
    if (!this.owns(request.agent)) {
      return next()
    }
    const channel = this.memory().inspect(request.agent.id)!.binding!.channel!
    return this.interactions.request(kind, requestInput, channel.conversationId, next, {
      requesterId: channel.task!.requesterId,
      allowed: () => this.owns(request.agent)
    })
  }
  answerInteraction(input: { id: string; [key: string]: unknown }) {
    const pending = this.interactions.list().find((row) => row.id === input.id)
    if (!pending) {
      throw new ChannelError('请求已处理或取消', 409)
    }
    return this.interactions.respond(pending.chatId, input, pending.requesterId)
  }
  pause(): Promise<void> {
    return pauseFeishuTasks({
      state: this.state,
      creation: this.creation,
      inbox: this.inbox,
      opening: this.opening,
      actors: this.actors,
      memory: () => this.memory(),
      stopTask: (taskId) => this.stopTask(taskId)
    })
  }
  resumeReception(): void {
    this.state.receptionPaused = false
    this.dispatch.schedule()
    void this.flushOutputs()
  }
  /** Human retry only; never clear an ambiguous or already-admitted native input. */
  retryAdmission(): void {
    for (const id of this.dispatch.blockedIds()) {
      if (this.inbox.receipt(id)?.phase !== 'received') {
        continue
      }
      this.errors.delete(id)
      this.dispatch.retry(id)
    }
    this.errors.delete('storage')
    this.dispatch.retry()
  }
  private memory(): TaskMemoryService {
    return getTaskService<TaskMemoryService>(this.host, 'pxMemoryChannels')
  }
  /** Called only after exclusive transport ownership. Read native receipts without waking old tasks. */
  activate(): Promise<void> {
    return activateTaskRecovery(this.deliveryDeps())
  }
  private authorized(
    row: Pick<PendingChannelMessage, 'recipient'> & { event: { actorId: string; conversationId: string } }
  ): boolean {
    const c = this.current()
    const route = c && channelRoute(c, row.event.conversationId)
    const channels = getTaskService<
      { routeAvailable?: (accountId: string, chat: string) => boolean } | undefined
    >(this.host, 'pxChannels')
    const resources = getTaskService<
      { allowsChannel(roleId: string, provider: string, accountId: string): boolean } | undefined
    >(this.host, 'pxRoleResources')
    return (
      !this.stop.signal.aborted &&
      !!c?.enabled &&
      sameChannelAccount(c, this.account) &&
      route!.roleId === row.recipient.roleId &&
      route!.routeRevision === row.recipient.routeRevision &&
      channels?.routeAvailable?.(c.accountId, row.event.conversationId) !== false &&
      c.authorizedUsers.includes(row.event.actorId) &&
      resources?.allowsChannel(route!.roleId, c.provider, c.accountId) === true
    )
  }
  private rootSource(id: string): { id: string; receipt: TaskReceipt } | undefined {
    return this.inbox.firstForSession(id)
  }
  owns(agentInput: unknown, ignorePause = false): boolean {
    const agent = agentInput as { session: { id: string } } | undefined
    try {
      const info = this.memory().inspect(agent?.session.id)
      const channel = info?.binding?.channel
      const rootId = channel?.task?.rootSessionId
      if (
        !rootId ||
        channel.provider !== this.account.provider ||
        channel.accountId !== this.account.accountId ||
        channel.access !== 'public'
      ) {
        return false
      }
      if (
        !ignorePause &&
        (this.outputControllers.get(rootId)?.signal.aborted || this.inbox.outputScan(rootId).paused)
      ) {
        return false
      }
      const row = this.rootSource(rootId)
      const source = row
        ? { event: row.receipt.source, recipient: row.receipt.recipient }
        : this.prepared.get(rootId)
      if (
        !source ||
        !this.authorized(source) ||
        channel.task!.requesterId !== source.event.actorId ||
        channel.conversationId !== source.event.conversationId ||
        info?.binding?.roleId !== source.recipient.roleId
      ) {
        return false
      }
      const root = this.memory().inspect(rootId)?.binding
      return (
        root?.channel?.task?.rootSessionId === rootId &&
        root.roleId === info.binding.roleId &&
        root.channel.task.requesterId === channel.task!.requesterId
      )
    } catch {
      return false
    }
  }
  created(agentInput: unknown): void {
    const agent = agentInput as Agent
    const agents = getTaskService<TaskAgentsService>(this.host, 'agents')
    const parent = agents
      .list()
      .find(
        (candidate) =>
          candidate !== agent &&
          this.owns(candidate) &&
          isTaskAgentOwnedBy(this.host, agents, agent, candidate)
      )
    if (parent) {
      const info = this.memory().inspect(parent.id)!
      this.memory().bind(agent.id, info.binding!.roleId, info.binding!.channel!, parent.id)
    }
    const channel = this.memory().inspect(agent.id)?.binding?.channel
    if (
      channel?.provider !== this.account.provider ||
      channel.accountId !== this.account.accountId ||
      !channel.task
    ) {
      return
    }
    if (!this.owns(agent, true) && !this.stoppingRoots.has(channel.task.rootSessionId)) {
      throw new ChannelError('此渠道任务授权已失效', 403)
    }
    this.actors.set(agent.id, agent)
    installChannelTaskAudience(agent.ctx, agent)
  }
  submit(origin: TaskRequest, options: { action: 'start' | 'continue'; taskId?: string }) {
    return submitFeishuTask(
      {
        ...this.lifecycleDeps(),
        leaseActive: this.leaseActive,
        scheduleDispatch: () => this.dispatch.schedule()
      },
      origin,
      options
    )
  }
  event(sessionInput: unknown, eventInput: unknown): void {
    const session = sessionInput as { id: string }
    const event = eventInput as { type: string; seq: number }
    const agent = this.actors.get(session.id)
    if (!agent || this.stopping.has(session.id) || !this.owns(agent)) {
      return
    }
    const channel = this.memory().inspect(session.id)!.binding!.channel!
    if (
      channel.task!.rootSessionId !== session.id ||
      !['assistant/message', 'turn/end'].includes(event.type)
    ) {
      return
    }
    void this.recoverOutputs(session.id, event.seq)
      .catch((error) => this.errors.set('output-scan:' + session.id, String(error)))
      .finally(() => {
        void this.flushOutputs().catch((error) => this.errors.set(session.id, String(error)))
      })
  }
  /** Recover transport drafts from native committed output; never start an Agent or rerun its work. */
  recoverOutputs(sessionId: string, throughSeq?: number): Promise<void> {
    return recoverTaskOutputs(this.deliveryDeps(), sessionId, throughSeq)
  }
  flushOutputs(): Promise<void> {
    return flushTaskOutputs(this.deliveryDeps())
  }
  resolveReply(id: string, revision: string, decision: 'sent' | 'release'): void {
    const reply = this.inbox.pendingReply(id)
    if (!reply) {
      throw new ChannelError('回复已结算，请刷新查看', 409)
    }
    if (this.sends.has(reply.sessionId)) {
      throw new ChannelError('此任务仍在交付，请等待真实发送结束', 409)
    }
    this.inbox.resolveReply(id, revision, decision)
    void this.flushOutputs().catch((error) => this.errors.set(reply.sessionId, String(error)))
  }
  origin(agentInput: unknown, allowChild = false) {
    const agent = agentInput as Agent
    if (!this.owns(agent)) {
      throw new ChannelError('任务授权已失效', 403)
    }
    const rootId = this.memory().inspect(agent.id)!.binding!.channel!.task!.rootSessionId
    if (!allowChild && agent.id !== rootId) {
      throw new ChannelError('子智能体请将结果交给任务主会话', 403)
    }
    const source = this.rootSource(rootId)
    if (!source) {
      throw new ChannelError('任务原始请求未确认', 409)
    }
    return source
  }
  stopTask(taskId: string): Promise<void> {
    return stopFeishuTask(this.lifecycleDeps(), taskId)
  }
  signalFor(taskId: string): AbortSignal {
    const controller = this.outputControllers.get(taskId)
    return controller ? AbortSignal.any([this.stop.signal, controller.signal]) : this.stop.signal
  }
  prepareStep(agentInput: unknown, messages: Array<{ source?: { kind?: string } }>): Promise<boolean> {
    return prepareFeishuTaskStep(this.lifecycleDeps(), agentInput as Agent, messages)
  }
  disposed(agentInput: unknown): void {
    const agent = agentInput as Agent
    if (this.actors.get(agent.id) === agent) {
      this.actors.delete(agent.id)
    }
  }
  routingBusy(conversationId: string): string[] {
    return collectTaskRoutingBusy(this.lifecycleDeps(), conversationId)
  }
  async stopForRequester(taskId: string, conversationId: string, requesterId: string): Promise<void> {
    const source = typeof taskId === 'string' ? this.rootSource(taskId) : undefined
    if (
      !source ||
      source.receipt.source.conversationId !== conversationId ||
      source.receipt.source.actorId !== requesterId ||
      !this.authorized({ event: source.receipt.source, recipient: source.receipt.recipient })
    ) {
      throw new ChannelError('任务不属于当前成员和聊天，或原任务授权已变化', 403)
    }
    await this.stopTask(taskId)
  }
  refreshAuthorization(): void {
    for (const agent of this.actors.values()) {
      const channel = this.memory().inspect(agent.id)?.binding?.channel
      if (
        channel?.task?.rootSessionId !== agent.id ||
        this.stoppingRoots.has(agent.id) ||
        this.outputControllers.get(agent.id)?.signal.aborted ||
        this.owns(agent)
      ) {
        continue
      }
      void this.stopTask(agent.id).catch((error) => this.errors.set(agent.id, String(error)))
    }
    this.dispatch.schedule()
  }
  status(filter?: { conversationId: string; requesterId: string }) {
    return buildTaskStatus(this.deliveryDeps(), filter)
  }
  dispose(): Promise<void> {
    if (this.state.closed) {
      return Promise.resolve()
    }
    this.disposal ??= this.finishDispose().finally(() => {
      this.disposal = undefined
    })
    return this.disposal
  }
  private async finishDispose(): Promise<void> {
    this.stop.abort(Error('渠道任务接入已停止'))
    this.interactions.dispose()
    await this.state.recovery?.catch(() => undefined)
    await Promise.allSettled([...this.outputScans.values()])
    await this.dispatch.dispose()
    await Promise.allSettled([...this.opening.values()])
    await stopNativeTaskActors(this.host, [...this.actors.values()], this.stopping)
    const settled = await Promise.allSettled([...this.handles.values()].map((h) => h.dispose()))
    await Promise.allSettled([...this.sends.values()])
    if (settled.some((r) => r.status === 'rejected')) {
      throw new ChannelError('部分任务未完成停止', 503)
    }
    this.inbox.close()
    this.state.closed = true
  }
}
