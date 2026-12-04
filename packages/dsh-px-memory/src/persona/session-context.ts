import { nativeReader, type HistoryEvent } from '../history/history'
import { getHostService, type HostSessionHeader } from '../../../shared/host-contracts'
import type { MemoryStore } from './store'

export interface InspectedMemorySession {
  meta: HostSessionHeader
  events: readonly HistoryEvent[]
}

interface InspectableSessionController {
  inspect: (id: string) => Promise<InspectedMemorySession>
}

interface LiveSessionsService {
  get?: (id: string) => { header: HostSessionHeader } | undefined
}

/** Locked identities need only an immutable header for UI polling, not the full long conversation. */
export async function inspectMemorySession(
  host: unknown,
  identities: MemoryStore,
  id: string,
  needEvents = false
): Promise<InspectedMemorySession> {
  if (needEvents || !identities.read().bindings[id]?.locked) {
    const direct =
      host && typeof host === 'object' && 'sessionController' in host
        ? (host as { sessionController?: InspectableSessionController }).sessionController
        : undefined
    const controller = direct ?? getHostService<InspectableSessionController>(host, 'sessionController')
    return controller!.inspect(id)
  }
  const live = getHostService<LiveSessionsService>(host, 'sessions')?.get?.(id)
  if (live) {
    return { meta: live.header, events: [] }
  }
  const reader = (await nativeReader(host, id)) as {
    header: HostSessionHeader
    close?: () => Promise<void> | void
  }
  try {
    return { meta: reader.header, events: [] }
  } finally {
    await reader.close?.()
  }
}
