import { messageSource, QqError } from './policy'
import { QqReceiptStorageError, receiptKey, type AdmissionMetadata } from './receipts'
import type { InboxMessage } from './attention-inbox'
import {
  getHostService,
  type QqInboundEvent,
  type QqPolicyRuntime,
  type QqSessionEvent,
  type QqSessionLike,
  type QqSessionsService,
  type QqToolExec
} from './qq-types'

function isBotMentioned(event: QqInboundEvent, accountId: string): boolean {
  if (Array.isArray(event.message)) {
    return event.message.some((part) => part?.type === 'at' && String(part.data?.qq) === accountId)
  }
  return typeof event.message === 'string' && event.message.includes('[CQ:at,qq=' + accountId + ']')
}

function extractInboundText(event: QqInboundEvent): string {
  if (Array.isArray(event.message)) {
    return event.message
      .filter((segment) => segment?.type === 'text')
      .map((segment) => String(segment.data?.text ?? ''))
      .join('')
  }
  return String(event.message ?? '')
}

function isDirectTextEvent(event: QqInboundEvent): boolean {
  if (Array.isArray(event.message)) {
    return event.message.every((part) => ['text', 'reply', 'at'].includes(String(part?.type ?? '')))
  }
  return typeof event.message === 'string' && !event.message.includes('[CQ:')
}

function resolveChatId(event: QqInboundEvent): string {
  return event.message_type === 'group'
    ? 'group:' + String(event.group_id)
    : 'private:' + String(event.user_id)
}

export async function receiveQqInbound(
  runtime: QqPolicyRuntime,
  rawEvent: unknown,
  next: () => Promise<void>
): Promise<void> {
  if (runtime.disposed) {
    throw new QqError('QQ 连接已停止，未受理消息', 409)
  }
  const event = (rawEvent ?? {}) as QqInboundEvent
  const receivedEpoch = runtime.admissionEpoch
  if (!(await runtime.ready)) {
    throw new QqError('QQ 登录账号尚未核对，未处理此消息', 503)
  }
  if (String(event.self_id) !== runtime.settings.accountId) {
    throw new QqError('OneBot 登录账号与设置不一致，未处理消息', 403)
  }
  if (event.post_type !== 'message' || !['private', 'group'].includes(String(event.message_type ?? ''))) {
    return
  }
  if (String(event.user_id) === runtime.settings.accountId) {
    return
  }
  if (Buffer.byteLength(JSON.stringify(event)) > 256000) {
    const error = new QqError('QQ 消息过大，请拆分文字或使用文件', 413)
    runtime.attentionProblem = error.message
    await sendCapacityNotice(runtime, event, error)
    throw error
  }
  if (runtime.inbox) {
    let admitting = false
    try {
      const stored = runtime.inbox.receive(event)
      if (stored) {
        const row = stored.message
        const text = extractInboundText(event)
        const owner = runtime.settings.authorizedUsers.includes(row.senderId)
        const addressed = row.mentioned || row.chatId.startsWith('private:')
        const urgent =
          owner &&
          addressed &&
          (/^\s*\/(stop|approve|reject|answer)(?:\s|$)/.test(text) ||
            runtime.interactions.list().some((p) => p.chatId === row.chatId))
        if (
          row.phase === 'received' &&
          urgent &&
          !runtime.writeProblem &&
          !runtime.recovering &&
          !runtime.routing?.blocked(row.chatId)
        ) {
          admitting = true
          await admitQqEvent(runtime, event, next, row, false, receivedEpoch)
        } else {
          runtime.dispatch?.schedule()
          runtime.observer?.schedule()
        }
      }
    } catch (error) {
      runtime.attentionProblem = error instanceof Error ? error.message : 'QQ 收件失败'
      if (!admitting) {
        if (error instanceof QqError) {
          await sendCapacityNotice(runtime, event, error)
        } else {
          runtime.persistenceError(error)
        }
      }
      throw error
    }
    return
  }
  runtime.assertActive()
  if (event.message_type === 'group' && !isBotMentioned(event, runtime.settings.accountId)) {
    return
  }
  return admitQqEvent(runtime, event, next, undefined, false, receivedEpoch)
}

export async function sendCapacityNotice(
  runtime: QqPolicyRuntime,
  event: QqInboundEvent,
  error: QqError
): Promise<void> {
  if (!runtime.bridge || runtime.disposed || ![413, 429].includes(error.status)) {
    return
  }
  const chatId = resolveChatId(event)
  try {
    messageSource(runtime.settings, chatId, String(event.user_id))
  } catch {
    return
  }
  const mentioned = isBotMentioned(event, runtime.settings.accountId)
  if (
    !chatId.startsWith('private:') &&
    !mentioned &&
    !runtime.settings.authorizedUsers.includes(String(event.user_id))
  ) {
    return
  }
  if (Date.now() - (runtime.capacityNotices.get(chatId) ?? 0) < 60000) {
    return
  }
  if (runtime.capacityNotices.size >= 200) {
    const oldest = runtime.capacityNotices.keys().next().value
    if (oldest !== undefined) {
      runtime.capacityNotices.delete(oldest)
    }
  }
  runtime.capacityNotices.set(chatId, Date.now())
  const notice =
    error.status === 413
      ? '这条消息太大，尚未受理。请拆分文字或改用文件发送。'
      : '待处理消息较多，这条尚未受理。请稍后再发；已在处理的任务不要重复提交。'
  await runtime.bridge.send(chatId, notice).catch(() => {})
}

export async function admitQqEvent(
  runtime: QqPolicyRuntime,
  event: QqInboundEvent,
  next: () => Promise<void>,
  item?: InboxMessage,
  ambient = false,
  receivedEpoch = runtime.admissionEpoch
): Promise<void> {
  runtime.assertActive()
  const chatId = resolveChatId(event)
  if (!runtime.personaAccountAllowed(runtime.personaForChat(chatId))) {
    throw new QqError('本聊天人格未获准使用此 QQ 账号；输入保留在收件记录中', 403)
  }
  const senderId = String(event.user_id)
  const messageId =
    typeof event.message_id === 'string' || typeof event.message_id === 'number'
      ? String(event.message_id)
      : ''
  if (!/^[A-Za-z0-9:_.-]{1,120}$/.test(messageId)) {
    throw new QqError('QQ 消息缺少稳定标识，未受理请求', 400)
  }
  messageSource(runtime.settings, chatId, senderId, messageId)
  const epoch = { ...runtime.inputEpoch(chatId), epoch: receivedEpoch }
  const lease = runtime.routing?.enter(chatId)
  try {
    const key = receiptKey('inbound', [runtime.settings.accountId, chatId, messageId])
    const receipt = await runtime.receipts.once(key, () =>
      runtime.caller.run(
        {
          ...epoch,
          ...(lease ? { routeRevision: lease.revision } : {}),
          chatId,
          senderId,
          messageId,
          ambient,
          directText: isDirectTextEvent(event)
        },
        async () => {
          lease?.assert()
          if (item) {
            runtime.inbox!.claim(item.id)
          }
          await next()
          const admitted = runtime.caller.getStore()?.admission
          if (admitted) {
            await flushSessionAdmission(runtime, admitted)
            if (item) {
              runtime.inbox!.admitted(item.id, admitted.sessionId, admitted.messageId)
              const session = getHostService<QqSessionsService>(runtime.host, 'sessions')?.get(
                admitted.sessionId
              )
              if (
                session
                  ?.snapshotEvents()
                  .some((e) => e.type === 'user/message' && e.data?.id === admitted.messageId)
              ) {
                runtime.inbox!.presented(admitted.sessionId, admitted.messageId)
              }
            }
          } else if (item) {
            runtime.inbox!.consumed(item.id)
          }
          return admitted
        }
      )
    )
    if (item && receipt.duplicate) {
      runtime.inbox!.claim(item.id)
      if (receipt.metadata?.sessionId && receipt.metadata?.messageId) {
        runtime.inbox!.admitted(item.id, receipt.metadata.sessionId, receipt.metadata.messageId)
      } else {
        runtime.inbox!.consumed(item.id)
      }
    }
  } catch (error) {
    if (item) {
      runtime.inbox!.uncertain(item.id)
    }
    if (error instanceof QqReceiptStorageError) {
      runtime.persistenceError(error)
    }
    if (runtime.bridge && !runtime.disposed && !ambient) {
      const reply =
        error instanceof QqError
          ? error.message
          : '这条 QQ 消息未能确认处理完成，请在客户端查看任务状态；不要重复执行结果不明确的任务。'
      await runtime.bridge.send(chatId, reply).catch(() => {})
    }
    throw error
  } finally {
    lease?.release()
  }
}

export async function flushSessionAdmission(
  runtime: QqPolicyRuntime,
  admission: AdmissionMetadata
): Promise<void> {
  const sessions = getHostService<QqSessionsService>(runtime.host, 'sessions')
  const session = sessions?.get(admission.sessionId!)
  if (!session || !sessions) {
    throw new QqError('会话已关闭，投递状态需在客户端核对；未自动重新发送', 409)
  }
  try {
    await sessions.flush(session)
  } catch {
    throw new QqReceiptStorageError('原生会话尚未确认保存，未自动重跑请求')
  }
}

export function buildQqMessageSource(runtime: QqPolicyRuntime, chatId: string): unknown {
  runtime.assertActive()
  const caller = runtime.caller.getStore()
  if (!caller || caller.chatId !== chatId) {
    throw new QqError('缺少可信 QQ 发送者，未投递消息', 403)
  }
  runtime.assertInputCurrent(caller)
  const source = messageSource(runtime.settings, chatId, caller.senderId, caller.messageId)
  return {
    ...source,
    pxQq: {
      ...source.pxQq,
      ...(caller.routeRevision !== undefined ? { routeRevision: caller.routeRevision } : {}),
      ...(caller.ambient ? { delivery: 'context' } : {})
    }
  }
}

export async function withQqDelivery<T>(
  runtime: QqPolicyRuntime,
  chatId: string,
  sessionId: string | undefined,
  work: () => Promise<T>
): Promise<T> {
  const outer = runtime.delivery.getStore()
  if (outer) {
    if (outer.chatId !== chatId) {
      throw new QqError('嵌套交付不能改变目标聊天', 403)
    }
    outer.assert()
    return work()
  }
  runtime.assertActive()
  const lease = runtime.routing?.enter(chatId)
  const source =
    sessionId ?? runtime.toolCall.getStore()?.agent?.session.id ?? runtime.bridge?.chat?.(chatId)?.sessionId
  try {
    if (source && !runtime.routedSessionAllowed(source, chatId)) {
      throw new QqError('原会话已不再负责此聊天，未发送旧回复', 409)
    }
    return await runtime.delivery.run(
      {
        chatId,
        sessionId: source,
        assert: () => {
          runtime.assertActive()
          if (!runtime.personaAccountAllowed(runtime.personaForChat(chatId))) {
            throw new QqError('人格的 QQ 账号授权已撤销，未继续交付', 403)
          }
          lease?.assert()
        }
      },
      work
    )
  } finally {
    lease?.release()
  }
}

export async function runQqSystemNotice<T>(
  runtime: QqPolicyRuntime,
  chatId: string,
  work: () => Promise<T>
): Promise<T> {
  if (
    runtime.disposed ||
    runtime.connectionState.state !== 'online' ||
    !chatId.startsWith('private:') ||
    !runtime.settings.authorizedUsers.includes(chatId.slice(8))
  ) {
    throw new QqError('系统诊断只交给当前账号的授权负责人', 403)
  }
  return runtime.delivery.run(
    {
      chatId,
      notice: true,
      assert: () => {
        if (runtime.disposed) {
          throw new QqError('QQ 连接已停止', 409)
        }
      }
    },
    work
  )
}

export function guardQqConnectionCall(
  runtime: QqPolicyRuntime,
  resolveSocialOrigin: (id: unknown) => string,
  action?: string,
  rawParams?: unknown,
  chatId?: string
): void {
  const params = rawParams as { group_id?: unknown; user_id?: unknown } | undefined
  const delivery = runtime.delivery.getStore()
  if (delivery) {
    delivery.assert()
    if (chatId && chatId !== delivery.chatId) {
      throw new QqError('交付目标与当前聊天不一致', 403)
    }
    if (delivery.sessionId && !runtime.routedSessionAllowed(delivery.sessionId, delivery.chatId)) {
      throw new QqError('此回复的会话已不再负责当前聊天，未发送旧内容', 409)
    }
    if (delivery.notice) {
      if (
        !['send_msg', 'send_private_msg'].includes(action ?? '') ||
        params?.group_id !== undefined ||
        String(params?.user_id) !== delivery.chatId.slice(8)
      ) {
        throw new QqError('系统诊断不能调用其他 QQ 接口或改变收件人', 403)
      }
      return
    }
  }
  const exec = runtime.toolCall.getStore()
  if (!exec) {
    return
  }
  exec.signal.throwIfAborted()
  runtime.assertActive()
  const social = ['qq_expression', 'qq_document', 'qq_reply'].includes(exec.name ?? '')
  if (!social && !runtime.isExecutionSession(exec.agent?.session.id)) {
    throw new QqError('QQ 工具的调用身份已失效，未发送请求', 403)
  }
  const origin = social
    ? resolveSocialOrigin(exec.agent?.session.id)
    : runtime.chatForSession(exec.agent?.session.id ?? '')
  if (social && action !== 'send_msg') {
    throw new QqError('交流工具不能调用原始 QQ 接口', 403)
  }
  const groupMismatch = params?.group_id !== undefined && 'group:' + String(params.group_id) !== origin
  const userMismatch =
    params?.user_id !== undefined &&
    'private:' + String(params.user_id) !== origin &&
    !(
      action === 'get_group_member_info' &&
      params?.group_id !== undefined &&
      'group:' + String(params.group_id) === origin
    )
  if ((chatId && chatId !== origin) || groupMismatch || userMismatch) {
    throw new QqError('QQ 工具只能访问或交付当前聊天，不能指定其他收件人', 403)
  }
  if (action && !params?.group_id && !params?.user_id && action.startsWith('send_') && !chatId) {
    throw new QqError('无法确认 QQ 发送目标，未发送', 403)
  }
}

export function runQqToolScoped(
  runtime: QqPolicyRuntime,
  exec: unknown,
  next: () => Promise<unknown>
): Promise<unknown> {
  runtime.assertActive()
  const toolExec = exec as QqToolExec
  if (!runtime.isExecutionSession(toolExec.agent?.session.id)) {
    throw new QqError('QQ 工具调用缺少有效的授权私聊身份', 403)
  }
  return runtime.toolCall.run(toolExec, next)
}

export function handleQqSessionEvent(runtime: QqPolicyRuntime, rawSession: unknown, rawEvent: unknown): void {
  const session = rawSession as QqSessionLike
  const event = rawEvent as QqSessionEvent
  if (event.type === 'turn/start') {
    runtime.replyDecisions.delete(session.id)
  }
  if (event.type === 'user/message' && event.data?.id) {
    runtime.inbox?.presented(session.id, event.data.id)
  }
  if (event.type === 'turn/end') {
    runtime.dispatch?.schedule()
    runtime.observer?.schedule()
  }
  runtime.groupTasks.event(session, event)
}
