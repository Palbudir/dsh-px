import { createHash } from 'node:crypto'
import type { Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import type {
  ImApi,
  ImChatKey,
  ImHistory,
  ImMessage,
  ImMessageEvent,
  ImMessageKey,
  ImOutcome,
  ImSendOptions,
  ImSendResult
} from '@deepseek-ai/dsh-im'
import type { ImBot, ImBotId, ImBotState } from '@deepseek-ai/dsh-im-connector'
import { ChannelError } from '../channel-settings'
import {
  connectorPlatformToProvider,
  isOfficialImProvider,
  providerDisplayName,
  providerToConnectorPlatform,
  type ChannelProvider
} from './channel-provider'

export { connectorPlatformToProvider, providerDisplayName, providerToConnectorPlatform }

/** Matches `Status.ONLINE` (`1`) in `@deepseek-ai/cordis-plugin-im-core`. */
export const IM_STATUS_ONLINE = 1 as const

export interface OfficialImService {
  readonly history?: Pick<ImHistory, 'before' | 'after' | 'get' | 'latest'>
  readonly format?: ImApi['format']
  send(chat: ImChatKey, content: Fragment, options?: ImSendOptions): Promise<ImSendResult>
}

export interface OfficialImConnectorService {
  list(): ImBot[]
  get?(id: ImBotId): ImBot | undefined
  state(id: ImBotId): ImBotState
  observe(listener: () => void): () => void
}

export type OfficialImMessageHandler = (
  event: ImMessageEvent,
  next: () => Promise<ImOutcome>
) => Promise<ImOutcome>

export interface OfficialImIntake {
  readonly im: OfficialImService
  readonly imConnector: OfficialImConnectorService
  onMessage(handler: OfficialImMessageHandler): () => void
}

export interface OfficialImRouter {
  register(satoriId: string, handler: OfficialImMessageHandler): () => void
  intake(): OfficialImIntake
  dispose(): void
}

export type OfficialImBotRouteState = 'passthrough' | 'starting' | 'paused'

export interface OfficialImRouterHost {
  im: OfficialImService
  imConnector: OfficialImConnectorService
  on(
    event: 'im/message',
    listener: (event: ImMessageEvent, next: () => Promise<ImOutcome>) => Promise<ImOutcome>
  ): () => void
}

export function officialBotFingerprint(bot: Pick<ImBot, 'platform' | 'appId' | 'satoriId'>): string {
  return createHash('sha256')
    .update(JSON.stringify(['dsh-im-connector:v1', bot.platform, bot.appId, bot.satoriId]))
    .digest('hex')
}

export function findConnectorBot(
  connector: Pick<OfficialImConnectorService, 'list'>,
  accountId: string
): ImBot | undefined {
  return connector.list().find((bot) => bot.satoriId === accountId || bot.id === accountId)
}

export function isBotConnected(bot: Pick<ImBot, 'enabled'>, state: ImBotState): boolean {
  return bot.enabled === true && state.kind === 'running' && state.status === IM_STATUS_ONLINE
}

export function splitImKey(key: string): { bot: string; id: string } {
  const index = key.indexOf('|')
  return index < 0 ? { bot: '', id: key } : { bot: key.slice(0, index), id: key.slice(index + 1) }
}

export function makeChatKey(satoriId: string, conversationId: string): ImChatKey {
  return `${satoriId}|${conversationId}` as ImChatKey
}

export function makeMessageKey(satoriId: string, messageId: string): ImMessageKey {
  return `${satoriId}|${messageId}` as ImMessageKey
}

export function officialImBotSummary(
  bot: ImBot,
  state: ImBotState
):
  | {
      botId: string
      connectorId: string
      platform: string
      channel: ChannelProvider
      label: string
      appId: string
      enabled: boolean
      connected: boolean
      stateKind: ImBotState['kind']
      fingerprint: string
    }
  | undefined {
  const channel = connectorPlatformToProvider(bot.platform)
  if (!channel) {
    return undefined
  }
  return {
    botId: bot.satoriId,
    connectorId: bot.id,
    platform: bot.platform,
    channel,
    label: bot.label,
    appId: bot.appId,
    enabled: bot.enabled,
    connected: isBotConnected(bot, state),
    stateKind: state.kind,
    fingerprint: officialBotFingerprint(bot)
  }
}

export function createOfficialImRouter(
  host: OfficialImRouterHost,
  resolveUnboundState: (satoriId: string) => OfficialImBotRouteState
): OfficialImRouter {
  const handlers = new Map<string, OfficialImMessageHandler>()
  const off = host.on('im/message', async (event, next) => {
    const botId = event?.message?.chat?.bot
    if (typeof botId !== 'string' || !botId) {
      return next()
    }
    const handler = handlers.get(botId)
    if (handler) {
      return handler(event, next)
    }
    const state = resolveUnboundState(botId)
    if (state === 'starting') {
      throw new ChannelError('PX 渠道接收正在启动，请稍候重试', 503)
    }
    if (state === 'paused') {
      return { kind: 'ignored', reason: 'px-paused' }
    }
    return next()
  })
  return {
    register(satoriId: string, handler: OfficialImMessageHandler): () => void {
      handlers.set(satoriId, handler)
      return () => {
        if (handlers.get(satoriId) === handler) {
          handlers.delete(satoriId)
        }
      }
    },
    intake(): OfficialImIntake {
      return {
        im: host.im,
        imConnector: host.imConnector,
        onMessage: (handler) => host.on('im/message', handler)
      }
    },
    dispose(): void {
      handlers.clear()
      off()
    }
  }
}

export function resolveOfficialImIntake(
  host: { get?: (key: string) => unknown; [key: string]: unknown },
  customIntake?: OfficialImIntake
): OfficialImIntake {
  if (customIntake) {
    return customIntake
  }
  const read = <T>(key: string): T => (host.get ? host.get(key) : host[key]) as T
  return {
    im: read<OfficialImService>('im'),
    imConnector: read<OfficialImConnectorService>('imConnector'),
    onMessage: (handler) => {
      const target = host as { on?: (event: string, listener: OfficialImMessageHandler) => () => void }
      if (typeof target.on !== 'function') {
        throw new ChannelError('官方 IM 事件总线未就绪', 503)
      }
      return target.on('im/message', handler)
    }
  }
}

export async function sendOfficialImReply(params: {
  im: OfficialImService
  imConnector: OfficialImConnectorService
  provider: ChannelProvider
  accountId: string
  expectedFingerprint: string
  reply: Record<string, string>
  text: string
  content?: Fragment
  operationId?: string
  signal: AbortSignal
}): Promise<{ sent: true; messageId: string }> {
  const {
    im,
    imConnector,
    provider,
    accountId,
    expectedFingerprint,
    reply,
    text,
    content,
    operationId,
    signal
  } = params
  signal.throwIfAborted()
  const bot = findConnectorBot(imConnector, accountId)
  if (!bot) {
    throw Object.assign(new ChannelError('交付账号不存在或已移除，未发送', 409), {
      code: 'account-changed'
    })
  }
  const actualProvider = connectorPlatformToProvider(bot.platform)
  if (
    !isOfficialImProvider(actualProvider) ||
    actualProvider !== provider ||
    officialBotFingerprint(bot) !== expectedFingerprint
  ) {
    throw Object.assign(new ChannelError('交付账号身份已变化，未发送', 409), {
      code: 'account-changed'
    })
  }
  const state = imConnector.state(bot.id)
  if (!isBotConnected(bot, state)) {
    throw Object.assign(new ChannelError(`${providerDisplayName(provider)}暂未连接，尚未发送`, 503), {
      code: 'bot-not-connected'
    })
  }
  const conversationId = reply.conversationId ?? ''
  const expectedPrefix = `${bot.satoriId}|`
  const chatKey =
    typeof reply.chatKey === 'string' && reply.chatKey.startsWith(expectedPrefix)
      ? (reply.chatKey as ImChatKey)
      : conversationId
        ? makeChatKey(bot.satoriId, conversationId)
        : undefined
  if (!chatKey) {
    throw Object.assign(new ChannelError('原消息缺少有效聊天路由，未发送', 400), {
      code: 'stale-route'
    })
  }
  const rawQuoteKey =
    typeof reply.messageKey === 'string' && reply.messageKey.startsWith(expectedPrefix)
      ? (reply.messageKey as ImMessageKey)
      : typeof reply.messageId === 'string' && reply.messageId
        ? makeMessageKey(bot.satoriId, reply.messageId)
        : undefined
  const storedQuote = rawQuoteKey ? im.history?.get(rawQuoteKey) : undefined
  const quote = storedQuote?.chat.key === chatKey ? rawQuoteKey : undefined
  let passiveReferrer: unknown
  if (!quote && typeof reply.referrerJson === 'string' && reply.referrerJson) {
    try {
      passiveReferrer = JSON.parse(reply.referrerJson)
    } catch {
      passiveReferrer = undefined
    }
  }
  const options: ImSendOptions = {
    ...(quote ? { quote } : {}),
    ...(passiveReferrer !== undefined ? { referrer: passiveReferrer } : {}),
    ...(typeof reply.threadId === 'string' && reply.threadId ? { thread: reply.threadId } : {}),
    ...(operationId ? { operationId } : {}),
    signal
  }
  let result: ImSendResult
  try {
    result = await im.send(chatKey, content ?? text, options)
  } catch (error: unknown) {
    const imCode = (error as { code?: unknown } | undefined)?.code
    if (imCode === 'unavailable') {
      throw Object.assign(
        new ChannelError(error instanceof Error ? error.message : '渠道暂不可用，尚未发送', 503),
        { code: 'capability-unavailable' }
      )
    }
    if (imCode === 'access' || imCode === 'configuration' || imCode === 'conflict') {
      throw Object.assign(
        new ChannelError(error instanceof Error ? error.message : '发送参数或权限被拒绝', 400),
        { code: 'bad-request' }
      )
    }
    throw Object.assign(new ChannelError(error instanceof Error ? error.message : '原生回复结果不明', 503), {
      code: 'reply-result-unknown'
    })
  }
  if (result.status === 'confirmed') {
    const messageId =
      result.handle?.parts?.[0]?.id ??
      (result.message ? splitImKey(result.message.key).id : undefined) ??
      operationId
    if (!messageId) {
      throw Object.assign(new ChannelError('原生回复未返回明确回执', 503), {
        code: 'reply-result-unknown'
      })
    }
    return { sent: true, messageId }
  }
  if (result.status === 'failed') {
    throw Object.assign(new ChannelError(result.error ?? '平台拒绝发送消息', 502), {
      code: 'bad-request'
    })
  }
  throw Object.assign(new ChannelError(result.error ?? '回复结果未确认，请先核对聊天', 503), {
    code: 'reply-result-unknown'
  })
}

export function readOfficialImHistory(params: {
  im: OfficialImService
  imConnector: OfficialImConnectorService
  provider: ChannelProvider
  accountId: string
  expectedFingerprint: string
  reply: Record<string, string>
  args: { scope?: unknown; limit?: unknown; cursor?: unknown }
}): {
  messages: Array<{
    messageId: string
    seq: number
    senderId: string
    senderName?: string
    self: boolean
    text: string
    at: string
    threadId?: string
  }>
  nextCursor?: string
} {
  const { im, imConnector, provider, accountId, expectedFingerprint, reply, args } = params
  const bot = findConnectorBot(imConnector, accountId)
  if (
    !bot ||
    connectorPlatformToProvider(bot.platform) !== provider ||
    officialBotFingerprint(bot) !== expectedFingerprint
  ) {
    throw new ChannelError('渠道账号身份已变化，无法读取历史', 409)
  }
  if (!im.history) {
    throw new ChannelError('原生 IM 历史读取服务未就绪', 503)
  }
  const conversationId = reply.conversationId ?? ''
  const expectedPrefix = `${bot.satoriId}|`
  const chatKey =
    typeof reply.chatKey === 'string' && reply.chatKey.startsWith(expectedPrefix)
      ? (reply.chatKey as ImChatKey)
      : conversationId
        ? makeChatKey(bot.satoriId, conversationId)
        : undefined
  if (!chatKey) {
    throw new ChannelError('原消息缺少有效聊天路由', 400)
  }
  const rawLimit = Number(args.limit ?? 10)
  const limit = Number.isSafeInteger(rawLimit) ? Math.min(20, Math.max(1, rawLimit)) : 10
  const parsedCursor =
    typeof args.cursor === 'string' && /^\d+$/.test(args.cursor.trim())
      ? Number(args.cursor.trim())
      : Number.MAX_SAFE_INTEGER
  const threadId = args.scope === 'thread' ? reply.threadId : undefined
  const keep = threadId
    ? (message: ImMessage) => message.thread?.id === threadId || message.thread?.root === threadId
    : undefined
  const rows = im.history.before(chatKey, parsedCursor, limit, keep)
  return {
    messages: rows.map((row) => ({
      messageId: splitImKey(row.key).id,
      seq: row.seq,
      senderId: row.sender.id,
      ...(row.sender.name ? { senderName: row.sender.name } : {}),
      self: row.sender.self === true,
      text: row.text,
      at: new Date(row.time).toISOString(),
      ...(row.thread?.id ? { threadId: row.thread.id } : {})
    })),
    ...(rows.length >= limit && rows[0] ? { nextCursor: String(rows[0].seq) } : {})
  }
}
