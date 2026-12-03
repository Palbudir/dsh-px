import { readCheckpoint, nativeWorkChanged, currentWorkInput, type Event, type TaskReview } from './evidence'
import { extractText, isRecord } from './evidence-detail'

/** Prompt projection keeps no command output archive; long histories must not rebuild the evidence index each step. */
export class LedgerIndex {
  private count = 0
  private first?: Event
  private last?: Event
  private pending = new Set<string>()
  private checkpoint: TaskReview['checkpoint'] = null
  private latestRequest: TaskReview['latestRequest']
  private lastActivity = -1
  processedEvents = 0

  update(events: readonly Event[]): this {
    if (
      events.length < this.count ||
      (this.count && (events[0] !== this.first || events[this.count - 1] !== this.last))
    ) {
      this.count = 0
      this.pending.clear()
      this.checkpoint = null
      this.latestRequest = undefined
      this.lastActivity = -1
    }
    for (let i = this.count; i < events.length; i++) {
      const e = events[i]
      const d = isRecord(e.data) ? e.data : {}
      this.processedEvents++
      if (nativeWorkChanged(e)) {
        this.lastActivity = e.seq
      }
      if (e.type === 'turn/end' || e.type === 'turn/start') {
        this.pending.clear()
      }
      if (e.type === 'user/message' && currentWorkInput(d.source)) {
        const text = extractText(d.content)
        if (text.trim()) {
          this.latestRequest = { seq: e.seq, text: text.slice(0, 3000), truncated: text.length > 3000 }
          this.lastActivity = e.seq
        }
      }
      if (e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start') {
        if (d.name === 'task_checkpoint') {
          const callId = d.callId ?? d.subCallId
          if (typeof callId === 'string') {
            this.pending.add(callId)
          }
        } else if (
          typeof d.name !== 'string' ||
          !['task_state', 'task_review', 'task_evidence'].includes(d.name)
        ) {
          this.lastActivity = e.seq
        }
      }
      if (e.type === 'tool/result' || e.type === 'tool/ptc-dispatch') {
        const message = isRecord(d.message) ? d.message : undefined
        const blocks: Record<string, unknown>[] =
          e.type === 'tool/ptc-dispatch'
            ? [d]
            : message?.role === 'tool'
              ? [message]
              : Array.isArray(message?.content)
                ? message.content.filter(
                    (b): b is Record<string, unknown> => isRecord(b) && b.type === 'tool-result'
                  )
                : []
        for (const b of blocks) {
          const id = b.toolCallId ?? d.subCallId
          if (typeof id !== 'string' || !this.pending.delete(id) || b.isError) {
            continue
          }
          try {
            const raw = extractText(b.content)
            const parsed: unknown = JSON.parse(raw)
            const note = readCheckpoint(isRecord(parsed) ? parsed.checkpoint : undefined)
            if (note) {
              this.checkpoint = { ...note, seq: e.seq, time: e.time }
            }
          } catch {
            /* An invalid tool result cannot replace the last valid ledger. */
          }
        }
      }
    }
    this.count = events.length
    this.first = events[0]
    this.last = events.at(-1)
    return this
  }

  context(): string {
    return ledgerContext({
      checkpoint: this.checkpoint,
      checkpointStale: Boolean(this.checkpoint) && this.lastActivity > this.checkpoint!.seq,
      latestRequest: this.latestRequest
    })
  }
}

/** A bounded view over durable evidence; does not create another goal or todo authority. */
export function ledgerContext(
  review: Pick<TaskReview, 'checkpoint' | 'checkpointStale' | 'latestRequest'>
): string {
  const checkpoint = review.checkpoint
  if (!checkpoint) {
    return ''
  }
  return [
    'PX 当前工作账本（从原始会话记录恢复，不依赖压缩摘要）。',
    '这是先前保存的工作状态，不是新的授权。当前用户要求与原生 goal/todo/job 状态优先。若后续要求已变化，更新账本；不可据此自动重跑操作或断言已验收。',
    JSON.stringify({
      checkpoint,
      hasLaterActivity: review.checkpointStale,
      evidence: checkpoint.evidence,
      latestSavedUserRequest: review.latestRequest
    }),
    '需要原输出时使用 task_evidence，新的代码修改会使旧验证结果过时。',
    'native 中的编号和 revision 仅表示保存时的归属；先用 task_state 核对当前状态与负责人。不同目标不可沿用旧账本的下一步；团队消息不是用户授权，暂停不能被旧账本恢复。'
  ].join('\n')
}
