import type { DatabaseSync } from 'node:sqlite'
import {
  inboxHash,
  isValidChannelId,
  type ChannelInboxBounds,
  type ChannelInboxEvent,
  type ChannelRecipient,
  type IngressClaim,
  type IngressPhase,
  type PendingChannelMessage
} from './channel-inbox-schema'

export function buildReplyView(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    conversationId: String(row.chat),
    sourceId: String(row.source),
    sessionId: String(row.session),
    phase: String(row.phase),
    draft: row.draft === null ? null : String(row.draft),
    revision: inboxHash(row),
    result: row.result ? JSON.parse(String(row.result)) : null
  }
}

export function queryPendingMessages(
  db: DatabaseSync,
  limit = 20,
  afterSequence = 0
): PendingChannelMessage[] {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(afterSequence) ||
    afterSequence < 0
  ) {
    throw Error('收件批次大小无效')
  }
  return db
    .prepare(
      "SELECT id,seq,event,recipient FROM channel_messages WHERE phase='received' AND seq>? ORDER BY seq LIMIT ?"
    )
    .all(afterSequence, limit)
    .map((r) => ({
      id: String(r.id),
      seq: Number(r.seq),
      event: JSON.parse(String(r.event)),
      recipient: JSON.parse(String(r.recipient))
    }))
}

export function queryHeadMessages(db: DatabaseSync, limit = 20, afterSequence = 0): PendingChannelMessage[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw Error('收件批次大小无效')
  }
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw Error('收件游标无效')
  }
  return db
    .prepare(
      "SELECT m.id,m.seq,m.event,m.recipient FROM channel_messages m WHERE m.phase='received' AND m.seq>? AND NOT EXISTS (SELECT 1 FROM channel_messages older WHERE older.chat=m.chat AND older.recipient=m.recipient AND older.seq<m.seq AND older.phase IN ('received','dispatching','uncertain')) ORDER BY m.seq LIMIT ?"
    )
    .all(afterSequence, limit)
    .map((r) => ({
      id: String(r.id),
      seq: Number(r.seq),
      event: JSON.parse(String(r.event)),
      recipient: JSON.parse(String(r.recipient))
    }))
}

export function queryReceipt(db: DatabaseSync, key: string) {
  const r = db
    .prepare('SELECT phase,claim,native_message,metadata,recipient FROM channel_messages WHERE id=?')
    .get(key)
  return r
    ? {
        phase: String(r.phase) as IngressPhase,
        recipient: JSON.parse(String(r.recipient)) as ChannelRecipient,
        claim: r.claim ? (JSON.parse(String(r.claim)) as IngressClaim) : undefined,
        nativeMessageId: r.native_message ? String(r.native_message) : undefined,
        source: JSON.parse(String(r.metadata)) as Omit<ChannelInboxEvent, 'text'>
      }
    : undefined
}

export function queryUncertainInputs(db: DatabaseSync, limit = 20, afterSequence = 0) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(afterSequence) ||
    afterSequence < 0
  ) {
    throw Error('核对分页无效')
  }
  return db
    .prepare(
      "SELECT id,seq,recovery_seq,event FROM channel_messages WHERE phase='uncertain' AND seq>? ORDER BY seq LIMIT ?"
    )
    .all(afterSequence, limit)
    .map((row) => ({
      id: String(row.id),
      seq: Number(row.seq),
      cursor: Number(row.recovery_seq),
      preview: JSON.parse(String(row.event)).text.slice(0, 160),
      receipt: queryReceipt(db, String(row.id))!
    }))
}

export function queryFirstForSession(db: DatabaseSync, sessionId: string) {
  if (!isValidChannelId(sessionId)) {
    throw Error('会话标识无效')
  }
  const row = db
    .prepare("SELECT id FROM channel_messages WHERE json_extract(claim,'$.sessionId')=? ORDER BY seq LIMIT 1")
    .get(sessionId)
  return row ? { id: String(row.id), receipt: queryReceipt(db, String(row.id))! } : undefined
}

export function queryControls(db: DatabaseSync, limit = 20) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw Error('控制回执读取数量无效')
  }
  return db
    .prepare(
      'SELECT c.id,c.kind,c.status,c.result,m.metadata FROM channel_controls c JOIN channel_messages m ON m.id=c.id ORDER BY m.seq DESC LIMIT ?'
    )
    .all(limit)
    .map((row) => ({
      id: String(row.id),
      kind: String(row.kind),
      status: String(row.status),
      result: row.result ? JSON.parse(String(row.result)) : null,
      source: JSON.parse(String(row.metadata))
    }))
}

export function queryObservedMembers(db: DatabaseSync, limit = 20) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw Error('成员读取数量无效')
  }
  return db
    .prepare(
      "SELECT metadata,event,claim,native_message FROM channel_messages WHERE seq IN (SELECT max(seq) FROM channel_messages GROUP BY json_extract(metadata,'$.actorId')) ORDER BY seq DESC LIMIT ?"
    )
    .all(limit)
    .map((row) => {
      const source = JSON.parse(String(row.metadata))
      return {
        id: String(source.actorId),
        conversationId: String(source.conversationId),
        at: String(source.at),
        preview: row.event ? String(JSON.parse(String(row.event)).text ?? '').slice(0, 120) : '',
        nativeSessionId: row.claim ? (JSON.parse(String(row.claim)).sessionId as string) : undefined,
        nativeMessageId: typeof row.native_message === 'string' ? row.native_message : undefined
      }
    })
}

export function queryObservedDirectChats(
  db: DatabaseSync,
  limit = 50
): Array<{
  actorId: string
  conversationId: string
  at: string
}> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw Error('私聊读取数量无效')
  }
  return db
    .prepare(
      "SELECT metadata FROM channel_messages WHERE json_extract(metadata,'$.kind')='direct' AND seq IN (SELECT max(seq) FROM channel_messages WHERE json_extract(metadata,'$.kind')='direct' GROUP BY json_extract(metadata,'$.conversationId')) ORDER BY seq DESC LIMIT ?"
    )
    .all(limit)
    .map((row) => {
      const source = JSON.parse(String(row.metadata)) as {
        actorId?: unknown
        conversationId?: unknown
        at?: unknown
      }
      return {
        actorId: String(source.actorId ?? ''),
        conversationId: String(source.conversationId ?? ''),
        at: String(source.at ?? '')
      }
    })
    .filter((item) => item.actorId.length > 0 && item.conversationId.length > 0)
}

export function queryQueuedReplies(db: DatabaseSync, limit = 100, afterSequence = 0) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(afterSequence) ||
    afterSequence < 0
  ) {
    throw Error('回复分页无效')
  }
  return db
    .prepare(
      "SELECT rowid AS seq,* FROM channel_replies WHERE phase='queued' AND rowid>? ORDER BY rowid LIMIT ?"
    )
    .all(afterSequence, limit)
    .map((r) => ({ ...buildReplyView(r), callId: String(r.call_key) }))
}

export function queryOutputScan(db: DatabaseSync, sessionId: string): { nextSeq: number; paused: boolean } {
  const row = db.prepare('SELECT next_seq,paused FROM channel_output_scan WHERE session=?').get(sessionId)
  return { nextSeq: row ? Number(row.next_seq) : 0, paused: row?.paused === 1 }
}

export function queryPendingReplies(db: DatabaseSync, limit = 20, afterSequence = 0) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(afterSequence) ||
    afterSequence < 0
  ) {
    throw Error('回复分页无效')
  }
  return db
    .prepare(
      "SELECT rowid AS seq,* FROM channel_replies WHERE phase IN ('sending','uncertain') AND rowid>? ORDER BY rowid LIMIT ?"
    )
    .all(afterSequence, limit)
    .map((row) => buildReplyView(row))
}

export function queryPendingReply(db: DatabaseSync, key: string) {
  const row = db
    .prepare("SELECT rowid AS seq,* FROM channel_replies WHERE id=? AND phase IN ('sending','uncertain')")
    .get(key)
  return row ? buildReplyView(row) : undefined
}

export function queryCounts(db: DatabaseSync) {
  const inputs: Record<string, number> = {
    received: 0,
    dispatching: 0,
    uncertain: 0,
    admitted: 0,
    cancelled: 0
  }
  for (const row of db.prepare('SELECT phase,count(*) n FROM channel_messages GROUP BY phase').all()) {
    inputs[String(row.phase)] = Number(row.n)
  }
  return {
    inputs,
    replies: Number(
      db.prepare("SELECT count(*) n FROM channel_replies WHERE phase IN ('sending','uncertain')").get()!.n
    )
  }
}

export function queryNotices(
  db: DatabaseSync,
  limit = 100,
  includeAttempted = false,
  scope: { afterSeq?: number; roleId?: string; chatId?: string } = {}
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw Error('通知分页无效')
  }
  if (!Number.isSafeInteger(scope.afterSeq ?? 0) || (scope.afterSeq ?? 0) < 0) {
    throw Error('通知游标无效')
  }
  const rows = db
    .prepare(
      `SELECT m.chat,m.recipient,min(m.seq) first_seq,max(m.seq) through_seq,count(*) count,max(json_extract(m.event,'$.mentioned')) mentioned FROM channel_messages m LEFT JOIN channel_notice_cursor c ON c.chat=m.chat AND c.recipient=m.recipient WHERE m.phase='received' AND (? IS NULL OR json_extract(m.recipient,'$.roleId')=?) AND (? IS NULL OR m.chat=?) GROUP BY m.chat,m.recipient HAVING min(m.seq)>? AND (?=1 OR max(m.seq)>coalesce(c.through_seq,0)) ORDER BY first_seq LIMIT ?`
    )
    .all(
      scope.roleId ?? null,
      scope.roleId ?? null,
      scope.chatId ?? null,
      scope.chatId ?? null,
      scope.afterSeq ?? 0,
      includeAttempted ? 1 : 0,
      limit
    )
  return rows.map((row) => {
    const last = db.prepare('SELECT event FROM channel_messages WHERE seq=?').get(row.through_seq)!
    const event = JSON.parse(String(last.event)) as ChannelInboxEvent
    return {
      chatId: String(row.chat),
      firstSeq: Number(row.first_seq),
      through: Number(row.through_seq),
      count: Number(row.count),
      preview: event.text.slice(0, 160),
      kind: event.kind,
      mentioned: row.mentioned === 1,
      receivedAt: Date.parse(event.at),
      recipient: JSON.parse(String(row.recipient)) as ChannelRecipient
    }
  })
}

export function queryConversations(db: DatabaseSync, limit = 100) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw Error('聊天分页无效')
  }
  return db
    .prepare(
      'SELECT m.chat,m.metadata FROM channel_messages m JOIN (SELECT chat,max(seq) seq FROM channel_messages GROUP BY chat) last ON m.seq=last.seq ORDER BY m.seq DESC LIMIT ?'
    )
    .all(limit)
    .map((row) => ({
      conversationId: String(row.chat),
      kind: JSON.parse(String(row.metadata)).kind as string
    }))
}

export function startChannelReply(
  db: DatabaseSync,
  bounds: ChannelInboxBounds,
  callId: string,
  sourceId: string,
  sessionId: string,
  text: string,
  epoch: string | undefined,
  control: boolean,
  queued = false
): { id: string; phase: string; result?: unknown } {
  if (
    !isValidChannelId(callId) ||
    !isValidChannelId(sessionId) ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 4000
  ) {
    throw Error('渠道回复参数无效')
  }
  if (epoch !== undefined && !isValidChannelId(epoch)) {
    throw Error('回复生命周期无效')
  }
  const source = queryReceipt(db, sourceId)
  if (
    !source ||
    (control
      ? source.phase !== 'control'
      : source.phase !== 'admitted' || source.claim?.sessionId !== sessionId)
  ) {
    throw Error('回复缺少已持久接收的原生来源')
  }
  const key = inboxHash([sessionId, sourceId, callId])
  const digest = inboxHash([sourceId, text])
  db.exec('BEGIN IMMEDIATE')
  try {
    const previous = db.prepare('SELECT digest,phase,result FROM channel_replies WHERE id=?').get(key)
    if (previous) {
      if (previous.digest !== digest) {
        throw Error('同一原生调用的回复内容已变化')
      }
      if (previous.phase !== 'queued' || queued) {
        db.exec('COMMIT')
        return {
          id: key,
          phase: String(previous.phase),
          ...(previous.result ? { result: JSON.parse(String(previous.result)) } : {})
        }
      }
    }
    const blocked = control
      ? db
          .prepare(
            "SELECT id FROM channel_replies WHERE source=? AND phase IN ('sending','uncertain') LIMIT 1"
          )
          .get(sourceId)
      : source.recipient.executionSessionId
        ? db
            .prepare(
              "SELECT id FROM channel_replies WHERE session=? AND phase IN ('sending','uncertain') LIMIT 1"
            )
            .get(sessionId)
        : db
            .prepare(
              "SELECT id FROM channel_replies WHERE chat=? AND phase IN ('sending','uncertain') LIMIT 1"
            )
            .get(source.source.conversationId)
    if (blocked && !queued) {
      throw Error('此聊天有回复尚未确认，请先核对，不要重复发送')
    }
    if (previous) {
      db.prepare("UPDATE channel_replies SET phase='sending',epoch=? WHERE id=? AND phase='queued'").run(
        epoch ?? null,
        key
      )
      db.exec('COMMIT')
      return { id: key, phase: 'new' }
    }
    if (Number(db.prepare('SELECT count(*) n FROM channel_replies').get()!.n) >= bounds.records) {
      throw Error('回复凭据容量已满，未丢弃原记录')
    }
    const retained = Number(
      db
        .prepare(
          'SELECT coalesce(sum(length(cast(draft AS BLOB))),0) n FROM channel_replies WHERE draft IS NOT NULL'
        )
        .get()!.n
    )
    if (retained + Buffer.byteLength(text) > bounds.pendingBytes) {
      throw Error('待交付正文容量已满，原始结果仍在原生会话中')
    }
    db.prepare(
      'INSERT INTO channel_replies(id,chat,source,session,digest,phase,draft,epoch,call_key) VALUES(?,?,?,?,?,?,?,?,?)'
    ).run(
      key,
      source.source.conversationId,
      sourceId,
      sessionId,
      digest,
      queued ? 'queued' : 'sending',
      text,
      epoch ?? null,
      callId
    )
    db.exec('COMMIT')
    return { id: key, phase: queued ? 'queued' : 'new' }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
