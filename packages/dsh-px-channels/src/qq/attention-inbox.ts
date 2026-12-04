import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { qqId, QqError } from './policy'
import { parsePersonaRoutes, type QqPersonaRouteState } from './persona-routes'
import { parseAttention, validAttentionChat, type QqAttentionSettings } from './attention'
import {
  DEFAULT_INBOX_LIMITS,
  INBOX_SCHEMA_SQL,
  buildEventPayload,
  extractEventIdentity,
  formatChatLabel,
  mapInboxRow,
  sanitizeLabelRow,
  type InboxLimits,
  type InboxMessage,
  type LabelRow,
  type NoticeGroupRow,
  type QqNotice,
  type RawMessageRow,
  type SummaryGroupRow
} from './attention-inbox-helpers'

export type { InboxLimits, InboxMessage, QqNotice } from './attention-inbox-helpers'

/** Pending transport content only. Native sessions own context, execution and transcripts after admission. */
export class QqAttentionInbox {
  private readonly db: DatabaseSync

  constructor(
    file: string,
    private readonly accountId: string,
    private readonly bounds: InboxLimits = DEFAULT_INBOX_LIMITS
  ) {
    qqId(accountId)
    for (const n of Object.values(bounds)) {
      if (!Number.isSafeInteger(n) || n < 1) {
        throw new QqError('QQ 收件箱容量无效')
      }
    }
    mkdirSync(dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
      db.exec(INBOX_SCHEMA_SQL)
      const owner = db.prepare('SELECT value FROM inbox_meta WHERE key=?').get('account')?.value
      const schema = db.prepare('SELECT value FROM inbox_meta WHERE key=?').get('schema')?.value
      if ((owner !== undefined && owner !== accountId) || (schema !== undefined && schema !== '1')) {
        throw new QqError('QQ 收件箱账号或格式不匹配，未覆盖原数据', 409)
      }
      db.prepare('INSERT OR IGNORE INTO inbox_meta(key,value) VALUES (?,?)').run('account', accountId)
      db.prepare('INSERT OR IGNORE INTO inbox_meta(key,value) VALUES (?,?)').run('schema', '1')
      // A crash between dispatch and native flush is never permission to replay a request.
      db.prepare("UPDATE messages SET phase='uncertain' WHERE phase='dispatching'").run()
      this.db = db
    } catch (error) {
      db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  personaRoutes(): QqPersonaRouteState {
    const row = this.db.prepare('SELECT value FROM inbox_meta WHERE key=?').get('persona-routes')
    return parsePersonaRoutes(row ? JSON.parse(String(row.value)) : undefined)
  }

  savePersonaRoutes(expectedRevision: number, state: QqPersonaRouteState): void {
    const next = parsePersonaRoutes(state)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.personaRoutes().revision !== expectedRevision || next.revision !== expectedRevision + 1) {
        throw new QqError('QQ 人格路由已变化，请刷新后重试', 409)
      }
      this.db
        .prepare('INSERT OR REPLACE INTO inbox_meta(key,value) VALUES (?,?)')
        .run('persona-routes', JSON.stringify(next))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  preferences(fallback: QqAttentionSettings): { revision: number; settings: QqAttentionSettings } {
    const row = this.db.prepare('SELECT value FROM inbox_meta WHERE key=?').get('attention')
    if (!row) {
      return { revision: 0, settings: parseAttention(fallback) }
    }
    const value = JSON.parse(String(row.value)) as { revision?: unknown; settings?: unknown }
    if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) {
      throw new QqError('QQ 消息模式记录无效', 503)
    }
    return { revision: value.revision as number, settings: parseAttention(value.settings) }
  }

  savePreferences(revision: number, value: unknown, fallback: QqAttentionSettings) {
    const settings = parseAttention(value)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.preferences(fallback)
      if (revision !== current.revision) {
        throw new QqError('QQ 消息模式已变化，请刷新后重试', 409)
      }
      const next = { revision: revision + 1, settings }
      this.db
        .prepare('INSERT OR REPLACE INTO inbox_meta(key,value) VALUES (?,?)')
        .run('attention', JSON.stringify(next))
      this.db.exec('COMMIT')
      return next
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  knownChats(): string[] {
    return this.db
      .prepare('SELECT DISTINCT chat FROM messages')
      .all()
      .map((row) => String(row.chat))
  }

  routePendingCount(chatId: string): number {
    if (!validAttentionChat(chatId)) {
      throw new QqError('QQ 聊天标识无效')
    }
    return Number(
      this.db
        .prepare(
          "SELECT count(*) AS count FROM messages WHERE chat=? AND phase IN ('received','dispatching','admitted','uncertain')"
        )
        .get(chatId)?.count ?? 0
    )
  }

  stopBeforeRouteChange(chatId: string): void {
    if (!validAttentionChat(chatId)) {
      throw new QqError('QQ 聊天标识无效')
    }
    this.db
      .prepare(
        "UPDATE messages SET phase='cancelled' WHERE chat=? AND phase IN ('received','dispatching','admitted','uncertain')"
      )
      .run(chatId)
  }

  setLabels(kind: 'group' | 'private', rows: readonly LabelRow[]): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows.slice(0, 10000)) {
        const sanitized = sanitizeLabelRow(kind, row)
        if (!sanitized) {
          continue
        }
        this.db
          .prepare('INSERT OR REPLACE INTO inbox_meta(key,value) VALUES (?,?)')
          .run('label/' + sanitized.chatId, sanitized.label)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private label(chatId: string): string {
    const name = this.db.prepare('SELECT value FROM inbox_meta WHERE key=?').get('label/' + chatId)?.value
    return formatChatLabel(chatId, name)
  }

  recordReply(sessionId: string, turn: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO inbox_meta(key,value) VALUES (?,?)')
      .run('reply/' + sessionId, turn)
  }

  hasReply(sessionId: string, turn: string): boolean {
    return (
      this.db.prepare('SELECT value FROM inbox_meta WHERE key=?').get('reply/' + sessionId)?.value === turn
    )
  }

  clearReply(sessionId: string, turn: string): void {
    this.db.prepare('DELETE FROM inbox_meta WHERE key=? AND value=?').run('reply/' + sessionId, turn)
  }

  notifications(): QqNotice[] {
    const groups = this.db
      .prepare(
        `SELECT chat,MAX(seq) AS lastSeq,MIN(seq) AS firstSeq,
      COUNT(*) AS count,MAX(mentioned) AS mentioned FROM messages WHERE phase='received'
      GROUP BY chat HAVING MAX(seq) > COALESCE((SELECT CAST(value AS INTEGER) FROM inbox_meta WHERE key='noticed/' || chat),0)
      ORDER BY firstSeq`
      )
      .all() as unknown as NoticeGroupRow[]
    return groups.map((group) => {
      const last = this.db
        .prepare('SELECT preview,received FROM messages WHERE seq=?')
        .get(group.lastSeq) as { preview: string; received: number | bigint }
      return {
        chatId: group.chat,
        label: this.label(group.chat),
        through: Number(group.lastSeq),
        count: Number(group.count),
        preview: last.preview,
        mentioned: Number(group.mentioned) === 1,
        receivedAt: Number(last.received)
      }
    })
  }

  /** Attempt cursor, not a model-read receipt. Failure remains visible and can be retried explicitly. */
  noticeAttempt(rows: readonly QqNotice[]): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        if (!validAttentionChat(row.chatId) || !Number.isSafeInteger(row.through) || row.through < 1) {
          throw new QqError('QQ 通知游标无效')
        }
        this.db
          .prepare(
            'INSERT INTO inbox_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=MAX(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER))'
          )
          .run('noticed/' + row.chatId, String(row.through))
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  retryNotifications(): void {
    this.db.exec("DELETE FROM inbox_meta WHERE key LIKE 'noticed/%'")
  }

  receive(rawEvent: unknown): { duplicate: boolean; message: InboxMessage } | undefined {
    const identity = extractEventIdentity(this.accountId, rawEvent)
    if (!identity) {
      return undefined
    }
    const { chat, messageId, sender, event } = identity
    const original = this.db.prepare('SELECT * FROM messages WHERE chat=? AND message=?').get(chat, messageId)
    if (original) {
      return { duplicate: true, message: mapInboxRow(original as unknown as RawMessageRow) }
    }
    const { id, serialized, bytes, mentioned, preview } = buildEventPayload(
      this.accountId,
      chat,
      messageId,
      event,
      this.bounds.eventBytes
    )
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const held = this.db
        .prepare('SELECT COALESCE(SUM(bytes),0) AS bytes, COUNT(*) AS count FROM messages')
        .get()!
      if (Number(held.bytes) + bytes > this.bounds.pendingBytes) {
        throw new QqError('QQ 未处理消息已达到容量限制，请处理积压；本条尚未受理', 429)
      }
      if (Number(held.count) >= this.bounds.messages) {
        this.db
          .prepare(
            "DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE phase IN ('context','command','cancelled') ORDER BY seq LIMIT ?)"
          )
          .run(Number(held.count) - this.bounds.messages + 1)
        const count = Number(this.db.prepare('SELECT COUNT(*) AS count FROM messages').get()!.count)
        if (count >= this.bounds.messages) {
          throw new QqError('QQ 收件箱积压过多，本条尚未受理', 429)
        }
      }
      this.db
        .prepare(
          `INSERT INTO messages(id,chat,message,sender,mentioned,received,preview,phase,event,bytes)
        VALUES(?,?,?,?,?,?,?,'received',?,?)`
        )
        .run(id, chat, messageId, sender, mentioned ? 1 : 0, Date.now(), preview, serialized, bytes)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    const inserted = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id)
    return {
      duplicate: false,
      message: mapInboxRow(inserted as unknown as RawMessageRow)
    }
  }

  pending(chat: string, count = 50, mentionsOnly = false): InboxMessage[] {
    if (!validAttentionChat(chat) || !Number.isSafeInteger(count) || count < 1 || count > 100) {
      throw new QqError('QQ 收件查询无效')
    }
    return this.db
      .prepare(
        "SELECT * FROM messages WHERE chat=? AND phase='received'" +
          (mentionsOnly ? ' AND mentioned=1' : '') +
          ' ORDER BY seq LIMIT ?'
      )
      .all(chat, count)
      .map((row) => mapInboxRow(row as unknown as RawMessageRow))
  }

  pendingChats(): string[] {
    return this.db
      .prepare("SELECT chat FROM messages WHERE phase='received' GROUP BY chat ORDER BY MIN(seq)")
      .all()
      .map((row) => String(row.chat))
  }

  canDispatch(id: string): boolean {
    return this.db.prepare('SELECT phase FROM messages WHERE id=?').get(id)?.phase === 'received'
  }

  /** Native stop discards queued work. A later, distinct QQ message can start a new turn normally. */
  cancelPending(chatId?: string, exceptMessageId?: string): void {
    if (chatId !== undefined && !validAttentionChat(chatId)) {
      throw new QqError('QQ 停止范围无效')
    }
    const where =
      "phase IN ('received','dispatching','admitted')" +
      (chatId ? ' AND chat=?' : '') +
      (exceptMessageId ? ' AND message<>?' : '')
    this.db
      .prepare("UPDATE messages SET phase='cancelled',event=NULL,bytes=0 WHERE " + where)
      .run(...(chatId ? [chatId] : []), ...(exceptMessageId ? [exceptMessageId] : []))
  }

  claim(id: string): void {
    const changed = this.db
      .prepare("UPDATE messages SET phase='dispatching' WHERE id=? AND phase='received'")
      .run(id)
    if (changed.changes !== 1) {
      throw new QqError('QQ 消息已经受理或需要核对，未重复投递', 409)
    }
  }

  admitted(id: string, sessionId: string, messageId: string): void {
    if (
      [sessionId, messageId].some((v) => typeof v !== 'string' || !v || v.length > 200 || /[\r\n\0]/.test(v))
    ) {
      throw new QqError('QQ 原生投递身份无效')
    }
    const change = this.db
      .prepare(
        "UPDATE messages SET phase='admitted',session=?,native_message=? WHERE id=? AND phase='dispatching'"
      )
      .run(sessionId, messageId, id)
    if (change.changes !== 1) {
      throw new QqError('QQ 投递状态已变化，需核对原生会话', 409)
    }
  }

  /** Call only when this native user message is actually committed into the current turn. */
  presented(sessionId: string, nativeMessageId: string): void {
    this.db
      .prepare(
        "UPDATE messages SET phase='context',event=NULL,bytes=0 WHERE session=? AND native_message=? AND phase='admitted'"
      )
      .run(sessionId, nativeMessageId)
  }

  uncertain(id: string): void {
    this.db.prepare("UPDATE messages SET phase='uncertain' WHERE id=? AND phase='dispatching'").run(id)
  }

  /** Command handling is recorded separately from model context; no implicit task success claim. */
  consumed(id: string): void {
    this.db
      .prepare("UPDATE messages SET phase='command',event=NULL,bytes=0 WHERE id=? AND phase='dispatching'")
      .run(id)
  }

  summaries(count = 50, offset = 0) {
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 200 ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      throw new QqError('QQ 收件分页参数无效')
    }
    const groups = this.db
      .prepare(
        `SELECT chat,MAX(seq) AS lastSeq,
      SUM(CASE WHEN phase='received' THEN 1 ELSE 0 END) AS unread,
      SUM(CASE WHEN phase IN ('dispatching','uncertain') THEN 1 ELSE 0 END) AS uncertain,
      SUM(CASE WHEN phase='admitted' THEN 1 ELSE 0 END) AS queued,
      SUM(CASE WHEN phase='cancelled' THEN 1 ELSE 0 END) AS cancelled
      FROM messages GROUP BY chat ORDER BY lastSeq DESC LIMIT ? OFFSET ?`
      )
      .all(count + 1, offset) as unknown as SummaryGroupRow[]
    const items = groups.slice(0, count).map((group) => {
      const row = this.db
        .prepare('SELECT preview,received,mentioned,sender FROM messages WHERE seq=?')
        .get(group.lastSeq) as {
        preview: string
        received: number | bigint
        mentioned: number | bigint
        sender: string
      }
      return {
        chatId: group.chat,
        label: this.label(group.chat),
        unread: Number(group.unread),
        queued: Number(group.queued),
        cancelled: Number(group.cancelled),
        uncertain: Number(group.uncertain),
        preview: row.preview,
        receivedAt: Number(row.received),
        mentioned: Number(row.mentioned) === 1,
        senderId: row.sender
      }
    })
    return { items, ...(groups.length > count ? { nextOffset: offset + count } : {}) }
  }
}
