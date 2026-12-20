import type { DatabaseSync } from 'node:sqlite'
import {
  acceptChannelMessage,
  claimJson,
  inboxHash,
  isValidChannelId,
  openChannelInboxDb,
  recipientJson,
  validateInboxBounds,
  validateInboxOwner,
  type ChannelInboxBounds,
  type ChannelInboxEvent,
  type ChannelInboxOwner,
  type ChannelRecipient,
  type IngressClaim,
  type IngressPhase,
  type PendingChannelMessage
} from './channel-inbox-schema'
import {
  queryControls,
  queryConversations,
  queryCounts,
  queryFirstForSession,
  queryHeadMessages,
  queryNotices,
  queryObservedDirectChats,
  queryObservedMembers,
  queryOutputScan,
  queryPendingMessages,
  queryPendingReplies,
  queryPendingReply,
  queryQueuedReplies,
  queryReceipt,
  queryUncertainInputs,
  startChannelReply
} from './channel-inbox-queries'

export type {
  ChannelInboxOwner,
  ChannelInboxEvent,
  IngressPhase,
  ChannelRecipient,
  IngressClaim,
  PendingChannelMessage
}

/** Transport receipts only: native sessions own admitted content, execution and task state. */
export class ChannelInbox {
  private readonly db: DatabaseSync
  private readonly owner: ChannelInboxOwner
  private readonly bounds: ChannelInboxBounds
  constructor(
    file: string,
    owner: ChannelInboxOwner,
    bounds: ChannelInboxBounds = { records: 200000, pendingBytes: 32 * 1024 * 1024, eventBytes: 128000 }
  ) {
    this.owner = validateInboxOwner(owner)
    this.bounds = validateInboxBounds(bounds)
    this.db = openChannelInboxDb(file, this.owner)
  }
  accept(
    event: ChannelInboxEvent,
    recipient: ChannelRecipient,
    signal?: AbortSignal
  ): { id: string; duplicate: boolean; recipient: ChannelRecipient } {
    return acceptChannelMessage(this.db, this.owner, this.bounds, event, recipient, signal)
  }
  pending(limit = 20, afterSequence = 0): PendingChannelMessage[] {
    return queryPendingMessages(this.db, limit, afterSequence)
  }
  /** Each frozen recipient is ordered; a new route or independent task never replays an older recipient's input. */
  heads(limit = 20, afterSequence = 0): PendingChannelMessage[] {
    return queryHeadMessages(this.db, limit, afterSequence)
  }
  claim(key: string, claim: IngressClaim): boolean {
    return (
      this.db
        .prepare(
          "UPDATE channel_messages SET phase='dispatching',claim=?,recovery_seq=? WHERE id=? AND phase='received' AND recipient=?"
        )
        .run(claimJson(claim), claim.fromSeq ?? 0, key, recipientJson(claim)).changes === 1
    )
  }
  admit(key: string, claim: IngressClaim, nativeMessageId: string): boolean {
    if (!isValidChannelId(nativeMessageId)) {
      throw Error('原生收件回执无效')
    }
    const serializedClaim = claimJson(claim)
    const changed =
      this.db
        .prepare(
          "UPDATE channel_messages SET phase='admitted',native_message=?,event=NULL,bytes=0 WHERE id=? AND phase IN ('dispatching','uncertain') AND claim=?"
        )
        .run(nativeMessageId, key, serializedClaim).changes === 1
    if (changed) {
      return true
    }
    const previous = this.db
      .prepare("SELECT claim,native_message FROM channel_messages WHERE id=? AND phase='admitted'")
      .get(key)
    return previous?.claim === serializedClaim && previous?.native_message === nativeMessageId
  }
  uncertain(key: string, claim: IngressClaim): boolean {
    return (
      this.db
        .prepare(
          "UPDATE channel_messages SET phase='uncertain' WHERE id=? AND phase='dispatching' AND claim=?"
        )
        .run(key, claimJson(claim)).changes === 1
    )
  }
  /** Call only after obtaining exclusive native consumer ownership; opening a DB never mutates in-flight work. */
  recoverInterrupted(epoch: string): number {
    if (!isValidChannelId(epoch)) {
      throw Error('接收生命周期标识无效')
    }
    this.db
      .prepare("UPDATE channel_controls SET status='uncertain' WHERE status='processing' AND epoch<>?")
      .run(epoch)
    this.db
      .prepare(
        "UPDATE channel_replies SET phase='uncertain' WHERE phase='sending' AND (epoch IS NULL OR epoch<>?)"
      )
      .run(epoch)
    return Number(
      this.db
        .prepare(
          "UPDATE channel_messages SET phase='uncertain' WHERE phase='dispatching' AND json_extract(claim,'$.epoch')<>?"
        )
        .run(epoch).changes
    )
  }
  uncertainInputs(limit = 20, afterSequence = 0) {
    return queryUncertainInputs(this.db, limit, afterSequence)
  }
  advanceRecovery(key: string, claim: IngressClaim, previous: number, next: number): boolean {
    if (!Number.isSafeInteger(previous) || !Number.isSafeInteger(next) || previous < 0 || next < previous) {
      throw Error('核对进度无效')
    }
    return (
      this.db
        .prepare(
          "UPDATE channel_messages SET recovery_seq=? WHERE id=? AND phase='uncertain' AND claim=? AND recovery_seq=?"
        )
        .run(next, key, claimJson(claim), previous).changes === 1
    )
  }
  receipt(key: string) {
    return queryReceipt(this.db, key)
  }
  /** Original task input owns its reply route, even when later continuation input is queued. */
  firstForSession(sessionId: string) {
    return queryFirstForSession(this.db, sessionId)
  }
  cancelPending(key: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE channel_messages SET phase='cancelled',event=NULL,bytes=0 WHERE id=? AND phase='received'"
        )
        .run(key).changes === 1
    )
  }
  cancelTarget(sessionId: string): number {
    if (!isValidChannelId(sessionId)) {
      throw Error('任务会话标识无效')
    }
    return Number(
      this.db
        .prepare(
          "UPDATE channel_messages SET phase='cancelled',event=NULL,bytes=0 WHERE phase='received' AND json_extract(recipient,'$.executionSessionId')=?"
        )
        .run(sessionId).changes
    )
  }
  claimControl(key: string, kind: string, epoch: string): boolean {
    if (!['approve', 'reject', 'answer'].includes(kind) || !isValidChannelId(epoch)) {
      throw Error('渠道控制请求无效')
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const changed =
        this.db
          .prepare("UPDATE channel_messages SET phase='control' WHERE id=? AND phase='received'")
          .run(key).changes === 1
      if (changed) {
        this.db
          .prepare("INSERT INTO channel_controls(id,kind,epoch,status) VALUES(?,?,?,'processing')")
          .run(key, kind, epoch)
      }
      this.db.exec('COMMIT')
      return changed
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  finishControl(key: string, status: 'accepted' | 'refused' | 'uncertain', result: unknown): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (
        this.db
          .prepare("UPDATE channel_controls SET status=?,result=? WHERE id=? AND status='processing'")
          .run(status, JSON.stringify(result), key).changes !== 1
      ) {
        throw Error('控制请求已结算或不存在')
      }
      if (status !== 'uncertain') {
        this.db
          .prepare("UPDATE channel_messages SET event=NULL,bytes=0 WHERE id=? AND phase='control'")
          .run(key)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  controls(limit = 20) {
    return queryControls(this.db, limit)
  }
  observedMembers(limit = 20) {
    return queryObservedMembers(this.db, limit)
  }
  observedDirectChats(limit = 50) {
    return queryObservedDirectChats(this.db, limit)
  }
  beginReply(callId: string, sourceId: string, sessionId: string, text: string, epoch?: string) {
    return startChannelReply(this.db, this.bounds, callId, sourceId, sessionId, text, epoch, false)
  }
  beginControlReply(sourceId: string, text: string, epoch: string) {
    return startChannelReply(
      this.db,
      this.bounds,
      'control-response',
      sourceId,
      'control:' + sourceId,
      text,
      epoch,
      true
    )
  }
  /** Durable, never-attempted output. Only beginReply may move it into sending. */
  queueReply(callId: string, sourceId: string, sessionId: string, text: string) {
    return startChannelReply(this.db, this.bounds, callId, sourceId, sessionId, text, undefined, false, true)
  }
  queuedReplies(limit = 100, afterSequence = 0) {
    return queryQueuedReplies(this.db, limit, afterSequence)
  }
  cancelQueuedReplies(sessionId: string): void {
    this.db
      .prepare("UPDATE channel_replies SET phase='cancelled',draft=NULL WHERE session=? AND phase='queued'")
      .run(sessionId)
  }
  outputScan(sessionId: string): { nextSeq: number; paused: boolean } {
    return queryOutputScan(this.db, sessionId)
  }
  advanceOutputScan(sessionId: string, nextSeq: number): void {
    if (!isValidChannelId(sessionId) || !Number.isSafeInteger(nextSeq) || nextSeq < 0) {
      throw Error('原生输出扫描位置无效')
    }
    this.db
      .prepare(
        'INSERT INTO channel_output_scan(session,next_seq,paused) VALUES(?,?,0) ON CONFLICT(session) DO UPDATE SET next_seq=max(next_seq,excluded.next_seq)'
      )
      .run(sessionId, nextSeq)
  }
  pauseOutputs(sessionId: string): void {
    if (!isValidChannelId(sessionId)) {
      throw Error('任务标识无效')
    }
    this.db
      .prepare(
        'INSERT INTO channel_output_scan(session,next_seq,paused) VALUES(?,0,1) ON CONFLICT(session) DO UPDATE SET paused=1'
      )
      .run(sessionId)
    this.cancelQueuedReplies(sessionId)
  }
  resumeOutputs(sessionId: string): void {
    this.db.prepare('UPDATE channel_output_scan SET paused=0 WHERE session=?').run(sessionId)
  }
  cancelQueuedReply(sessionId: string, sourceId: string, callId: string): void {
    this.db
      .prepare("UPDATE channel_replies SET phase='cancelled',draft=NULL WHERE id=? AND phase='queued'")
      .run(inboxHash([sessionId, sourceId, callId]))
  }
  retireQueuedInteractions(): void {
    this.db
      .prepare(
        "UPDATE channel_replies SET phase='cancelled',draft=NULL WHERE phase='queued' AND call_key LIKE 'interaction:%'"
      )
      .run()
  }
  finishReply(key: string, phase: 'sent' | 'uncertain' | 'refused', result: unknown): void {
    const data = JSON.stringify(result)
    if (typeof data !== 'string' || Buffer.byteLength(data) > 8192) {
      throw Error('回复回执超出容量')
    }
    if (
      this.db
        .prepare(
          "UPDATE channel_replies SET phase=?,result=?,draft=CASE WHEN ?='uncertain' THEN draft ELSE NULL END WHERE id=? AND phase='sending'"
        )
        .run(phase, data, phase, key).changes !== 1
    ) {
      throw Error('回复状态已变化，未覆盖旧回执')
    }
  }
  /** Only a verified pre-send transport refusal may return an attempt to the durable queue. */
  deferUnsentReply(key: string, epoch: string, code: 'bot-not-connected' | 'capability-unavailable'): void {
    if (!['bot-not-connected', 'capability-unavailable'].includes(code)) {
      throw Error('回复缺少发送前拒绝依据')
    }
    if (
      this.db
        .prepare(
          "UPDATE channel_replies SET phase='queued',result=? WHERE id=? AND phase='sending' AND epoch=? AND draft IS NOT NULL"
        )
        .run(JSON.stringify({ sent: false, code }), key, epoch).changes !== 1
    ) {
      throw Error('回复状态已变化，不能重新排队')
    }
  }
  pendingReplies(limit = 20, afterSequence = 0) {
    return queryPendingReplies(this.db, limit, afterSequence)
  }
  pendingReply(key: string) {
    return queryPendingReply(this.db, key)
  }
  counts() {
    return queryCounts(this.db)
  }
  resolveReply(key: string, revision: string, decision: 'sent' | 'release'): void {
    if (!['sent', 'release'].includes(decision)) {
      throw Error('回复核对决定无效')
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare("SELECT rowid AS seq,* FROM channel_replies WHERE id=? AND phase IN ('sending','uncertain')")
        .get(key)
      if (!row || inboxHash(row) !== revision) {
        throw Error('回复状态已变化，请刷新核对')
      }
      const result =
        decision === 'sent'
          ? { sent: true, confirmedBy: 'human' }
          : { outcome: 'unverified', newReplyAllowed: true, confirmedBy: 'human' }
      this.db
        .prepare('UPDATE channel_replies SET phase=?,result=?,draft=NULL WHERE id=?')
        .run(decision === 'sent' ? 'sent' : 'released', JSON.stringify(result), key)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  hasPendingMention(conversationId: string): boolean {
    return !!this.db
      .prepare(
        "SELECT id FROM channel_messages WHERE chat=? AND phase='received' AND json_extract(event,'$.mentioned')=1 LIMIT 1"
      )
      .get(conversationId)
  }
  hasConversation(conversationId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM channel_messages WHERE chat=? LIMIT 1').get(conversationId)
  }
  notices(
    limit = 100,
    includeAttempted = false,
    scope: { afterSeq?: number; roleId?: string; chatId?: string } = {}
  ) {
    return queryNotices(this.db, limit, includeAttempted, scope)
  }
  noticeAttempt(rows: ReadonlyArray<{ chatId: string; through: number; recipient: ChannelRecipient }>): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        if (!isValidChannelId(row.chatId) || !Number.isSafeInteger(row.through) || row.through < 1) {
          throw Error('通知游标无效')
        }
        this.db
          .prepare(
            'INSERT INTO channel_notice_cursor(chat,recipient,through_seq) VALUES(?,?,?) ON CONFLICT(chat,recipient) DO UPDATE SET through_seq=max(through_seq,excluded.through_seq)'
          )
          .run(row.chatId, recipientJson(row.recipient), row.through)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  retryNotices(): void {
    this.db.exec('DELETE FROM channel_notice_cursor')
  }
  conversations(limit = 100) {
    return queryConversations(this.db, limit)
  }
  retireRouteInputs(conversationId: string, recipient: ChannelRecipient): void {
    this.db
      .prepare(
        "UPDATE channel_messages SET phase='cancelled',event=NULL,bytes=0 WHERE chat=? AND phase='received' AND json_extract(recipient,'$.roleId')=? AND json_extract(recipient,'$.routeRevision')=?"
      )
      .run(conversationId, recipient.roleId, recipient.routeRevision)
  }
  close(): void {
    this.db.close()
  }
}
