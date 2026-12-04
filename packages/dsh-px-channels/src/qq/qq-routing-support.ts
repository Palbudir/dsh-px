import type { SessionChannel } from '../../../shared/subject-context'
import { channelFor, conversation, QqError } from './policy'
import type { QqAttentionInbox } from './attention-inbox'
import type { QqRoutingPorts } from './persona-routing'
import {
  getHostService,
  type QqAgentLike,
  type QqAgentsService,
  type QqChannelBindingRow,
  type QqPolicyRuntime,
  type QqSessionController,
  type QqSessionLike
} from './qq-types'

interface RouteChangeRequest {
  accountId?: unknown
  chatId?: unknown
  operation?: unknown
  revision?: unknown
  personaId?: unknown
  stopPending?: unknown
  transitionId?: unknown
}

function isSessionNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const err = error as { code?: unknown; name?: unknown }
  return (
    err.code === 'session/not-found' ||
    err.name === 'ApiSessionNotFound' ||
    err.name === 'SessionPersistenceNotFoundError'
  )
}

export function createQqRoutingPorts(runtime: QqPolicyRuntime, inbox: QqAttentionInbox): QqRoutingPorts {
  return {
    known: (chatId) => inbox.knownChats().includes(chatId),
    available: (personaId) =>
      runtime.personaAccountAllowed(personaId) &&
      runtime
        .memory()
        .personas()
        .some((p) => p.id === personaId),
    current: (chatId) => {
      const id = runtime.bridge?.chat?.(chatId)?.sessionId
      const personaId = id
        ? (runtime.memory().inspect(id).binding?.personaId ?? runtime.personaForChat(chatId))
        : runtime.personaForChat(chatId)
      return { personaId, ...(id ? { sessionId: id } : {}) }
    },
    busy: (chatId) => collectRouteBusyReasons(runtime, chatId),
    hasPending: (chatId) => inbox.routePendingCount(chatId) > 0,
    cancelPending: (chatId) => inbox.stopBeforeRouteChange(chatId),
    create: (chatId, personaId, sessionId) => ensureRoutedSession(runtime, chatId, personaId, sessionId),
    adopt: async (chatId, sessionId) => {
      const current = runtime.bridge?.chat?.(chatId)
      const agents = getHostService<QqAgentsService>(runtime.host, 'agents')
      const live = agents?.get(sessionId)
      if (live && current?.sessionId === sessionId && current.agent === live) {
        return
      }
      const result = await runtime.bridge?.adopt?.(chatId, sessionId)
      if (!result?.ok) {
        throw new QqError('原生 QQ 会话切换未完成，请刷新后恢复或取消', 409)
      }
    },
    reset: async (chatId) => {
      if (!runtime.bridge?.reset) {
        throw new QqError('QQ 会话重置接口不可用', 503)
      }
      await runtime.bridge.reset(chatId)
    },
    flush: async () => {
      if (!runtime.bridge?.flush) {
        throw new QqError('QQ 接续持久化接口不可用', 503)
      }
      await runtime.bridge.flush()
      if (runtime.writeProblem || runtime.recovering) {
        throw new QqError('QQ 接续记录尚未保存，人格切换保持待恢复状态', 503)
      }
    },
    retireDelivery: (chatId, sessionId) => {
      runtime.bridge?.retireDelivery?.(chatId, sessionId)
    },
    onBegin: () => {
      runtime.observer?.cancel('changed')
    }
  }
}

export function collectRouteBusyReasons(runtime: QqPolicyRuntime, chatId: string): string[] {
  const reasons: string[] = []
  const transport = runtime.bridge?.routeState?.(chatId)
  if (transport?.busy) {
    reasons.push('QQ 回合尚未结算')
  }
  if (transport?.sending) {
    reasons.push('仍有回复正在发送或等待重连')
  }
  if (runtime.interactions.list().some((row) => row.chatId === chatId)) {
    reasons.push('仍有待处理的提问或审批')
  }
  if (runtime.groupTasks.pending(chatId)) {
    reasons.push('群任务正在创建或交付')
  }
  const agents = getHostService<QqAgentsService>(runtime.host, 'agents')
  for (const row of runtime.memory().channelBindings(runtime.settings.accountId)) {
    if (row.channel.conversationId !== chatId) {
      continue
    }
    const agent = agents?.get(row.sessionId)
    if (!agent) {
      continue
    }
    if (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) {
      reasons.push('会话或排队输入尚未结束')
    }
    const goals = getHostService<{ get?(a: QqAgentLike): { phase?: string } | undefined }>(agent.ctx, 'goals')
    if (goals?.get?.(agent)?.phase === 'active') {
      reasons.push('持续目标仍处于活动状态')
    }
    const jobs = getHostService<{ list?(id?: string): Array<{ status: string }> | undefined }>(
      agent.ctx,
      'jobs'
    )
    if (jobs?.list?.(agent.id)?.some((job) => ['running', 'stopping'].includes(job.status))) {
      reasons.push('后台作业尚未结束')
    }
  }
  return [...new Set(reasons)]
}

export function buildRoutingSnapshot(runtime: QqPolicyRuntime) {
  const state = runtime.routes?.snapshot()
  const bridge = runtime.bridge
  const bindings = new Map<string, QqChannelBindingRow>(
    runtime
      .memory()
      .channelBindings(runtime.settings.accountId)
      .map((row): [string, QqChannelBindingRow] => [row.sessionId, row])
  )
  const items = runtime.inbox?.summaries(50).items ?? []
  const currentEntries = items.map((row) => {
    const activeSessionId = bridge?.chat?.(row.chatId)?.sessionId
    const boundPersona = activeSessionId ? bindings.get(activeSessionId)?.personaId : undefined
    return [
      row.chatId,
      {
        personaId: state?.chats[row.chatId]?.personaId ?? boundPersona ?? runtime.settings.personaId,
        pendingInputs: runtime.inbox!.routePendingCount(row.chatId)
      }
    ] as const
  })
  return {
    available: !!(
      runtime.routes &&
      runtime.memory().capabilities?.conversationMemoryIsolation === 1 &&
      bridge?.routeState &&
      bridge?.retireDelivery &&
      bridge?.adopt &&
      bridge?.flush
    ),
    state,
    current: Object.fromEntries(currentEntries)
  }
}

export async function executePersonaRouteChange(runtime: QqPolicyRuntime, rawInput: unknown): Promise<void> {
  runtime.assertActive()
  if (runtime.memory().capabilities?.conversationMemoryIsolation !== 1) {
    throw new QqError('记忆组件缺少多人格交流隔离能力，请更新配套 Pack 后再切换', 409)
  }
  const bridge = runtime.bridge
  if (
    !runtime.routing ||
    !bridge?.routeState ||
    !bridge?.retireDelivery ||
    !bridge?.adopt ||
    !bridge?.flush
  ) {
    throw new QqError('配套 QQ 成员未提供人格路由接口，请更新后重试', 409)
  }
  const input = (rawInput ?? {}) as RouteChangeRequest
  if (input.accountId !== runtime.settings.accountId) {
    throw new QqError('QQ 账号已变化，请刷新', 409)
  }
  const chatId = input.chatId as string
  const before = runtime.routes!.revision(chatId)
  try {
    if (input.operation === 'change') {
      await runtime.routing.change({
        chatId,
        revision: input.revision as number,
        personaId: input.personaId as string,
        stopPending: input.stopPending as boolean
      })
    } else if (input.operation === 'retry' || input.operation === 'abort') {
      await runtime.routing.recover(chatId, input.transitionId as string, input.operation)
    } else {
      throw new QqError('人格路由操作无效')
    }
  } finally {
    if (runtime.routes!.revision(chatId) !== before) {
      runtime.attention.releaseChat(chatId)
    }
    runtime.inbox?.retryNotifications()
    runtime.dispatch?.schedule()
    runtime.observer?.schedule()
  }
}

export function readPersonaRouteStatus(runtime: QqPolicyRuntime, chatId: string) {
  if (runtime.disposed) {
    throw new QqError('QQ 接入已停止', 409)
  }
  if (!runtime.inbox || !runtime.routes || !runtime.inbox.knownChats().includes(chatId)) {
    throw new QqError('此聊天尚未被当前账号识别', 404)
  }
  const personaId = runtime.personaForChat(chatId)
  return {
    accountId: runtime.settings.accountId,
    chatId,
    revision: runtime.routes.snapshot().revision,
    route: runtime.routes.route(chatId) ?? null,
    personaId,
    pendingInputs: runtime.inbox.routePendingCount(chatId),
    persistenceBlocked: runtime.writeProblem || runtime.recovering,
    accountAllowed: runtime.personaAccountAllowed(personaId),
    busy: collectRouteBusyReasons(runtime, chatId)
  }
}

export async function ensureRoutedSession(
  runtime: QqPolicyRuntime,
  chatId: string,
  personaId: string,
  sessionId: string
): Promise<void> {
  if (!runtime.personaAccountAllowed(personaId)) {
    throw new QqError('目标人格未获准使用此 QQ 账号', 403)
  }
  const memory = runtime.memory()
  const existing = memory.inspect(sessionId).binding
  const expected = channelFor(runtime.settings, chatId)
  if (
    existing &&
    (existing.personaId !== personaId ||
      existing.channel?.accountId !== expected.accountId ||
      existing.channel?.conversationId !== chatId ||
      existing.channel?.access !== expected.access ||
      existing.channel?.task)
  ) {
    throw new QqError('目标会话的人格或资料受众不匹配，未切换', 409)
  }
  const controller = getHostService<QqSessionController>(runtime.host, 'sessionController')
  if (!controller?.create || !controller?.inspect) {
    throw new QqError('原生会话服务不可用', 503)
  }
  if (existing) {
    try {
      await controller.inspect(sessionId)
      return
    } catch (error) {
      if (!isSessionNotFoundError(error)) {
        throw error
      }
    }
  }
  memory.bind(sessionId, personaId, expected)
  const agentPreset = runtime.preset(chatId)
  await controller.create({
    sessionId,
    cwd: runtime.workspace(chatId),
    ...(agentPreset ? { agentPreset } : {})
  })
  memory.bind(sessionId, personaId, existing?.channel ?? expected)
}

export function isRoutedSessionAllowed(runtime: QqPolicyRuntime, sessionId: string, chatId: string): boolean {
  const route = runtime.routes?.route(chatId)
  const currentPersona = runtime.personaForChat(chatId)
  if (!runtime.personaAccountAllowed(currentPersona)) {
    return false
  }
  if (!route && !runtime.bridge?.routeState) {
    return !runtime.routing?.blocked(chatId)
  }
  const binding = runtime.memory().inspect(sessionId).binding
  return (
    !runtime.routing?.blocked(chatId) &&
    binding?.personaId === (route?.personaId ?? currentPersona) &&
    (!!binding.channel?.task || runtime.bridge?.chat?.(chatId)?.sessionId === sessionId)
  )
}

export function prepareQqSession(runtime: QqPolicyRuntime, sessionId: string, chatId: string): void {
  runtime.assertActive()
  const expected = channelFor(runtime.settings, chatId)
  const memory = runtime.memory()
  const existing = memory.inspect(sessionId).binding
  const route = runtime.routes?.route(chatId)
  const targetPersona =
    route?.pending?.targetSessionId === sessionId ? route.pending.targetPersonaId : route?.personaId
  if (existing) {
    const channel: SessionChannel | undefined = existing.channel
    if (
      !channel ||
      channel.provider !== 'qq' ||
      channel.accountId !== expected.accountId ||
      channel.conversationId !== chatId ||
      channel.access !== expected.access
    ) {
      throw new QqError('会话的 QQ 身份或授权已变化，需要新建会话', 409)
    }
    if (targetPersona && existing.personaId !== targetPersona) {
      throw new QqError('这个 QQ 会话属于另一人格，请从 QQ 设置切换负责人格', 409)
    }
    memory.bind(sessionId, existing.personaId, channel)
  } else {
    memory.bind(sessionId, targetPersona ?? runtime.settings.personaId, expected)
  }
}

export function labelQqSession(
  runtime: QqPolicyRuntime,
  rawAgent: unknown,
  chatId: string,
  nickname: string
): void {
  const target = rawAgent as QqAgentLike
  const titles = getHostService<{
    get(session: QqSessionLike): unknown
    rename(session: QqSessionLike, title: string): void
  }>(runtime.host, 'sessionTitle')
  if (!titles) {
    return
  }
  try {
    if (titles.get(target.session)) {
      return
    }
    const chat = conversation(chatId)
    const label = String(nickname ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 40)
    const title =
      chat.kind === 'group' ? 'QQ 群 ' + chat.peer : 'QQ 私聊 ' + chat.peer + (label ? ' · ' + label : '')
    titles.rename(target.session, title)
  } catch {
    getHostService<{ warn?(msg: string): void }>(runtime.host, 'logger')?.warn?.(
      'QQ 会话名称暂未更新；原生会话与消息保留。'
    )
  }
}

export async function borrowQqAgent(
  runtime: QqPolicyRuntime,
  rawAgent: unknown,
  setup: (ctx: unknown) => void
): Promise<{ agent: unknown; dispose(): Promise<void> }> {
  runtime.assertActive()
  const agent = rawAgent as QqAgentLike
  const binding = runtime.memory().inspect(agent.session.id).binding
  if (binding?.channel?.provider !== 'qq' || binding.channel.accountId !== runtime.settings.accountId) {
    throw new QqError('不能接管其他渠道的会话', 403)
  }
  const presets = getHostService<{ composedPreset(ctx: unknown): string | undefined }>(
    runtime.host,
    'agentPresets'
  )
  if (binding.channel.access === 'public' && presets?.composedPreset(agent.ctx) !== 'px-qq-public') {
    throw new QqError('目标公共会话未使用配套权限预设，请新建会话', 409)
  }
  const overlay = agent.ctx.plugin!({
    name: 'px-qq-session-overlay',
    inject: ['tools', 'systemPrompt'],
    apply: setup
  })
  await overlay
  return {
    agent,
    dispose: async () => {
      await overlay.dispose()
    }
  }
}

export async function selectQqModel(
  runtime: QqPolicyRuntime,
  rawAgent: unknown,
  route: unknown
): Promise<void> {
  runtime.assertActive()
  const agent = rawAgent as QqAgentLike
  const policy = getHostService<{ select?(agent: QqAgentLike, route: unknown): Promise<void> }>(
    runtime.host,
    'pxContextPolicy'
  )
  if (!policy?.select) {
    throw new QqError('模型分档校验不可用，请检查配套 Pack', 503)
  }
  const controller = getHostService<QqSessionController>(runtime.host, 'sessionController')
  if (typeof controller?.selectModelForSession !== 'function') {
    throw new QqError('此客户端尚不支持仅切换 QQ 会话模型，请先更新客户端；全局默认模型未改变', 409)
  }
  await policy.select(agent, route)
  await controller.selectModelForSession({
    sessionId: agent.session.id,
    ...((route ?? {}) as Record<string, unknown>)
  })
}
