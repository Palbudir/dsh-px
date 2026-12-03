import { nativeReader, service } from '../history/history'
import { conversationalSource } from '../../../shared/channel-source'

interface TurnBoundaryProjectionService {
  stateOf?: (session: unknown, name: string) => { openTurnStartSeq?: unknown } | undefined
}

interface SessionEventBlock {
  type?: unknown
  text?: unknown
}

interface SessionEventRecord {
  seq: number
  type?: unknown
  data?: {
    source?: unknown
    content?: SessionEventBlock[]
  }
}

interface NativeEventReader {
  read: (
    start: number,
    limit: number,
    options: { signal: AbortSignal }
  ) => Promise<{ events: SessionEventRecord[] }>
  close: () => Promise<void> | void
}

export interface MemoryEvidenceAgent {
  session: {
    id: string
  }
}

type EvidenceHost = Parameters<typeof nativeReader>[0] & Parameters<typeof service>[0]

/** Best-effort association with this turn's actual user input; absence remains explicitly unverified. */
export async function currentMemoryEvidence(
  host: EvidenceHost,
  agent: MemoryEvidenceAgent,
  signal: AbortSignal
): Promise<Array<{ sessionId: string; seq: number }>> {
  const projections = service(host, 'sessionProjections') as TurnBoundaryProjectionService | undefined
  const start = projections?.stateOf?.(agent.session, 'turnBoundary')?.openTurnStartSeq
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) {
    return []
  }
  let reader: NativeEventReader | undefined
  try {
    reader = (await nativeReader(host, agent.session.id, signal)) as NativeEventReader
    const page = await reader.read(start, 128, { signal })
    return page.events
      .filter(
        (event) =>
          event.type === 'user/message' &&
          conversationalSource(event.data?.source) &&
          Boolean(
            event.data?.content?.some(
              (block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim()
            )
          )
      )
      .slice(0, 6)
      .map((event) => ({ sessionId: agent.session.id, seq: event.seq }))
  } catch {
    signal.throwIfAborted()
    return []
  } finally {
    await reader?.close()
  }
}
