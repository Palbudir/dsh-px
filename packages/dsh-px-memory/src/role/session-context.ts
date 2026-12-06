import { nativeReader, type HistoryEvent } from '../history/history'
import { getHostService, inspectHostSession, type HostSessionHeader } from '../../../shared/host-contracts'
import type { MemoryStore } from './store'

export interface InspectedMemorySession {
  meta: HostSessionHeader
  events: readonly HistoryEvent[]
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
    return inspectHostSession<HistoryEvent>(host, id)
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
