import type { CommandGuidance, CommandGuidanceIndex } from './command-guidance'
import { channelMessageOrigin } from '../../shared/channel-source'

/** Ambient channel context and teammate advice are not a new user request. */
export function currentWorkInput(source: unknown): boolean {
  const origin = channelMessageOrigin(source)
  return (
    (isRecord(source) && source.kind === 'user') || (origin !== undefined && origin.delivery !== 'context')
  )
}

export interface Event {
  seq: number
  time: number
  type: string
  data: unknown
}
export interface Checkpoint {
  goal: string
  summary: string
  nextStep: string
  state: 'working' | 'blocked' | 'ready_for_review'
  evidence: string[]
  constraints?: string
  decisions?: string
  /** Captured by the host, not model-supplied status. References a native owner at save time only. */
  native?: {
    goal?: { id: string; revision: number }
    team?: { id: string; tasks: Array<{ id: string; revision: number }> }
  }
}
export type Outcome = 'returned' | 'error' | 'cancelled' | 'interrupted' | 'running'
export interface Execution {
  id: string
  seq: number
  tool: string
  input: string
  file: string | null
  effect: 'read' | 'write' | 'unknown'
  outcome: Outcome
  outcomeSource: 'tool' | 'command_marker' | 'turn' | 'pending'
  output: string
  outputLength: number
  outputTruncated: boolean
  time: number
  durationMs: number | null
}
export interface ReviewOptions {
  beforeSeq?: number
  limit?: number
}
export interface EvidenceOptions {
  offset?: number
  maxChars?: number
}
export interface TaskReview {
  latestRequest?: { seq: number; text: string; truncated: boolean }
  checkpoint: (Checkpoint & { seq: number; time: number }) | null
  executions: Execution[]
  referencedExecutions: Execution[]
  total: number
  truncated: boolean
  nextBeforeSeq: number | null
  changedFiles: string[]
  changedFilesTotal: number
  changedFilesTruncated: boolean
  checkpointStale: boolean
}
export interface EvidenceDetail extends Execution {
  outputOffset: number
  nextOutputOffset: number | null
  commandGuidance?: CommandGuidance
}
export interface Folded {
  latestRequest?: TaskReview['latestRequest']
  commands: CommandGuidanceIndex
  calls: Map<string, Execution>
  relevant: Execution[]
  checkpoint: TaskReview['checkpoint']
  pending: Set<Execution>
  activeTurn: boolean
  changedFiles: Map<string, number>
  changedFileSet: Set<string>
  lastNonReadSeq: number
}

export const INTERNAL_TOOLS = new Set(['task_state', 'task_review', 'task_evidence', 'task_checkpoint'])
const NATIVE_CHANGE_EVENTS = new Set([
  'goal/change',
  'job/registered',
  'job/settled',
  'team/task',
  'team/member',
  'team/message/queued',
  'team/message/delivered'
])
const NATIVE_MESSAGE_KINDS = new Set(['team-message', 'agent-message', 'subagent-settled', 'job-settled'])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}
export function clip(value: unknown, length: number): string {
  return typeof value === 'string' ? value.slice(0, length) : ''
}
export function parseJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
export function extractText(content: unknown): string {
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const item of content) {
    if (isRecord(item) && item.type === 'text') {
      parts.push(typeof item.text === 'string' ? item.text : String(item.text ?? ''))
    }
  }
  return parts.join('\n')
}
/** Native state changes and teammate receipts can obsolete a ledger without a lead tool call. */
export function nativeWorkChanged(event: Event): boolean {
  const data = isRecord(event.data) ? event.data : undefined
  const source = data && isRecord(data.source) ? data.source : undefined
  return (
    NATIVE_CHANGE_EVENTS.has(event.type) ||
    (event.type === 'user/message' &&
      typeof source?.kind === 'string' &&
      NATIVE_MESSAGE_KINDS.has(source.kind))
  )
}
export function integerOption(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) {
    return fallback
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error('分页参数无效')
  }
  return value
}
export function readCheckpoint(value: unknown): Checkpoint | null {
  if (!isRecord(value)) {
    return null
  }
  const v = value as Partial<Checkpoint>
  if (
    ![v.goal, v.summary, v.nextStep].every((x) => typeof x === 'string' && x.length <= 4000) ||
    !v.goal!.trim() ||
    !v.summary!.trim() ||
    !v.state ||
    !['working', 'blocked', 'ready_for_review'].includes(v.state) ||
    !Array.isArray(v.evidence) ||
    v.evidence.length > 20 ||
    !v.evidence.every((x) => typeof x === 'string' && x.length <= 200)
  ) {
    return null
  }
  if (
    [v.constraints, v.decisions].some((x) => x !== undefined && (typeof x !== 'string' || x.length > 2000))
  ) {
    return null
  }
  if (v.state !== 'ready_for_review' && !v.nextStep!.trim()) {
    return null
  }
  const ref = (x: unknown): x is { id: string; revision: number } =>
    isRecord(x) &&
    typeof x.id === 'string' &&
    x.id.length > 0 &&
    x.id.length <= 200 &&
    typeof x.revision === 'number' &&
    Number.isSafeInteger(x.revision) &&
    x.revision >= 0
  if (
    v.native !== undefined &&
    (!isRecord(v.native) ||
      (v.native.goal !== undefined && !ref(v.native.goal)) ||
      (v.native.team !== undefined &&
        (!isRecord(v.native.team) ||
          typeof v.native.team.id !== 'string' ||
          !v.native.team.id.trim() ||
          v.native.team.id.length > 200 ||
          !Array.isArray(v.native.team.tasks) ||
          v.native.team.tasks.length > 10 ||
          !v.native.team.tasks.every(ref))))
  ) {
    return null
  }
  return {
    goal: v.goal!,
    summary: v.summary!,
    nextStep: v.nextStep!,
    state: v.state,
    evidence: [...new Set(v.evidence)],
    ...(v.constraints === undefined ? {} : { constraints: v.constraints }),
    ...(v.decisions === undefined ? {} : { decisions: v.decisions }),
    ...(v.native === undefined
      ? {}
      : {
          native: {
            ...(v.native.goal ? { goal: { id: v.native.goal.id, revision: v.native.goal.revision } } : {}),
            ...(v.native.team
              ? {
                  team: {
                    id: v.native.team.id,
                    tasks: v.native.team.tasks.map(({ id, revision }) => ({ id, revision }))
                  }
                }
              : {})
          }
        })
  }
}
function visibleCall(call: Execution, fold: Folded, live: boolean): Execution {
  return (!fold.activeTurn || !live) && fold.pending.has(call)
    ? { ...call, outcome: 'interrupted', outcomeSource: 'turn' }
    : call
}
function summary(call: Execution): Execution {
  return {
    ...call,
    input: clip(call.input, 180),
    output: clip(call.output, 240),
    outputTruncated: call.outputLength > 240
  }
}
export function buildReview(folded: Folded, live: boolean, options: ReviewOptions = {}): TaskReview {
  const limit = integerOption(options.limit, 20, 1, 50)
  const before = integerOption(options.beforeSeq, Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER)
  const { relevant, checkpoint } = folded
  let lo = 0
  let hi = relevant.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (relevant[mid].seq < before) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  const start = Math.max(0, lo - limit)
  const page = relevant.slice(start, lo)
  return {
    ...(folded.latestRequest ? { latestRequest: folded.latestRequest } : {}),
    checkpoint,
    executions: page.map((call) => summary(visibleCall(call, folded, live))),
    referencedExecutions: checkpoint
      ? checkpoint.evidence.flatMap((id) => {
          const call = folded.calls.get(id)
          return call && !INTERNAL_TOOLS.has(call.tool) ? [summary(visibleCall(call, folded, live))] : []
        })
      : [],
    total: relevant.length,
    truncated: start > 0,
    nextBeforeSeq: start > 0 ? page[0].seq : null,
    changedFiles: [...folded.changedFiles.keys()],
    changedFilesTotal: folded.changedFileSet.size,
    changedFilesTruncated: folded.changedFileSet.size > folded.changedFiles.size,
    checkpointStale: Boolean(
      checkpoint && Math.max(folded.lastNonReadSeq, folded.latestRequest?.seq ?? -1) > checkpoint.seq
    )
  }
}
export function buildEvidenceDetail(
  folded: Folded,
  id: string,
  live: boolean,
  options: EvidenceOptions = {}
): EvidenceDetail | null {
  if (typeof id !== 'string' || !id || id.length > 200) {
    throw new Error('执行编号无效')
  }
  const offset = integerOption(options.offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const size = integerOption(options.maxChars, 4000, 1, 8000)
  const source = folded.calls.get(id)
  if (!source || INTERNAL_TOOLS.has(source.tool)) {
    return null
  }
  const call = visibleCall(source, folded, live)
  const next = offset + size < call.outputLength ? offset + size : null
  const commandGuidance = folded.commands.guidance(id)
  return {
    ...call,
    output: call.output.slice(offset, offset + size),
    outputOffset: offset,
    outputTruncated: offset > 0 || next !== null,
    nextOutputOffset: next,
    ...(commandGuidance ? { commandGuidance } : {})
  }
}
export function assertValidCheckpoint(args: unknown, folded: Folded): Checkpoint {
  const checkpoint = readCheckpoint(args)
  if (!checkpoint) {
    throw new Error('任务记录格式无效；进行中或阻塞时必须填写下一步。')
  }
  for (const id of checkpoint.evidence) {
    const call = folded.calls.get(id)
    if (!call || INTERNAL_TOOLS.has(call.tool) || !['returned', 'error'].includes(call.outcome)) {
      throw new Error(`证据 ${id} 不存在，或没有已结算结果；请先 task_review / task_evidence 核对。`)
    }
  }
  if (checkpoint.state === 'ready_for_review' && checkpoint.evidence.length === 0) {
    throw new Error('交付前至少引用一条实际执行记录；这不是测试覆盖率或代码正确性的保证。')
  }
  return checkpoint
}
