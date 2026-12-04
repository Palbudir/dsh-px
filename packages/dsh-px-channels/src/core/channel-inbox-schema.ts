import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'

export interface ChannelInboxOwner {
  provider: string
  accountId: string
  fingerprint: string
}

export interface ChannelInboxEvent extends ChannelInboxOwner {
  eventId: string
  messageId: string
  conversationId: string
  actorId: string
  kind: 'direct' | 'group'
  mentioned: boolean
  at: string
  text: string
  reply: Record<string, string>
}

export type IngressPhase = 'received' | 'dispatching' | 'admitted' | 'uncertain' | 'cancelled' | 'control'

export interface ChannelRecipient {
  personaId: string
  routeRevision: number
  /** Trusted coordinator-selected task root; never copied from incoming message prose. */
  executionSessionId?: string
}

export interface IngressClaim extends ChannelRecipient {
  epoch: string
  sessionId: string
  requestId: string
  fromSeq?: number
  nativeMessageId?: string
}

export interface PendingChannelMessage {
  id: string
  seq: number
  event: ChannelInboxEvent
  recipient: ChannelRecipient
}

export interface ChannelInboxBounds {
  records: number
  pendingBytes: number
  eventBytes: number
}

export const isValidChannelId = (v: unknown): v is string =>
  typeof v === 'string' && !!v.trim() && v.length <= 512 && !/[\r\n\0]/.test(v)

export const inboxHash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function recipientJson(value: ChannelRecipient): string {
  if (
    !value ||
    !isValidChannelId(value.personaId) ||
    !Number.isSafeInteger(value.routeRevision) ||
    value.routeRevision < 0
  ) {
    throw Error('收件目标人格或路由版本无效')
  }
  if (value.executionSessionId !== undefined && !isValidChannelId(value.executionSessionId)) {
    throw Error('任务接收会话无效')
  }
  return JSON.stringify({
    personaId: value.personaId,
    routeRevision: value.routeRevision,
    ...(value.executionSessionId ? { executionSessionId: value.executionSessionId } : {})
  })
}

export function claimJson(claim: IngressClaim): string {
  if (![claim.epoch, claim.personaId, claim.sessionId, claim.requestId].every(isValidChannelId)) {
    throw Error('收件投递归属无效')
  }
  recipientJson(claim)
  if (claim.fromSeq !== undefined && (!Number.isSafeInteger(claim.fromSeq) || claim.fromSeq < 0)) {
    throw Error('原生收件起点无效')
  }
  if (claim.nativeMessageId !== undefined && !isValidChannelId(claim.nativeMessageId)) {
    throw Error('原生消息标识无效')
  }
  return JSON.stringify({
    epoch: claim.epoch,
    personaId: claim.personaId,
    routeRevision: claim.routeRevision,
    sessionId: claim.sessionId,
    requestId: claim.requestId,
    ...(claim.fromSeq === undefined ? {} : { fromSeq: claim.fromSeq }),
    ...(claim.nativeMessageId === undefined ? {} : { nativeMessageId: claim.nativeMessageId })
  })
}

export function validateInboxOwner(owner: ChannelInboxOwner): ChannelInboxOwner {
  if (
    !/^[a-z][a-z0-9.-]{0,79}$/.test(owner.provider) ||
    !isValidChannelId(owner.accountId) ||
    !/^[a-f0-9]{64}$/.test(owner.fingerprint)
  ) {
    throw Error('渠道收件账号身份无效')
  }
  return Object.freeze({
    provider: owner.provider,
    accountId: owner.accountId,
    fingerprint: owner.fingerprint
  })
}

export function validateInboxBounds(bounds: ChannelInboxBounds): ChannelInboxBounds {
  if (Object.values(bounds).some((n) => !Number.isSafeInteger(n) || n < 1)) {
    throw Error('渠道收件容量无效')
  }
  return Object.freeze({ ...bounds })
}

export function canonicalizeInboxEvent(
  owner: ChannelInboxOwner,
  event: ChannelInboxEvent,
  maxEventBytes: number
): {
  key: string
  canonical: ChannelInboxEvent
  digest: string
  body: string
  bytes: number
} {
  if (
    event.provider !== owner.provider ||
    event.accountId !== owner.accountId ||
    event.fingerprint !== owner.fingerprint ||
    ![event.eventId, event.messageId, event.conversationId, event.actorId].every(isValidChannelId) ||
    !['direct', 'group'].includes(event.kind) ||
    typeof event.mentioned !== 'boolean' ||
    typeof event.text !== 'string' ||
    !event.text.trim() ||
    !Number.isFinite(Date.parse(event.at)) ||
    !event.reply ||
    Array.isArray(event.reply) ||
    typeof event.reply !== 'object' ||
    Object.entries(event.reply).some(([key, value]) => !isValidChannelId(key) || !isValidChannelId(value))
  ) {
    throw Error('渠道收件证据无效')
  }
  const key = inboxHash([owner, event.conversationId, event.messageId])
  const canonical: ChannelInboxEvent = {
    ...owner,
    eventId: event.eventId,
    messageId: event.messageId,
    conversationId: event.conversationId,
    actorId: event.actorId,
    kind: event.kind,
    mentioned: event.mentioned,
    at: new Date(event.at).toISOString(),
    text: event.text,
    reply: Object.fromEntries(Object.entries(event.reply).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  }
  const digest = inboxHash({ ...canonical, eventId: undefined })
  const body = JSON.stringify(canonical)
  const bytes = Buffer.byteLength(body)
  if (bytes > maxEventBytes) {
    throw Error('单条渠道消息超出容量')
  }
  return { key, canonical, digest, body, bytes }
}

export function openChannelInboxDb(file: string, owner: ChannelInboxOwner): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;')
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
      throw Error('渠道收件存储需要检查，未清空原记录')
    }
    db.exec('BEGIN IMMEDIATE')
    db.exec(
      'CREATE TABLE IF NOT EXISTS channel_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS channel_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,chat TEXT NOT NULL,message TEXT NOT NULL,digest TEXT NOT NULL,phase TEXT NOT NULL,event TEXT,bytes INTEGER NOT NULL,metadata TEXT NOT NULL,recipient TEXT NOT NULL,claim TEXT,native_message TEXT); CREATE INDEX IF NOT EXISTS channel_pending ON channel_messages(phase,seq);'
    )
    db.exec('CREATE INDEX IF NOT EXISTS channel_conversation_order ON channel_messages(chat,seq)')
    db.exec(
      "CREATE INDEX IF NOT EXISTS channel_actor_order ON channel_messages(json_extract(metadata,'$.actorId'),seq)"
    )
    db.exec(
      "CREATE INDEX IF NOT EXISTS channel_native_session ON channel_messages(json_extract(claim,'$.sessionId'),seq)"
    )
    db.exec(
      'CREATE TABLE IF NOT EXISTS channel_replies(id TEXT PRIMARY KEY,chat TEXT NOT NULL,source TEXT NOT NULL,session TEXT NOT NULL,digest TEXT NOT NULL,phase TEXT NOT NULL,result TEXT); CREATE INDEX IF NOT EXISTS channel_reply_pending ON channel_replies(chat,phase)'
    )
    db.exec('CREATE INDEX IF NOT EXISTS channel_reply_phase ON channel_replies(phase)')
    db.exec(
      'CREATE TABLE IF NOT EXISTS channel_controls(id TEXT PRIMARY KEY,kind TEXT NOT NULL,epoch TEXT NOT NULL,status TEXT NOT NULL,result TEXT)'
    )
    db.exec(
      'CREATE TABLE IF NOT EXISTS channel_output_scan(session TEXT PRIMARY KEY,next_seq INTEGER NOT NULL,paused INTEGER NOT NULL DEFAULT 0)'
    )
    db.exec(
      'CREATE TABLE IF NOT EXISTS channel_notice_cursor(chat TEXT NOT NULL,recipient TEXT NOT NULL,through_seq INTEGER NOT NULL,PRIMARY KEY(chat,recipient))'
    )
    const columns = (table: string) =>
      new Set(
        db
          .prepare('PRAGMA table_info(' + table + ')')
          .all()
          .map((row) => String(row.name))
      )
    if (!columns('channel_messages').has('recovery_seq')) {
      db.exec('ALTER TABLE channel_messages ADD COLUMN recovery_seq INTEGER NOT NULL DEFAULT 0')
    }
    const replyColumns = columns('channel_replies')
    if (!replyColumns.has('draft')) {
      db.exec('ALTER TABLE channel_replies ADD COLUMN draft TEXT')
    }
    if (!replyColumns.has('epoch')) {
      db.exec('ALTER TABLE channel_replies ADD COLUMN epoch TEXT')
    }
    if (!replyColumns.has('call_key')) {
      db.exec('ALTER TABLE channel_replies ADD COLUMN call_key TEXT')
    }
    const identity = JSON.stringify(owner)
    const existing = db.prepare("SELECT value FROM channel_meta WHERE key='owner'").get()?.value
    const schema = db.prepare("SELECT value FROM channel_meta WHERE key='schema'").get()?.value
    if ((existing !== undefined && existing !== identity) || (schema !== undefined && schema !== '2')) {
      throw Error('渠道收件账号或格式不匹配，原数据保留')
    }
    db.prepare("INSERT OR IGNORE INTO channel_meta VALUES('owner',?)").run(identity)
    db.prepare("INSERT OR IGNORE INTO channel_meta VALUES('schema','2')").run()
    db.exec('COMMIT')
    return db
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    db.close()
    throw error
  }
}

export function acceptChannelMessage(
  db: DatabaseSync,
  owner: ChannelInboxOwner,
  bounds: ChannelInboxBounds,
  event: ChannelInboxEvent,
  recipient: ChannelRecipient,
  signal?: AbortSignal
): { id: string; duplicate: boolean; recipient: ChannelRecipient } {
  signal?.throwIfAborted()
  const destination = recipientJson(recipient)
  const { key, canonical, digest, body, bytes } = canonicalizeInboxEvent(owner, event, bounds.eventBytes)
  db.exec('BEGIN IMMEDIATE')
  try {
    const prior = db.prepare('SELECT digest,recipient FROM channel_messages WHERE id=?').get(key)
    if (prior) {
      if (prior.digest !== digest) {
        throw Error('同一平台消息内容或来源已变化，未覆盖原收件')
      }
      db.exec('COMMIT')
      return { id: key, duplicate: true, recipient: JSON.parse(String(prior.recipient)) }
    }
    const size = db.prepare('SELECT count(*) count,coalesce(sum(bytes),0) bytes FROM channel_messages').get()!
    if (Number(size.count) >= bounds.records || Number(size.bytes) + bytes > bounds.pendingBytes) {
      throw Error('渠道收件箱容量已满，未丢弃原消息')
    }
    signal?.throwIfAborted()
    const { text: _body, ...metadata } = canonical
    db.prepare(
      "INSERT INTO channel_messages(id,chat,message,digest,phase,event,bytes,metadata,recipient) VALUES(?,?,?,?,'received',?,?,?,?)"
    ).run(
      key,
      event.conversationId,
      event.messageId,
      digest,
      body,
      bytes,
      JSON.stringify(metadata),
      destination
    )
    db.exec('COMMIT')
    return { id: key, duplicate: false, recipient: JSON.parse(destination) }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
