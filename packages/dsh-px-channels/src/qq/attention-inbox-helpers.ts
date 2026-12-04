import { createHash } from 'node:crypto'
import { qqId, QqError } from './policy'
import { validAttentionChat, type AttentionMessage } from './attention'

export type InboxPhase =
  'received' | 'dispatching' | 'admitted' | 'context' | 'uncertain' | 'command' | 'cancelled'

export interface InboxMessage extends AttentionMessage {
  id: string
  messageId: string
  senderId: string
  seq: number
  receivedAt: number
  preview: string
  phase: InboxPhase
  event?: Record<string, unknown>
  sessionId?: string
  nativeMessageId?: string
}

export interface InboxLimits {
  messages: number
  pendingBytes: number
  eventBytes: number
}

export interface QqNotice {
  chatId: string
  label?: string
  through: number
  count: number
  preview: string
  mentioned: boolean
  receivedAt: number
}

export interface LabelRow {
  group_id?: unknown
  user_id?: unknown
  group_name?: unknown
  remark?: unknown
  nickname?: unknown
}

export interface NoticeGroupRow {
  chat: string
  lastSeq: number | bigint
  firstSeq: number | bigint
  count: number | bigint
  mentioned: number | bigint
}

export interface SummaryGroupRow {
  chat: string
  lastSeq: number | bigint
  unread: number | bigint
  uncertain: number | bigint
  queued: number | bigint
  cancelled: number | bigint
}

export interface RawMessageRow {
  id: string
  seq: number | bigint
  chat: string
  message: string
  sender: string
  mentioned: number | bigint
  received: number | bigint
  preview: string
  phase: InboxPhase
  event?: string | null
  session?: string | null
  native_message?: string | null
}

interface IncomingSegment {
  type?: unknown
  data?: {
    qq?: unknown
    text?: unknown
  }
}

interface IncomingEventLike {
  self_id?: unknown
  post_type?: unknown
  message_type?: unknown
  user_id?: unknown
  group_id?: unknown
  message_id?: unknown
  message?: unknown
  raw_message?: unknown
}

export const DEFAULT_INBOX_LIMITS: InboxLimits = {
  messages: 20000,
  pendingBytes: 32 * 1024 * 1024,
  eventBytes: 256000
}

export const INBOX_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS inbox_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL,
    message TEXT NOT NULL, sender TEXT NOT NULL, mentioned INTEGER NOT NULL,
    received INTEGER NOT NULL, preview TEXT NOT NULL, phase TEXT NOT NULL,
    event TEXT, bytes INTEGER NOT NULL, session TEXT, native_message TEXT,
    UNIQUE(chat,message));
  CREATE INDEX IF NOT EXISTS messages_chat_seq ON messages(chat,seq);
  CREATE INDEX IF NOT EXISTS messages_phase_seq ON messages(phase,seq);`

export function formatChatLabel(chatId: string, stored: unknown): string {
  if (typeof stored === 'string') {
    return stored
  }
  return chatId.startsWith('group:') ? '群聊 ' + chatId.slice(6) : '私聊 ' + chatId.slice(8)
}

export function sanitizeLabelRow(
  kind: 'group' | 'private',
  row: LabelRow
): { chatId: string; label: string } | undefined {
  const chatId = kind + ':' + String(kind === 'group' ? row.group_id : row.user_id)
  const label = String(kind === 'group' ? (row.group_name ?? '') : row.remark || row.nickname || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 80)
  if (!label || !validAttentionChat(chatId)) {
    return undefined
  }
  return { chatId, label }
}

export function mapInboxRow(row: RawMessageRow): InboxMessage {
  return {
    id: row.id,
    seq: Number(row.seq),
    chatId: row.chat,
    messageId: row.message,
    senderId: row.sender,
    mentioned: Number(row.mentioned) === 1,
    self: false,
    receivedAt: Number(row.received),
    preview: row.preview,
    phase: row.phase,
    ...(row.event ? { event: JSON.parse(row.event) as Record<string, unknown> } : {}),
    ...(row.session ? { sessionId: row.session, nativeMessageId: row.native_message ?? undefined } : {})
  }
}

export function extractEventIdentity(
  accountId: string,
  rawEvent: unknown
): { chat: string; messageId: string; sender: string; event: IncomingEventLike } | undefined {
  const event = (rawEvent ?? {}) as IncomingEventLike
  if (String(event.self_id) !== accountId) {
    throw new QqError('QQ 收件账号不匹配', 403)
  }
  if (
    event.post_type !== 'message' ||
    typeof event.message_type !== 'string' ||
    !['private', 'group'].includes(event.message_type)
  ) {
    return undefined
  }
  const sender = qqId(String(event.user_id))
  if (sender === accountId) {
    return undefined
  }
  const chat =
    event.message_type === 'private' ? 'private:' + sender : 'group:' + qqId(String(event.group_id))
  const messageId = String(event.message_id ?? '')
  if (!/^[A-Za-z0-9:_.-]{1,120}$/.test(messageId)) {
    throw new QqError('QQ 消息缺少稳定标识')
  }
  return { chat, messageId, sender, event }
}

export function buildEventPayload(
  accountId: string,
  chat: string,
  messageId: string,
  event: IncomingEventLike,
  maxEventBytes: number
): { id: string; serialized: string; bytes: number; mentioned: boolean; preview: string } {
  const serialized = JSON.stringify(event)
  const bytes = Buffer.byteLength(serialized)
  if (bytes > maxEventBytes) {
    throw new QqError('QQ 消息超过收件大小限制，未声称已读取', 413)
  }
  const segments = Array.isArray(event.message) ? (event.message as IncomingSegment[]) : undefined
  const mentioned = segments
    ? segments.some((s) => s?.type === 'at' && String(s.data?.qq) === accountId)
    : typeof event.message === 'string' && event.message.includes('[CQ:at,qq=' + accountId + ']')
  const preview = (
    segments
      ? segments
          .map((s) =>
            s?.type === 'text'
              ? String(s.data?.text ?? '')
              : '[' + String(s?.type ?? '内容').slice(0, 25) + ']'
          )
          .join('')
      : String(event.message ?? event.raw_message ?? '')
  )
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 240)
  const id = createHash('sha256')
    .update(JSON.stringify([accountId, chat, messageId]))
    .digest('hex')
  return { id, serialized, bytes, mentioned, preview }
}
