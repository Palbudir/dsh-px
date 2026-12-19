/**
 * Bounded LRU handle tracker and payload inspection helpers for PX's CUA Hard Safety Guard.
 */
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { deniedWindow, launchDecision, type LaunchFolders } from './policy'

const MAX_TRACKED_HANDLES = 512

export interface TrackedCuaHandle {
  appName: string
  title?: string
  deniedReason?: string
  updatedAt: number
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function selectorTarget(method: string, params: Record<string, unknown>): string | undefined {
  if (method === 'getApp') {
    return nonEmptyString(params.selector)
  }
  if (method === 'findApps') {
    return nonEmptyString(params.query)
  }
  return undefined
}

export function extractKeyInputs(params: Record<string, unknown>): string[] {
  const keys: string[] = []
  if (typeof params.key === 'string' && params.key.trim()) {
    keys.push(params.key)
  }
  if (Array.isArray(params.keys)) {
    for (const item of params.keys) {
      if (typeof item === 'string' && item.trim()) {
        keys.push(item)
      }
    }
  }
  if (Array.isArray(params.modifiers)) {
    for (const item of params.modifiers) {
      if (typeof item === 'string' && item.trim()) {
        keys.push(item)
      }
    }
  }
  return keys
}

export function evaluateCandidateDenial(
  candidates: ReadonlyArray<string | undefined>,
  title: string | undefined,
  folders: LaunchFolders
): string | undefined {
  for (const raw of candidates) {
    const value = raw?.trim()
    if (!value) {
      continue
    }
    const byWindow = deniedWindow({ appName: value, title })
    if (byWindow) {
      return byWindow
    }
    const decision = launchDecision({ name: value, path: value }, folders)
    if (decision.kind === 'deny') {
      return decision.reason
    }
  }
  if (title) {
    const byTitle = deniedWindow({ appName: '', title })
    if (byTitle) {
      return byTitle
    }
  }
  return undefined
}

export function blockDecision(reason: string, code: string): PostToolDecision {
  const text = `PX 安全护栏已拦截受保护的应用或窗口：${reason}。该句柄已被禁用，请停止对其操作。`
  return {
    kind: 'block',
    feedback: [{ type: 'text', text }],
    info: { name: 'ComputerUseRefusal', code, reason }
  }
}

/** Bounded LRU map (`max 512`) tracking CUA `appHandle` identities and monotonic denial state. */
export class CuaHandleTracker {
  private readonly entries = new Map<string, TrackedCuaHandle>()

  constructor(private readonly maxEntries = MAX_TRACKED_HANDLES) {}

  private key(sessionId: string | undefined, appHandle: string): string {
    return `${sessionId ?? ''}\0${appHandle}`
  }

  get(sessionId: string | undefined, appHandle: string): TrackedCuaHandle | undefined {
    const k = this.key(sessionId, appHandle)
    const found = this.entries.get(k)
    if (!found) {
      return undefined
    }
    this.entries.delete(k)
    this.entries.set(k, found)
    return found
  }

  record(
    sessionId: string | undefined,
    appHandle: string,
    update: { appName?: string; title?: string; deniedReason?: string }
  ): TrackedCuaHandle {
    const k = this.key(sessionId, appHandle)
    const prev = this.entries.get(k)
    const appName = update.appName?.trim() || prev?.appName || ''
    const title = update.title?.trim() || prev?.title
    const computedDenied = prev?.deniedReason ?? update.deniedReason ?? deniedWindow({ appName, title })
    const entry: TrackedCuaHandle = {
      appName,
      ...(title ? { title } : {}),
      ...(computedDenied ? { deniedReason: computedDenied } : {}),
      updatedAt: Date.now()
    }
    this.entries.delete(k)
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) {
        this.entries.delete(oldest)
      }
    }
    this.entries.set(k, entry)
    return entry
  }

  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k)
      }
    }
  }

  counts(): { tracked: number; blocked: number } {
    let blocked = 0
    for (const entry of this.entries.values()) {
      if (entry.deniedReason) {
        blocked++
      }
    }
    return { tracked: this.entries.size, blocked }
  }

  clear(): void {
    this.entries.clear()
  }
}

export function inspectWindowRows(
  tracker: CuaHandleTracker,
  sessionId: string | undefined,
  appHandle: string | undefined,
  rows: readonly unknown[],
  folders: LaunchFolders
): string | undefined {
  let firstName: string | undefined
  let firstTitle: string | undefined
  for (const raw of rows) {
    const row = asRecord(raw)
    if (!row) {
      continue
    }
    const appName = nonEmptyString(row.appName) ?? nonEmptyString(row.name) ?? ''
    const title = nonEmptyString(row.title) ?? nonEmptyString(row.displayName)
    if (!firstName && appName) {
      firstName = appName
    }
    if (!firstTitle && title) {
      firstTitle = title
    }
    const reason = evaluateCandidateDenial([appName, nonEmptyString(row.executablePath)], title, folders)
    if (reason) {
      if (appHandle) {
        tracker.record(sessionId, appHandle, { appName, title, deniedReason: reason })
      }
      return reason
    }
  }
  if (appHandle && (firstName || firstTitle)) {
    tracker.record(sessionId, appHandle, { appName: firstName, title: firstTitle })
  }
  return undefined
}

export function filterDiscoveredApps(
  tracker: CuaHandleTracker,
  sessionId: string | undefined,
  items: readonly unknown[],
  folders: LaunchFolders
): { allowed: JsonValue[]; deniedReasons: string[] } {
  const allowed: JsonValue[] = []
  const deniedReasons: string[] = []
  for (const item of items) {
    const row = asRecord(item)
    if (!row) {
      allowed.push(item as JsonValue)
      continue
    }
    const name = nonEmptyString(row.name)
    const displayName = nonEmptyString(row.displayName)
    const id = nonEmptyString(row.id)
    const identity = nonEmptyString(row.identity)
    const bundleId = nonEmptyString(row.bundleId)
    const executablePath = nonEmptyString(row.executablePath) ?? nonEmptyString(row.path)
    const handle = nonEmptyString(row.appHandle)
    const reason = evaluateCandidateDenial(
      [name, displayName, id, identity, bundleId, executablePath],
      displayName ?? name,
      folders
    )
    if (reason) {
      deniedReasons.push(reason)
      if (handle) {
        tracker.record(sessionId, handle, {
          appName: executablePath ?? name ?? id ?? '',
          title: displayName ?? name,
          deniedReason: reason
        })
      }
    } else {
      if (handle) {
        tracker.record(sessionId, handle, {
          appName: executablePath ?? name ?? id ?? '',
          title: displayName ?? name
        })
      }
      allowed.push(item as JsonValue)
    }
  }
  return { allowed, deniedReasons }
}
