import type { HistoryEvent, NativeEventReader } from './history-record'

export interface NativeJobEvidence {
  jobId: string
  owner: string
  kind: 'bash' | 'pwsh'
  status: string
  outcome: 'success' | 'failure' | 'unknown'
  exitCode?: number
  detail?: string
  registrationSeq: number
  settlementSeq: number
  source: 'native-job-events'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

/** Follow native registration and settlement, not a status string in a tool's rendered prose. */
export async function nativeJobEvidence(
  reader: NativeEventReader,
  owner: string,
  beforeSeq: number,
  jobId: unknown,
  candidates: readonly number[] = [],
  signal?: AbortSignal
): Promise<NativeJobEvidence | undefined> {
  if (typeof jobId !== 'string' || !jobId || jobId.length > 200 || /[\r\n\0]/.test(jobId)) {
    return
  }
  let registered: { seq: number; data: Record<string, unknown> } | undefined
  let settled: { seq: number; data: Record<string, unknown> } | undefined
  const observe = (event: HistoryEvent | undefined) => {
    const data = asRecord(event?.data)
    if (!event || !data || event.seq > beforeSeq || data.jobId !== jobId || data.owner !== owner) {
      return
    }
    if (event.type === 'job/registered' && (!registered || event.seq > registered.seq)) {
      registered = { seq: event.seq, data }
    }
    if (event.type === 'job/settled' && (!settled || event.seq > settled.seq)) {
      settled = { seq: event.seq, data }
    }
  }
  for (const seq of candidates.slice(0, 32)) {
    signal?.throwIfAborted()
    if (Number.isSafeInteger(seq) && seq >= 0 && seq <= beforeSeq) {
      const page = await reader.read(seq, 1, { signal })
      observe(page.events[0])
    }
  }
  // Cache positions are only hints. Re-read authoritative events; without both receipts remain unverified.
  let cursor = beforeSeq
  for (let pages = 0; (!registered || !settled) && cursor >= 0 && pages < 64; pages++) {
    signal?.throwIfAborted()
    const start = Math.max(0, cursor - 255)
    const page = await reader.read(start, cursor - start + 1, { signal })
    for (const event of page.events) {
      observe(event)
    }
    cursor = start - 1
  }
  if (!registered || !settled) {
    return
  }
  const startedAt = registered.data.startedAt
  const finishedAt = settled.data.finishedAt
  const kind = registered.data.kind
  const status = settled.data.status
  if (
    registered.seq >= settled.seq ||
    typeof startedAt !== 'number' ||
    !Number.isSafeInteger(startedAt) ||
    startedAt < 0 ||
    typeof finishedAt !== 'number' ||
    !Number.isSafeInteger(finishedAt) ||
    finishedAt < startedAt ||
    startedAt !== settled.data.startedAt ||
    (kind !== 'bash' && kind !== 'pwsh') ||
    settled.data.kind !== kind ||
    (status !== 'completed' && status !== 'failed' && status !== 'killed') ||
    settled.data.producerReported !== true
  ) {
    return
  }
  // Native shell producers use completed even for a nonzero process exit.
  // Only the pinned producer's exact successful detail proves command success.
  const detail = typeof settled.data.detail === 'string' ? settled.data.detail : ''
  const exit = /^exit code: (-?\d+)(?:; (.*))?$/.exec(detail)
  const exitCode = exit && Number.isSafeInteger(Number(exit[1])) ? Number(exit[1]) : undefined
  const outcome: NativeJobEvidence['outcome'] =
    status !== 'completed' ||
    (exitCode !== undefined && exitCode !== 0) ||
    Boolean(exit && exit[2]?.includes('[sandbox:'))
      ? 'failure'
      : exitCode === 0 && exit?.[2] === undefined
        ? 'success'
        : 'unknown'
  return {
    jobId,
    owner,
    kind,
    status,
    outcome,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(detail ? { detail: detail.slice(0, 1000) } : {}),
    registrationSeq: registered.seq,
    settlementSeq: settled.seq,
    source: 'native-job-events' as const
  }
}
