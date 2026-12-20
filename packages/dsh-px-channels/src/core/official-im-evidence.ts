import type { ImMessage } from '@deepseek-ai/dsh-im'
import type { ChannelAttentionMessage } from './channel-attention'
import type { ChannelInboxEvent } from './channel-inbox'
import { isOfficialImProvider, type ChannelProvider } from '../channel-settings'
import { splitImKey } from './official-im'
import { extractOfficialImMediaSummary } from './official-im-media'

export interface FeishuAccountBinding {
  botId: string
  fingerprint: string
  provider?: ChannelProvider
  satoriId?: string
}
export interface FeishuReplyRoute {
  messageId: string
  conversationId: string
  actorId: string
  chatKey?: string
  messageKey?: string
  threadId?: string
  rootId?: string
  parentId?: string
  referrerJson?: string
}
export interface FeishuTextEvidence {
  version: 1
  channel: ChannelProvider
  botId: string
  fingerprint: string
  eventId: string
  messageId: string
  actor: { kind: 'user'; id: string; name?: string }
  conversation: { kind: 'group' | 'dm'; id: string }
  mentions: Array<{ id: string; key: string; name?: string }>
  mentionedAccount: boolean
  at: string
  text: string
  reply: FeishuReplyRoute
}
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\r\n\0]/.test(value)

const MAX_REFERRER_JSON_CHARS = 512

/** Validate events delivered by a registered same-Host consumer. Arbitrary JSON is not authenticated here. */
export function feishuEvidence(
  value: unknown,
  account: FeishuAccountBinding
): {
  event: FeishuTextEvidence
  attention: ChannelAttentionMessage
  messageKey: string
} {
  const e = value as FeishuTextEvidence
  const expectedProvider = account?.provider ?? 'feishu'
  if (
    !account ||
    !isOfficialImProvider(expectedProvider) ||
    !identifier(account.botId) ||
    !/^[a-f0-9]{64}$/.test(account.fingerprint) ||
    !e ||
    e.version !== 1 ||
    e.channel !== expectedProvider ||
    e.botId !== account.botId ||
    e.fingerprint !== account.fingerprint
  )
    throw Error('渠道收件账号身份不匹配')
  if (
    !identifier(e.eventId) ||
    !identifier(e.messageId) ||
    e.actor?.kind !== 'user' ||
    !identifier(e.actor.id) ||
    !['group', 'dm'].includes(e.conversation?.kind) ||
    !identifier(e.conversation?.id) ||
    typeof e.mentionedAccount !== 'boolean' ||
    typeof e.text !== 'string' ||
    !e.text.trim() ||
    e.text.length > 16000 ||
    typeof e.at !== 'string' ||
    !Number.isFinite(Date.parse(e.at)) ||
    !Array.isArray(e.mentions) ||
    e.mentions.length > 100 ||
    e.mentions.some((m) => !identifier(m?.id) || !identifier(m?.key))
  )
    throw Error('飞书收件证据格式无效')
  if (
    !e.reply ||
    e.reply.messageId !== e.messageId ||
    e.reply.conversationId !== e.conversation.id ||
    e.reply.actorId !== e.actor.id ||
    [e.reply.threadId, e.reply.rootId, e.reply.parentId].some((id) => id !== undefined && !identifier(id))
  )
    throw Error('飞书原消息回复路由不匹配')
  const event: FeishuTextEvidence = {
    version: 1,
    channel: expectedProvider,
    botId: e.botId,
    fingerprint: e.fingerprint,
    eventId: e.eventId,
    messageId: e.messageId,
    actor: { kind: 'user', id: e.actor.id, ...(identifier(e.actor.name) ? { name: e.actor.name } : {}) },
    conversation: { kind: e.conversation.kind, id: e.conversation.id },
    mentions: e.mentions.map((m) => ({
      id: m.id,
      key: m.key,
      ...(identifier(m.name) ? { name: m.name } : {})
    })),
    mentionedAccount: e.mentionedAccount,
    at: e.at,
    text: e.text,
    reply: {
      messageId: e.reply.messageId,
      conversationId: e.reply.conversationId,
      actorId: e.reply.actorId,
      ...(e.reply.threadId === undefined ? {} : { threadId: e.reply.threadId }),
      ...(e.reply.rootId === undefined ? {} : { rootId: e.reply.rootId }),
      ...(e.reply.parentId === undefined ? {} : { parentId: e.reply.parentId })
    }
  }
  return {
    event,
    attention: {
      conversationId: event.conversation.id,
      kind: event.conversation.kind === 'dm' ? 'direct' : 'group',
      mentioned: event.mentionedAccount,
      self: false
    },
    // Provider redelivery and history:<id> observations share one message identity.
    messageKey: JSON.stringify([
      expectedProvider,
      account.botId,
      account.fingerprint,
      event.conversation.id,
      event.messageId
    ])
  }
}

function serializeBoundedReferrer(referrer: unknown): string | undefined {
  if (referrer === undefined) {
    return undefined
  }
  try {
    const raw = JSON.stringify(referrer)
    return raw && raw.length <= MAX_REFERRER_JSON_CHARS && !/[\r\n\0]/.test(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

/** Validate and normalize an admitted `@deepseek-ai/dsh-im` message for PX channel intake. */
export function officialImEvidence(
  message: ImMessage,
  account: FeishuAccountBinding
):
  | {
      envelope: ChannelInboxEvent
      attention: ChannelAttentionMessage
      messageKey: string
    }
  | undefined {
  const provider = account?.provider ?? 'feishu'
  const expectedBot = account?.satoriId ?? account?.botId
  if (
    !account ||
    !isOfficialImProvider(provider) ||
    !identifier(account.botId) ||
    !identifier(expectedBot) ||
    !/^[a-f0-9]{64}$/.test(account.fingerprint)
  ) {
    throw Error('渠道收件账号身份不匹配')
  }
  if (!message || message.chat?.bot !== expectedBot) {
    throw Error('渠道收件账号身份不匹配')
  }
  if (message.sender?.self === true) {
    return undefined
  }
  const rawText = typeof message.text === 'string' ? message.text : ''
  const mediaSummary = extractOfficialImMediaSummary(message.content)
  const text = rawText.trim() ? rawText : mediaSummary.labels.length > 0 ? mediaSummary.labels.join(' ') : ''
  if (!text.trim()) {
    return undefined
  }
  if (text.length > 16000) {
    throw Error('渠道收件正文超出容量限制')
  }
  const messageId = splitImKey(String(message.key ?? '')).id
  const conversationId = message.chat.ref?.id
  const actorId = message.sender?.id
  const chatKey = String(message.chat.key ?? '')
  const messageKeyRaw = String(message.key ?? '')
  if (
    !identifier(messageId) ||
    !identifier(conversationId) ||
    !identifier(actorId) ||
    !identifier(chatKey) ||
    !identifier(messageKeyRaw) ||
    !['direct', 'group', 'topic'].includes(String(message.chat.ref?.type))
  ) {
    throw Error('官方 IM 收件证据格式无效')
  }
  if (
    (message.thread?.id !== undefined && !identifier(message.thread.id)) ||
    (message.thread?.root !== undefined && !identifier(message.thread.root))
  ) {
    throw Error('官方 IM 话题回复路由无效')
  }
  const kind: 'direct' | 'group' = message.chat.ref.type === 'direct' ? 'direct' : 'group'
  const mentioned = Boolean(message.mentions?.self)
  const at = new Date(Number.isFinite(message.time) ? message.time : Date.now()).toISOString()
  const referrerJson = serializeBoundedReferrer(message.referrer)
  const reply: Record<string, string> = {
    chatKey,
    messageKey: messageKeyRaw,
    messageId,
    conversationId,
    actorId,
    ...(message.thread?.id ? { threadId: message.thread.id } : {}),
    ...(message.thread?.root ? { rootId: message.thread.root } : {}),
    ...(referrerJson ? { referrerJson } : {})
  }
  const envelope: ChannelInboxEvent = {
    provider,
    accountId: account.botId,
    fingerprint: account.fingerprint,
    eventId: messageKeyRaw,
    messageId,
    conversationId,
    actorId,
    kind,
    mentioned,
    at,
    text,
    reply
  }
  return {
    envelope,
    attention: {
      conversationId,
      kind,
      mentioned,
      self: false
    },
    messageKey: JSON.stringify([provider, account.botId, account.fingerprint, conversationId, messageId])
  }
}
