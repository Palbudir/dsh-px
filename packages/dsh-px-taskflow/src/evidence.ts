/** Fold persisted DSH facts; never execute a command or infer test success from a tool return. */
import { CommandGuidanceIndex } from './command-guidance'
import {
  assertValidCheckpoint,
  buildEvidenceDetail,
  buildReview,
  clip,
  currentWorkInput,
  extractText,
  INTERNAL_TOOLS,
  isRecord,
  nativeWorkChanged,
  parseJson,
  readCheckpoint,
  type Checkpoint,
  type Event,
  type EvidenceDetail,
  type EvidenceOptions,
  type Execution,
  type Folded,
  type ReviewOptions,
  type TaskReview
} from './evidence-detail'

export {
  currentWorkInput,
  integerOption,
  nativeWorkChanged,
  readCheckpoint,
  type Checkpoint,
  type Event,
  type EvidenceDetail,
  type EvidenceOptions,
  type Execution,
  type Outcome,
  type ReviewOptions,
  type TaskReview
} from './evidence-detail'

const READ_TOOLS = new Set(
  'read ls list glob grep search web_search web_fetch present job_output job_list task_review task_state task_evidence'.split(
    ' '
  )
)
const WRITE_TOOLS = new Set(['write', 'edit'])
const COMMAND_TOOLS = new Set(['pwsh', 'bash', 'shell'])

function effectOf(tool: string, args: Record<string, unknown>): Execution['effect'] {
  if (READ_TOOLS.has(tool) || (tool === 'str_replace_editor' && args.command === 'view')) {
    return 'read'
  }
  if (
    WRITE_TOOLS.has(tool) ||
    (tool === 'str_replace_editor' &&
      typeof args.command === 'string' &&
      ['create', 'str_replace', 'insert', 'undo_edit'].includes(args.command))
  ) {
    return 'write'
  }
  return 'unknown'
}
function resultStatus(
  tool: string,
  text: string,
  isError: boolean
): Pick<Execution, 'outcome' | 'outcomeSource'> {
  // The host renders TOOL_ABORTED errors using this exact message. A successful read of that text is not a cancellation.
  if (isError && /^(?:Error:\s*)?tool call aborted\s*$/i.test(text)) {
    return { outcome: 'cancelled', outcomeSource: 'tool' }
  }
  if (isError) {
    return { outcome: 'error', outcomeSource: 'tool' }
  }
  if (COMMAND_TOOLS.has(tool)) {
    // Only the terminal marker block of command tools is interpreted. Persisted text cannot authenticate a marker printed by the command itself.
    const markers = text.trimEnd().split(/\r?\n/).reverse()
    for (const line of markers) {
      if (!/^\[(?:exit code: -?\d+|timed out[^\]]*|killed by signal:[^\]]*|sandbox:[^\]]*)\]$/i.test(line)) {
        break
      }
      const exit = /^\[exit code: (-?\d+)\]$/i.exec(line)
      if (
        exit
          ? Number(exit[1]) !== 0
          : /^\[(?:timed out|killed by signal|sandbox: file access denied)/i.test(line)
      ) {
        return { outcome: 'error', outcomeSource: 'command_marker' }
      }
    }
  }
  return { outcome: 'returned', outcomeSource: 'tool' }
}
function emptyFold(): Folded {
  return {
    commands: new CommandGuidanceIndex(),
    calls: new Map(),
    relevant: [],
    checkpoint: null,
    pending: new Set(),
    activeTurn: false,
    changedFiles: new Map(),
    changedFileSet: new Set(),
    lastNonReadSeq: -1
  }
}
function resultBlocks(type: string, data: Record<string, unknown>): Record<string, unknown>[] {
  if (type !== 'tool/result') {
    return [data]
  }
  const message = isRecord(data.message) ? data.message : undefined
  if (message?.role === 'tool' && typeof message.toolCallId === 'string') {
    return [message]
  }
  if (!Array.isArray(message?.content)) {
    return []
  }
  return message.content.filter((b): b is Record<string, unknown> => isRecord(b) && b.type === 'tool-result')
}

/** Retains only execution evidence. An unchanged native snapshot costs no event replay. */
export class EvidenceIndex {
  private folded = emptyFold()
  private count = 0
  private first: Event | undefined
  private last: Event | undefined
  retainedChars = 0
  processedEvents = 0
  get cacheCost(): number {
    return this.retainedChars * 2 + this.folded.calls.size * 256 + this.folded.commands.cacheCost
  }
  update(events: readonly Event[]): this {
    if (
      events.length < this.count ||
      (this.count > 0 && (events[0] !== this.first || events[this.count - 1] !== this.last))
    ) {
      this.folded = emptyFold()
      this.count = 0
      this.retainedChars = 0
    }
    const { calls, pending, relevant } = this.folded
    for (let i = this.count; i < events.length; i++) {
      const event = events[i]
      this.processedEvents++
      const data = isRecord(event.data) ? event.data : {}
      if (nativeWorkChanged(event)) {
        this.folded.lastNonReadSeq = event.seq
      }
      if (event.type === 'user/message' && currentWorkInput(data.source)) {
        const text = extractText(data.content)
        if (text.trim()) {
          this.folded.latestRequest = {
            seq: event.seq,
            text: text.slice(0, 3000),
            truncated: text.length > 3000
          }
        }
      }
      this.folded.commands.observe(event.type, data)
      if (['turn/start', 'turn/end', 'session/end-seed'].includes(event.type)) {
        const reason = isRecord(data.reason) ? data.reason : undefined
        const innerReason = reason && isRecord(reason.reason) ? reason.reason : undefined
        const cancelled =
          event.type === 'turn/end' && reason?.kind === 'aborted' && innerReason?.kind === 'user'
        for (const call of pending) {
          call.outcome = cancelled ? 'cancelled' : 'interrupted'
          call.outcomeSource = 'turn'
        }
        pending.clear()
        this.folded.activeTurn = event.type === 'turn/start'
      }
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        const raw = typeof data.arguments === 'string' ? parseJson(data.arguments) : data.arguments
        const args = isRecord(raw) ? raw : {}
        const id = data.callId ?? data.subCallId
        if (typeof id !== 'string' || typeof data.name !== 'string') {
          continue
        }
        const effect = effectOf(data.name, args)
        this.folded.commands.start(id, data.name, args, event.seq)
        const previous = calls.get(id)
        if (previous) {
          pending.delete(previous)
          this.retainedChars -= previous.input.length + previous.outputLength
          const oldIndex = relevant.indexOf(previous)
          if (oldIndex >= 0) {
            relevant.splice(oldIndex, 1)
          }
        }
        const call: Execution = {
          id,
          seq: event.seq,
          tool: data.name,
          input: clip(args.command ?? args.description ?? args.path ?? args.file_path ?? '', 1200),
          file: effect === 'write' ? clip(args.path ?? args.file_path, 1000) || null : null,
          effect,
          outcome: 'running',
          outcomeSource: 'pending',
          output: '',
          outputLength: 0,
          outputTruncated: false,
          time: event.time,
          durationMs: null
        }
        calls.set(id, call)
        if (!INTERNAL_TOOLS.has(call.tool)) {
          relevant.push(call)
          if (call.effect !== 'read') {
            this.folded.lastNonReadSeq = call.seq
          }
        }
        this.retainedChars += call.input.length
        pending.add(call)
      }
      if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
        for (const block of resultBlocks(event.type, data)) {
          const callId = block.toolCallId ?? data.subCallId
          const call = typeof callId === 'string' ? calls.get(callId) : undefined
          if (!call) {
            continue
          }
          const text = extractText(block.content)
          Object.assign(call, resultStatus(call.tool, text, block.isError === true))
          this.folded.commands.finish(call.id, call.outcome, text)
          pending.delete(call)
          this.retainedChars += text.length - call.outputLength
          call.output = text
          call.outputLength = text.length
          call.durationMs = Math.max(0, event.time - call.time)
          if (call.file && call.outcome === 'returned') {
            this.folded.changedFileSet.add(call.file)
            this.folded.changedFiles.delete(call.file)
            this.folded.changedFiles.set(call.file, call.seq)
            if (this.folded.changedFiles.size > 200) {
              this.folded.changedFiles.delete(this.folded.changedFiles.keys().next().value!)
            }
          }
          if (call.tool === 'task_checkpoint' && call.outcome === 'returned') {
            const value = readCheckpoint(parseJson(text).checkpoint)
            if (value) {
              this.folded.checkpoint = { ...value, seq: event.seq, time: event.time }
            }
          }
        }
      }
    }
    this.count = events.length
    this.first = events[0]
    this.last = events.at(-1)
    return this
  }
  snapshot(): Folded {
    return this.folded
  }
}

const indexes = new WeakMap<readonly Event[], EvidenceIndex>()
function foldEvents(events: readonly Event[] | EvidenceIndex): Folded {
  if (events instanceof EvidenceIndex) {
    return events.snapshot()
  }
  let index = indexes.get(events)
  if (!index) {
    index = new EvidenceIndex()
    indexes.set(events, index)
  }
  return index.update(events).snapshot()
}
export function reviewEvents(
  events: readonly Event[] | EvidenceIndex,
  live = true,
  options: ReviewOptions = {}
): TaskReview {
  return buildReview(foldEvents(events), live, options)
}
export function evidenceDetail(
  events: readonly Event[] | EvidenceIndex,
  id: string,
  live = true,
  options: EvidenceOptions = {}
): EvidenceDetail | null {
  return buildEvidenceDetail(foldEvents(events), id, live, options)
}
export function validateCheckpoint(args: unknown, events: readonly Event[] | EvidenceIndex): Checkpoint {
  return assertValidCheckpoint(args, foldEvents(events))
}
