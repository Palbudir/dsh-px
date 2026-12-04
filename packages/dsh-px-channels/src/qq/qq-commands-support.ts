import { randomUUID } from 'node:crypto'
import { channelFor, QqError } from './policy'
import { receiptKey } from './receipts'
import {
  getHostService,
  type BridgePort,
  type QqAgentLike,
  type QqPolicyRuntime,
  type QqSessionController
} from './qq-types'

async function tryAnswerPlainQuestion(
  runtime: QqPolicyRuntime,
  bridge: BridgePort,
  chatId: string,
  text: string,
  sender: string
): Promise<boolean> {
  if (!runtime.caller.getStore()?.directText || !runtime.settings.authorizedUsers.includes(sender)) {
    return false
  }
  if (chatId.startsWith('group:')) {
    const pending = runtime.interactions
      .list()
      .filter(
        (p) =>
          p.chatId === chatId &&
          runtime.memory().inspect(p.sessionId).binding?.channel?.task?.requesterId === sender &&
          runtime.canRunGroupTask(p.sessionId)
      )
    const sessions = [...new Set(pending.map((p) => p.sessionId))]
    if (sessions.length === 1) {
      const answer = runtime.interactions.answerPlain(chatId, sessions[0], text)
      if (answer !== undefined) {
        await bridge.send(chatId, answer)
        return true
      }
    }
  }
  const current = bridge.chat?.(chatId)
  if (
    channelFor(runtime.settings, chatId).access === 'owner' &&
    current &&
    runtime.isOwnerSession(current.sessionId)
  ) {
    const answer = runtime.interactions.answerPlain(chatId, current.sessionId, text)
    if (answer !== undefined) {
      await bridge.send(chatId, answer)
      return true
    }
  }
  return false
}

async function handleInteractionCommand(
  runtime: QqPolicyRuntime,
  bridge: BridgePort,
  chatId: string,
  command: string,
  args: string,
  sender: string,
  owner: boolean
): Promise<boolean> {
  if (!owner) {
    await bridge.send(chatId, '确认和回答只接受已授权成员操作。')
    return true
  }
  const answerMatch = command === 'answer' ? /^(Q[a-f0-9]{10})\s+([1-9]\d*)\s+([\s\S]+)$/.exec(args) : null
  const input =
    command === 'answer'
      ? { id: answerMatch?.[1] ?? '', question: Number(answerMatch?.[2]), answer: answerMatch?.[3] }
      : { id: args, decision: command === 'approve' ? ('allowed-once' as const) : ('rejected' as const) }
  const pending = runtime.interactions.list().find((p) => p.id === input.id && p.chatId === chatId)
  const audience = pending ? runtime.memory().inspect(pending.sessionId).binding?.channel : undefined
  if (
    !pending ||
    !runtime.isExecutionSession(pending.sessionId) ||
    (audience?.task && audience.task.requesterId !== sender)
  ) {
    throw new QqError('此请求已失效或不属于你的授权任务', 403)
  }
  await bridge.send(chatId, runtime.interactions.respond(chatId, input))
  return true
}

async function handleContinueCommand(
  runtime: QqPolicyRuntime,
  bridge: BridgePort,
  chatId: string,
  args: string
): Promise<boolean> {
  const controller = getHostService<QqSessionController>(runtime.host, 'sessionController')
  if (typeof controller?.selectModelForSession !== 'function') {
    throw new QqError('请先更新客户端以使用 QQ 模型接续；原会话与默认模型均未改变', 409)
  }
  const parts = args.split(/\s+/)
  const provider = parts[0]
  const model = parts[1]
  const extra = parts[2]
  const chat = bridge.chat?.(chatId)
  if (!provider || !model || extra || !chat) {
    await bridge.send(chatId, '用法：/continue 提供商ID 模型ID。先在本会话完成至少一轮交流。')
    return true
  }
  if (chat.agent.status === 'running') {
    throw new QqError('请先等待当前任务结束，或用 /stop 停止后再接续', 409)
  }
  const llm = getHostService<{ resolveModelInfo(p: string, m: string): Promise<unknown> }>(
    runtime.host,
    'llm'
  )
  await llm!.resolveModelInfo(provider, model)
  const persona = runtime.memory().inspect(chat.sessionId).persona
  const sessionId = await runtime.memory().continue(chat.sessionId, {
    requestId: randomUUID(),
    personaId: persona!.id,
    handoff: true
  })
  runtime.assertActive()
  await controller.selectModelForSession({ sessionId, provider, model })
  runtime.assertActive()
  const adopted = await bridge.adopt?.(chatId, sessionId)
  if (!adopted?.ok) {
    throw new QqError('接续会话已保存但尚未绑定 QQ，请在客户端查看，未发送新消息', 409)
  }
  await bridge.send(
    chatId,
    '已新建接续会话并选择 ' + provider + '/' + model + '。原会话保留，接下来可继续发送消息。'
  )
  return true
}

export async function executeQqCommand(
  runtime: QqPolicyRuntime,
  chatId: string,
  raw: string,
  sender: string
): Promise<boolean> {
  runtime.assertActive()
  const bridge = runtime.bridge
  if (!bridge) {
    return false
  }
  const text = raw.replace(new RegExp('^@' + runtime.settings.accountId + '\\s*'), '').trim()
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(text)
  if (!match) {
    return tryAnswerPlainQuestion(runtime, bridge, chatId, text, sender)
  }
  const command = match[1].toLowerCase()
  const args = (match[2] ?? '').trim()
  const owner = runtime.settings.authorizedUsers.includes(sender)
  const channel = channelFor(runtime.settings, chatId)
  if (command === 'stop' && owner) {
    runtime.chatAdmissionEpoch.set(chatId, (runtime.chatAdmissionEpoch.get(chatId) ?? 0) + 1)
    runtime.cancelInbox(chatId, runtime.caller.getStore()?.messageId)
  }
  if (['approve', 'reject', 'answer'].includes(command)) {
    return handleInteractionCommand(runtime, bridge, chatId, command, args, sender, owner)
  }
  if (command === 'model' && /(?:^|\s)--default(?:\s|$)/.test(args)) {
    await bridge.send(
      chatId,
      'QQ 命令不会修改 DSH 的全局默认模型。请在“设置 → QQ 账号”选择 QQ 默认模型；当前配置未改变。'
    )
    return true
  }
  if (command === 'help') {
    const controller = getHostService<QqSessionController>(runtime.host, 'sessionController')
    const modelHelp =
      typeof controller?.selectModelForSession === 'function'
        ? '/model 选择同档模型、/continue 提供商 模型 新建接续会话、'
        : '本会话模型切换需要更新配套客户端；'
    await bridge.send(
      chatId,
      '可以私聊或在群里 @ 我。普通交流只使用公开介绍、当前聊天和共享知识。\n' +
        '获授权成员可在私聊安排任务，或在群里使用 /task 内容；任务结果留在发起的聊天。群任务只使用本群和共享资料，私有资料需明确分享。\n' +
        '群内 @ 后可用 /task 继续任务、/newtask 新建任务会话、/status 看群任务、/stop 停止；原生问题和审批也在原群处理。\n' +
        '负责人私聊命令：/new 新会话、/stop 停止、' +
        modelHelp +
        '/status 查看状态。\n' +
        '单个问题可以直接回复选项或文字；工具审批或多个问题按 /approve、/reject、/answer 编号操作。普通“好的”不会被当成工具审批。'
    )
    return true
  }
  if (command === 'task') {
    if (!owner) {
      await bridge.send(chatId, '你可以与我交流；本机任务和私有资料仅向已授权成员提供。')
    } else if (!args) {
      await bridge.send(chatId, '用法：/task 要完成的事情。结果留在当前聊天；群任务不会自动读取私有资料。')
    } else {
      const caller = runtime.caller.getStore()
      if (!caller || caller.senderId !== sender || caller.chatId !== chatId) {
        throw new QqError('缺少原始 QQ 请求身份', 403)
      }
      const key = receiptKey('direct-task', [runtime.settings.accountId, chatId, caller.messageId])
      await runtime.transfer(key, sender, args, new AbortController().signal, chatId, caller)
      await bridge.send(chatId, '已交给本聊天的原生任务会话，结果留在这里。用 /stop 停止；重复投递不会重跑。')
    }
    return true
  }
  if (channel.access === 'public') {
    if (command === 'newtask' && owner && chatId.startsWith('group:')) {
      await runtime.groupTasks.newSession(chatId, sender)
      await bridge.send(
        chatId,
        '已新建你的群任务会话，采用当前默认人格与模型。旧记录保留；用 /task 发送新要求。'
      )
      return true
    }
    if (command === 'stop' && owner && chatId.startsWith('group:')) {
      await runtime.groupTasks.stop(chatId)
      await bridge.send(chatId, '已请求停止本群的任务和排队请求。')
      return false
    }
    if (command === 'status') {
      await bridge.send(
        chatId,
        owner && chatId.startsWith('group:')
          ? runtime.groupTasks.status(chatId)
          : '当前为公共交流会话；本机任务需由授权成员发起。'
      )
    } else if (['new', 'stop'].includes(command) && owner) {
      return false
    } else {
      await bridge.send(
        chatId,
        owner
          ? '请在与你的私聊中使用此管理命令；群聊不会显示私有工作区或任务信息。'
          : '此管理命令仅向已授权成员提供；普通交流可以直接发送。'
      )
    }
    return true
  }
  if (command === 'continue') {
    return handleContinueCommand(runtime, bridge, chatId, args)
  }
  return false
}

async function refreshQqChatLabels(runtime: QqPolicyRuntime, generation: number): Promise<void> {
  if (!runtime.inbox || runtime.disposed || Date.now() - runtime.labelsRefreshedAt < 300000) {
    return
  }
  runtime.labelsRefreshedAt = Date.now()
  const results = await Promise.allSettled([
    runtime.connection!.call('get_group_list', {}, AbortSignal.timeout(10000)),
    runtime.connection!.call('get_friend_list', {}, AbortSignal.timeout(10000))
  ])
  if (runtime.disposed || runtime.generation !== generation) {
    return
  }
  for (const [i, result] of results.entries()) {
    if (result.status !== 'fulfilled' || !Array.isArray(result.value)) {
      continue
    }
    try {
      runtime.inbox.setLabels(i === 0 ? 'group' : 'private', result.value)
    } catch {
      runtime.attentionProblem = '聊天名称暂未保存，仍可按 QQ 或群编号查看消息。'
    }
  }
}

export function updateQqConnectionStatus(runtime: QqPolicyRuntime, connected: boolean): void {
  clearTimeout(runtime.healthTimer)
  const generation = ++runtime.generation
  if (!connected || runtime.disposed) {
    runtime.connectionState = { state: 'offline', message: 'QQ 桥已断开，正在等待重新连接' }
    runtime.ready = Promise.resolve(false)
    return
  }
  if (runtime.connectionState.state !== 'online') {
    runtime.connectionState = { state: 'connecting', message: '正在核对 QQ 登录账号' }
  }
  runtime.ready = Promise.resolve().then(async () => {
    try {
      const [rawId, rawStatus] = await Promise.all([
        runtime.connection!.call('get_login_info', {}),
        runtime.connection!.call('get_status', {})
      ])
      const identity = rawId as { user_id?: unknown; nickname?: unknown } | undefined
      const status = rawStatus as { online?: unknown; good?: unknown } | undefined
      if (generation !== runtime.generation || runtime.disposed) {
        return false
      }
      if (String(identity?.user_id) !== runtime.settings.accountId) {
        throw new QqError('QQ 桥登录的账号与当前设置不一致，消息未被处理')
      }
      if (status?.online !== true || status?.good === false) {
        throw new QqError('QQ 账号不在线')
      }
      runtime.connectionState = {
        state: 'online',
        message: '已连接，按当前消息模式处理聊天',
        nickname: String(identity?.nickname ?? '').slice(0, 100)
      }
      runtime.dispatch?.schedule()
      runtime.observer?.schedule()
      void refreshQqChatLabels(runtime, generation)
      return true
    } catch {
      if (generation === runtime.generation) {
        runtime.connectionState = {
          state: 'error',
          message: 'QQ 账号未在线或核对未通过，请检查桥接登录及账号设置'
        }
      }
      return false
    } finally {
      if (generation === runtime.generation && !runtime.disposed) {
        runtime.healthTimer = setTimeout(() => runtime.refreshStatus(true), 30000)
        runtime.healthTimer.unref?.()
      }
    }
  })
}

export function buildQqConnectionSnapshot(runtime: QqPolicyRuntime) {
  if (runtime.writeProblem) {
    return {
      state: 'error' as const,
      message:
        'QQ 接续记录未能保存，新请求暂不执行。已收到的消息保留在收件箱；修复后按消息模式继续，结果不确定的旧请求不会重跑。',
      persistenceBlocked: true
    }
  }
  if (runtime.deliveryProblem) {
    return {
      state: 'error' as const,
      message:
        '上次 QQ 回复或任务结果未确认送达。原生记录保留，请核对原聊天与客户端中的执行记录；未自动重发。',
      persistenceBlocked: false
    }
  }
  return { ...runtime.connectionState, persistenceBlocked: false }
}

export function handleQqPersistenceError(runtime: QqPolicyRuntime): void {
  const first = !runtime.writeProblem
  runtime.writeProblem = true
  if (runtime.recovering) {
    runtime.recoveryFailed = true
  }
  if (first && !runtime.disposed && runtime.bridge) {
    const sendNotice = runtime.bridge.notice?.bind(runtime.bridge) ?? runtime.bridge.send.bind(runtime.bridge)
    void sendNotice(
      'private:' + runtime.settings.authorizedUsers[0],
      'QQ 接续记录保存失败，新的请求暂不执行。请在“QQ 账号”设置中重试保存；新消息会保留，结果不明确的旧请求不会自动重跑。'
    ).catch(() => {})
  }
}

export async function retryQqPersistence(runtime: QqPolicyRuntime): Promise<void> {
  if (runtime.disposed || !runtime.bridge?.flush) {
    throw new QqError('QQ 接入未就绪', 409)
  }
  if (runtime.recovering) {
    throw new QqError('正在重试保存，请稍候', 409)
  }
  runtime.recovering = true
  runtime.recoveryFailed = false
  try {
    await runtime.bridge.flush()
    await runtime.receipts.repair()
    if (runtime.recoveryFailed) {
      throw new QqError('接续记录仍未保存，请检查磁盘与目录是否可写', 503)
    }
    runtime.writeProblem = false
  } finally {
    runtime.recovering = false
    if (!runtime.writeProblem) {
      runtime.dispatch?.schedule()
      runtime.observer?.schedule()
    }
  }
}

export async function sendQqTestMessage(runtime: QqPolicyRuntime): Promise<void> {
  runtime.assertActive()
  if (!(await runtime.ready) || !runtime.bridge) {
    throw new QqError('QQ 尚未连接，未发送测试消息', 409)
  }
  await runtime.bridge.send(
    'private:' + runtime.settings.authorizedUsers[0],
    'DSH-PX 连接测试：普通 QQ 账号已连接。请回复一句话，以确认模型也能正常回答。'
  )
}

export function answerQqInteraction(runtime: QqPolicyRuntime, input: unknown): string {
  runtime.assertActive()
  const payload = input as {
    id?: string
    decision?: 'allowed-once' | 'rejected'
    question?: number
    answer?: string
  }
  const pending = runtime.interactions.list().find((p) => p.id === payload.id)
  if (!pending || !runtime.isExecutionSession(pending.sessionId)) {
    throw new QqError('请求已失效或已撤销授权', 409)
  }
  return runtime.interactions.respond(pending.chatId, { ...payload, id: pending.id })
}

export function routeQqInteraction(
  runtime: QqPolicyRuntime,
  kind: 'approval' | 'question',
  request: unknown,
  next: () => Promise<unknown>
): Promise<unknown> {
  const req = request as { agent?: QqAgentLike }
  const sessionId = req.agent?.session.id
  if (!sessionId || !runtime.isExecutionSession(sessionId) || runtime.connectionState.state !== 'online') {
    return next()
  }
  const channel = runtime.memory().inspect(sessionId).binding!.channel!
  return runtime.interactions.request(kind, request, channel.conversationId, next)
}
