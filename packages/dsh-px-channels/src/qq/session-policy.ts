import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { nativeModelSelection, type NativeModelSelectionRef } from '../core/native-model-selection'
import type { SessionChannel } from '../../../shared/subject-context'
import { channelFor, taskRequester, QqError, type QqSettings } from './policy'
import { QqReceipts } from './receipts'
import { QqInteractions } from './interactions'
import { QqGroupTasks } from './group-tasks'
import type { GroupTaskPorts } from './group-task-audience'
import { QqConversation } from './conversation'
import { parseAttention, type QqAttentionSettings } from './attention'
import { QqRoleAttention } from './role-attention'
import { QqAttentionInbox } from './attention-inbox'
import { QqAttentionDispatch } from './attention-dispatch'
import { QqAttentionObserver } from './attention-observer'
import { QqRoleRoutes } from './role-routes'
import { QqRoleRouting } from './role-routing'
import {
  getHostService,
  type BridgePort,
  type Caller,
  type DeliveryContext,
  type QqAgentLike,
  type QqConnectionClient,
  type QqHostContext,
  type QqMemoryService,
  type QqPolicyRuntime,
  type QqToolExec
} from './qq-types'
import * as routingSupport from './qq-routing-support'
import * as attentionSupport from './qq-attention-support'
import * as admissionSupport from './qq-admission-support'
import * as commandsSupport from './qq-commands-support'
import * as delegationSupport from './qq-delegation-support'

/** A scoped adapter around native Agent, tool visibility, permissions and memory contracts. */
export class QqSessionPolicy {
  private readonly rt: QqPolicyRuntime
  private cleanup?: Promise<void>

  get groupTasks(): QqGroupTasks {
    return this.rt.groupTasks
  }

  constructor(
    host: unknown,
    readonly settings: QqSettings,
    receipts: QqReceipts,
    inbox?: QqAttentionInbox
  ) {
    const defaultAttention = parseAttention(settings.attention)
    const attention = new QqRoleAttention(
      inbox?.preferences(defaultAttention).settings ?? defaultAttention,
      settings.roleId
    )
    const rt: QqPolicyRuntime = {
      host: (host ?? {}) as QqHostContext,
      settings,
      receipts,
      inbox,
      attention,
      interactions: new QqInteractions(async (chatId, text) => {
        if (!rt.bridge || rt.disposed) {
          throw new QqError('QQ 连接已关闭', 409)
        }
        return rt.bridge.send(chatId, text)
      }),
      groupTasks: new QqGroupTasks(
        (host ?? {}) as QqHostContext,
        settings,
        () => rt.bridge as unknown as GroupTaskPorts,
        (id) => this.canRunGroupTask(id),
        () => {
          rt.deliveryProblem = true
        },
        (chatId) => this.roleForChat(chatId)
      ),
      conversationTools: new QqConversation((action, params, signal) =>
        delegationSupport.callQqConversation(rt, action, params, signal)
      ),
      caller: new AsyncLocalStorage<Caller>(),
      toolCall: new AsyncLocalStorage<QqToolExec>(),
      delivery: new AsyncLocalStorage<DeliveryContext>(),
      replyDecisions: new Set<string>(),
      capacityNotices: new Map<string, number>(),
      chatAdmissionEpoch: new Map<string, number>(),
      disposed: false,
      writeProblem: false,
      recovering: false,
      recoveryFailed: false,
      deliveryProblem: false,
      generation: 0,
      admissionEpoch: 0,
      labelsRefreshedAt: 0,
      ready: Promise.resolve(false),
      connectionState: { state: 'connecting', message: '正在连接本机 QQ 桥' },
      memory: () => {
        const service = getHostService<QqMemoryService>(rt.host, 'pxMemoryChannels')
        if (service?.version !== 1) {
          throw new QqError('当前 Pack 缺少配套的 QQ 角色与权限接口', 503)
        }
        return service
      },
      assertActive: () => {
        if (rt.disposed) {
          throw new QqError('QQ 连接已停止，请重新发送请求', 409)
        }
        if (rt.writeProblem || rt.recovering) {
          throw new QqError('QQ 接续存储未就绪，未受理新的请求', 503)
        }
      },
      assertInputCurrent: (caller) => {
        if (
          caller.epoch !== rt.admissionEpoch ||
          caller.chatEpoch !== (rt.chatAdmissionEpoch.get(caller.chatId) ?? 0)
        ) {
          throw new QqError('这条请求已被停止，未继续投递。需要继续时请重新发送。', 409)
        }
      },
      inputEpoch: (chatId) => ({
        epoch: rt.admissionEpoch,
        chatEpoch: rt.chatAdmissionEpoch.get(chatId) ?? 0
      }),
      roleForChat: (chatId) => this.roleForChat(chatId),
      roleAccountAllowed: (roleId) => {
        const resources = getHostService<{
          allowsChannel(roleId: string, provider: string, accountId: string): boolean
        }>(rt.host, 'pxRoleResources')
        return !resources || resources.allowsChannel(roleId, 'qq', settings.accountId) === true
      },
      routedSessionAllowed: (sessionId, chatId) =>
        routingSupport.isRoutedSessionAllowed(rt, sessionId, chatId),
      isOwnerSession: (sessionId) => this.isOwnerSession(sessionId),
      canRunGroupTask: (sessionId) => this.canRunGroupTask(sessionId),
      isExecutionSession: (sessionId) => this.isExecutionSession(sessionId),
      chatForSession: (sessionId) => this.chatForSession(sessionId),
      prepareSession: (sessionId, chatId) => this.prepareSession(sessionId, chatId),
      beforeConnectionCall: (action, params, chatId) => this.beforeConnectionCall(action, params, chatId),
      explicitReplies: (sessionId) => this.explicitReplies(sessionId),
      workspace: (chatId) => this.workspace(chatId),
      preset: (chatId) => this.preset(chatId),
      defaultModel: (fallback) => this.defaultModel(fallback),
      modelSelection: (sessionId, fallback) => this.modelSelection(sessionId, fallback),
      persistenceError: (error) => this.persistenceError(error),
      cancelInbox: (chatId, exceptMessageId) => {
        try {
          rt.inbox?.cancelPending(chatId, exceptMessageId)
        } catch (error) {
          rt.attentionProblem = '未能保存停止标记，QQ 新投递已暂停；原生任务仍会停止。'
          this.persistenceError(error)
        }
      },
      admitEvent: (event, next, item, ambient, receivedEpoch) =>
        admissionSupport.admitQqEvent(rt, event, next, item, ambient, receivedEpoch),
      flushAdmission: (admission) => admissionSupport.flushSessionAdmission(rt, admission),
      transfer: (key, sender, text, signal, chatId, caller) =>
        delegationSupport.transferAuthorizedTask(rt, key, sender, text, signal, chatId, caller),
      refreshStatus: (connected) => this.connectionStatus(connected)
    }
    this.rt = rt
    if (inbox) {
      rt.routes = new QqRoleRoutes({
        read: () => inbox.roleRoutes(),
        write: (revision, next) => inbox.saveRoleRoutes(revision, next)
      })
      if (
        Object.keys(rt.routes.snapshot().chats).length &&
        rt.memory().capabilities?.conversationMemoryIsolation !== 1
      ) {
        throw new QqError('已有多角色 QQ 路由，但记忆组件缺少交流隔离能力；请启用配套新版 Pack', 409)
      }
      rt.routing = new QqRoleRouting(rt.routes, routingSupport.createQqRoutingPorts(rt, inbox))
      // Preview attempts are not read receipts. A new activation can reconsider still-unprocessed notices.
      inbox.retryNotifications()
      rt.dispatch = new QqAttentionDispatch(
        inbox,
        () => rt.attention.effective(),
        attentionSupport.createQqDispatchPorts(rt)
      )
      rt.observer = new QqAttentionObserver(attentionSupport.createQqObserverOptions(rt, inbox))
    }
  }

  attach(bridge: BridgePort): void {
    if (
      Object.keys(this.rt.routes?.snapshot().chats ?? {}).length &&
      (!bridge.routeState || !bridge.retireDelivery)
    ) {
      throw new QqError('已有多角色路由，需要配套的 QQ 传输与交付接口；未降级为旧发送方式', 409)
    }
    this.rt.bridge = bridge
  }

  bindConnection(connection: QqConnectionClient): void {
    this.rt.connection = connection
  }
  connectionStatus(connected: boolean): void {
    commandsSupport.updateQqConnectionStatus(this.rt, connected)
  }
  snapshot() {
    return commandsSupport.buildQqConnectionSnapshot(this.rt)
  }
  attentionSnapshot() {
    return attentionSupport.buildAttentionSnapshot(this.rt)
  }
  routingSnapshot() {
    return routingSupport.buildRoutingSnapshot(this.rt)
  }
  changeRoleRoute(input: unknown): Promise<void> {
    return routingSupport.executeRoleRouteChange(this.rt, input)
  }
  roleRouteStatus(chatId: string) {
    return routingSupport.readRoleRouteStatus(this.rt, chatId)
  }
  withDelivery<T>(chatId: string, sessionId: string | undefined, work: () => Promise<T>): Promise<T> {
    return admissionSupport.withQqDelivery(this.rt, chatId, sessionId, work)
  }
  systemNotice<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    return admissionSupport.runQqSystemNotice(this.rt, chatId, work)
  }
  attentionPage(offset: number) {
    return attentionSupport.readQqAttentionPage(this.rt, offset)
  }
  saveAttention(revision: number, value: QqAttentionSettings): void {
    attentionSupport.saveQqAttention(this.rt, revision, value)
  }
  attentionObserverAction(action: 'stop' | 'retry'): void {
    attentionSupport.runQqAttentionObserverAction(this.rt, action)
  }
  notificationContext(agent: unknown): string {
    return attentionSupport.formatNotificationContext(this.rt, agent)
  }
  attentionAction(args: unknown, exec: unknown): Promise<unknown> {
    return attentionSupport.executeAttentionAction(this.rt, args, exec)
  }
  persistenceError(_error: unknown): void {
    commandsSupport.handleQqPersistenceError(this.rt)
  }
  retryPersistence(): Promise<void> {
    return commandsSupport.retryQqPersistence(this.rt)
  }
  sendTest(): Promise<void> {
    return commandsSupport.sendQqTestMessage(this.rt)
  }
  dispose(): Promise<void> {
    return (this.cleanup ??= attentionSupport.disposeQqRuntime(this.rt))
  }
  pendingInteractions() {
    return this.rt.interactions.list()
  }
  cancelPendingInputs(): void {
    this.rt.admissionEpoch++
    this.rt.observer?.cancel()
    this.rt.cancelInbox()
    this.rt.groupTasks.cancelAdmissions()
  }
  runTool(exec: unknown, next: () => Promise<unknown>): Promise<unknown> {
    return admissionSupport.runQqToolScoped(this.rt, exec, next)
  }
  beforeConnectionCall(action?: string, rawParams?: unknown, chatId?: string): void {
    admissionSupport.guardQqConnectionCall(
      this.rt,
      (id) => delegationSupport.getQqConversationBinding(this.rt, id).conversationId,
      action,
      rawParams,
      chatId
    )
  }
  connectionSignal(): AbortSignal | undefined {
    return this.rt.toolCall.getStore()?.signal
  }
  answerInteraction(input: unknown): string {
    return commandsSupport.answerQqInteraction(this.rt, input)
  }
  interaction(
    kind: 'approval' | 'question',
    request: unknown,
    next: () => Promise<unknown>
  ): Promise<unknown> {
    return commandsSupport.routeQqInteraction(this.rt, kind, request, next)
  }
  receive(event: unknown, next: () => Promise<void>): Promise<void> {
    return admissionSupport.receiveQqInbound(this.rt, event, next)
  }
  source(chatId: string): unknown {
    return admissionSupport.buildQqMessageSource(this.rt, chatId)
  }
  dispatchMessage(agent: unknown, message: unknown): void {
    const target = agent as QqAgentLike
    if (this.rt.caller.getStore()?.ambient) {
      target.inject(message)
    } else {
      target.followup(message)
    }
  }
  isAmbientInput(): boolean {
    return this.rt.caller.getStore()?.ambient === true
  }
  admitted(chatId: string, sessionId: string, messageId: string): void {
    const caller = this.rt.caller.getStore()
    if (caller?.chatId === chatId) {
      caller.admission = { sessionId, messageId }
    }
  }
  prepareSession(sessionId: string, chatId: string): void {
    routingSupport.prepareQqSession(this.rt, sessionId, chatId)
  }
  labelSession(agent: unknown, chatId: string, nickname: string): void {
    routingSupport.labelQqSession(this.rt, agent, chatId, nickname)
  }
  preset(chatId: string): string | undefined {
    return channelFor(this.settings, chatId).access === 'public' ? 'px-qq-public' : undefined
  }
  isOwnerSession(sessionId: string | undefined): boolean {
    return delegationSupport.isQqOwnerSession(this.rt, sessionId)
  }
  canRunGroupTask(sessionId: string | undefined): boolean {
    return delegationSupport.canRunQqGroupTask(this.rt, sessionId)
  }
  isExecutionSession(sessionId: string | undefined): boolean {
    return this.isOwnerSession(sessionId) || this.canRunGroupTask(sessionId)
  }
  conversationAction(tool: string, args: unknown, exec: unknown): Promise<unknown> {
    return delegationSupport.executeQqConversationAction(this.rt, tool, args, exec)
  }
  chatForSession(sessionId: string): string | undefined {
    return this.isExecutionSession(sessionId)
      ? this.rt.memory().inspect(sessionId).binding?.channel?.conversationId
      : undefined
  }
  workspace(chatId: string): string {
    const path = channelFor(this.settings, chatId).workspace ?? this.settings.workspace
    mkdirSync(path, { recursive: true })
    return path
  }
  isManagedWorkspace(path: string): boolean {
    if (!isAbsolute(path) || !isAbsolute(this.settings.workspace)) {
      return false
    }
    const child = relative(this.settings.workspace, path).replaceAll('\\', '/')
    return new RegExp('^(groups|visitors)/' + this.settings.accountId + '/[1-9]\\d{4,19}$').test(child)
  }
  created(agent: unknown): void {
    delegationSupport.handleQqAgentCreated(this.rt, agent)
  }
  event(session: unknown, event: unknown): void {
    admissionSupport.handleQqSessionEvent(this.rt, session, event)
  }
  explicitReplies(sessionId: string): boolean {
    return delegationSupport.hasQqExplicitReplies(this.rt, sessionId)
  }
  borrow(
    agent: unknown,
    setup: (ctx: unknown) => void
  ): Promise<{ agent: unknown; dispose(): Promise<void> }> {
    return routingSupport.borrowQqAgent(this.rt, agent, setup)
  }
  selectModel(agent: unknown, route: unknown): Promise<void> {
    return routingSupport.selectQqModel(this.rt, agent, route)
  }
  modelSelection(sessionId: string, fallback: unknown): NativeModelSelectionRef {
    return nativeModelSelection(
      this.rt.host,
      sessionId,
      fallback as Parameters<typeof nativeModelSelection>[2]
    )
  }
  defaultModel(fallback: unknown): unknown {
    return this.settings.model ? { ...this.settings.model } : fallback
  }
  command(chatId: string, raw: string, sender: string): Promise<boolean> {
    return commandsSupport.executeQqCommand(this.rt, chatId, raw, sender)
  }
  installScope(ctx: unknown, sessionId: string, chatId: string): boolean {
    return delegationSupport.installQqSessionScope(this.rt, ctx, sessionId, chatId)
  }
  roleForChat(chatId: string): string {
    const route = this.rt.routes?.route(chatId)
    if (route) {
      return route.roleId
    }
    const id = this.rt.bridge?.chat?.(chatId)?.sessionId
    return (id && this.rt.memory().inspect(id).binding?.roleId) || this.settings.roleId
  }
  canDelegate(
    rawExec: unknown,
    channel: SessionChannel,
    requestMessageId: unknown = (rawExec as QqToolExec | undefined)?.arguments?.requestMessageId
  ): boolean {
    const exec = rawExec as QqToolExec | undefined
    const sessionId = exec?.agent?.session.id
    return (
      !this.rt.disposed &&
      !this.rt.writeProblem &&
      !this.rt.recovering &&
      this.rt.connectionState.state === 'online' &&
      !!sessionId &&
      routingSupport.isRoutedSessionAllowed(this.rt, sessionId, channel.conversationId) &&
      !!taskRequester(this.settings, channel, exec?.agent?.session.snapshotEvents() ?? [], requestMessageId)
    )
  }
  authority(agent: unknown, pending: unknown[]): string | undefined {
    return delegationSupport.buildTurnAuthority(this.rt, agent, pending)
  }
  delegate(
    rawExec: unknown,
    channel: SessionChannel,
    requestMessageId: unknown = (rawExec as QqToolExec | undefined)?.arguments?.requestMessageId
  ): Promise<unknown> {
    if (!this.canDelegate(rawExec, channel, requestMessageId)) {
      throw new QqError('当前轮没有任务授权，未投递任务', 403)
    }
    return delegationSupport.executeTaskDelegation(this.rt, rawExec, channel, requestMessageId)
  }
  proactivePrivateTargets(roleId: string): string[] {
    if (this.rt.disposed || !this.rt.roleAccountAllowed(roleId)) {
      return []
    }
    return this.settings.authorizedUsers
      .map((uid) => `private:${uid}`)
      .filter((chatId) => this.roleForChat(chatId) === roleId)
  }
  async deliverProactiveReport(
    roleId: string,
    conversationId: string,
    text: string
  ): Promise<{ delivered: boolean; detail: string }> {
    if (this.rt.disposed || !this.rt.bridge || this.rt.connectionState.state !== 'online') {
      return { delivered: false, detail: '本机 QQ 桥当前未在线' }
    }
    if (!this.proactivePrivateTargets(roleId).includes(conversationId)) {
      return { delivered: false, detail: '该 QQ 私聊未获该角色主动汇报授权' }
    }
    await this.rt.bridge.send(conversationId, text)
    return { delivered: true, detail: `已发送至 QQ 私聊 ${conversationId}` }
  }
}
