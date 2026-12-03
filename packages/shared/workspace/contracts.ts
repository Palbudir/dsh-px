/** Wire contracts shared by the workspace host and feature panels. */
export interface RecordEvent {
  seq: number
  time: number
  type: string
  data: unknown
}

export interface Message {
  id: string
  seq: number
  time: number
  role: 'user' | 'assistant'
  text: string
}

export interface Artifact {
  path: string
  description: string
  time: number
  seq: number
}

export interface Annotation {
  id: string
  sessionId: string
  messageId: string
  seq: number
  role: Message['role']
  sourceHash: string
  quote: string
  note: string
  updatedAt: number
}

export type Timing =
  { kind: 'once'; at: number } | { kind: 'interval'; minutes: number } | { kind: 'daily'; time: string }

export interface Dispatch {
  requestId: string
  time: number
  status:
    'dispatching' | 'queued' | 'uncertain' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  detail?: string
  turn?: number
  startedAt?: number
  finishedAt?: number
}

export interface Schedule {
  id: string
  title: string
  sessionId: string
  prompt: string
  timing: Timing
  enabled: boolean
  nextAt: number | null
  timeZone: string
  history: Dispatch[]
  updatedAt: number
}

export interface WorkspaceState {
  version: 1
  annotations: Annotation[]
  schedules: Schedule[]
}

export type WorkspaceFeature = 'artifacts' | 'annotations' | 'schedules'

export interface WorkspaceFeatureContext {
  effect: (fn: () => () => void, label: string) => void
  pxWorkspace: { mount: (owner: WorkspaceFeatureContext, feature: WorkspaceFeature) => void }
}

export interface Content {
  messages: Message[]
  nextBefore: number | null
  artifacts: Artifact[]
  artifactTotal: number
  nextArtifactBefore: string | null
}

export interface Snapshot<T> {
  getSnapshot: () => T
  subscribe: (cb: () => void) => () => void
}

export interface SessionRow {
  id: string
  displayTitle: string
  title?: string
  cwd?: string
  origin?: string
  parentId?: string
  blank?: boolean
  running: boolean
  completed?: boolean
  retainedBy?: Readonly<Record<string, number>>
}

export interface SessionList {
  current?: string
  phase: string
  ids: string[]
  byId: Record<string, SessionRow>
  jobsBySession: Record<string, unknown[]>
}

export interface Scope {
  sessionId: string
  cwd?: string
}

export interface Panel {
  scope: Scope
  visible: boolean
  tab: { meta?: { messageId?: string } }
}

export interface SidebarTabDefinition {
  id: string
  title: string
  order?: number
  component: (props: Panel) => unknown
}

export interface Sidebar {
  registerTab: (tab: SidebarTabDefinition) => () => void
  openTab: (seed: { type: string; meta?: unknown }, scope?: Scope) => void
  openFile: (scope: Scope, path: string, title?: string) => void
  isTabEnabled: (type: string) => boolean
  getTab: (type: string) => unknown
  subscribe: (cb: () => void) => () => void
  getSnapshot: () => unknown
  subscribeState: (cb: () => void) => () => void
}

export interface PanelCapabilities {
  sidebar?: Sidebar
  terminal?: {
    openTabIn: (sessionId: string, kind: string, options?: { revealIfOpened?: boolean }) => void
  }
  nativeTabs?: {
    get: (kind: string) => unknown
    subscribe: (cb: () => void) => () => void
  }
}

export interface WorkspaceSlots {
  inject: (name: string, fn: () => unknown) => unknown
  register: (entry: Record<string, unknown>, component: (props: never) => unknown) => unknown
}

export interface SessionScope {
  bail: (scope: SessionScope, event: string, payload: unknown) => unknown
}

export interface WorkspaceInjectedHost {
  sidebarRight: {
    openTabIn: (
      sessionId: string,
      kind: string,
      options?: { params?: unknown; revealIfOpened?: boolean }
    ) => void
    openResourceIn: (sessionId: string, address: string) => void
  }
  sidebarRightTabs: {
    register: (definition: {
      id: string
      kind: string
      title: () => string
      guide: Array<{ id: string; order: number; title: () => string }>
    }) => () => void
    get: (kind: string) => unknown
    entries: () => readonly unknown[]
    subscribe: (listener: () => void) => () => void
  }
  uiConversation: {
    binding(id: string): {
      target(name: 'chat'): {
        getSnapshot(): { nodes: { get(key: string): unknown } } | undefined
      }
    }
  }
  inputTriggers: {
    registerSource: (source: Record<string, unknown>) => () => void
  }
  slots: {
    inject: (name: string, register: () => unknown) => unknown
    register: (entry: Record<string, unknown>, component: (props: never) => unknown) => unknown
  }
  effect: (register: () => () => void, label: string) => void
}

export interface Client {
  sessions: {
    list: Snapshot<SessionList>
    scope: (id: string) => SessionScope | undefined
    clear?: () => void
  }
  layout?: {
    panelInfo?: Snapshot<{ activePanelId: string | null }>
    selectPanel: (id: string | null) => void
  }
  uiWorkspace: { openSession: (id: string) => void; startSession: () => void }
  conversation: {
    input: {
      for: (ctx: unknown) => {
        state: Snapshot<{ draft: string; draftRev: number; phase: string }>
        notify: (level: 'info' | 'error', text: string) => void
        updateDraft?: (next: string, selection?: { start: number; end: number }) => void
        insert?: (text: string) => void
      }
    }
  }
  capabilities: Snapshot<PanelCapabilities>
  inject: (services: string[], callback: (ctx: WorkspaceInjectedHost) => void) => unknown
  slots: WorkspaceSlots
  effect: (fn: () => () => void, name?: string) => void
}

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

export function validNoteDraft(value: { source: unknown; editing: unknown }): boolean {
  const source = value.source
  if (
    source !== null &&
    (!record(source) ||
      typeof source.id !== 'string' ||
      typeof source.text !== 'string' ||
      !finite(source.seq) ||
      !finite(source.length) ||
      !finite(source.offset) ||
      (source.nextOffset !== null && !finite(source.nextOffset)) ||
      !['user', 'assistant'].includes(String(source.role)))
  ) {
    return false
  }
  const editing = value.editing
  return (
    editing === null ||
    (record(editing) &&
      typeof editing.id === 'string' &&
      typeof editing.messageId === 'string' &&
      typeof editing.sessionId === 'string' &&
      typeof editing.quote === 'string' &&
      typeof editing.note === 'string' &&
      finite(editing.updatedAt))
  )
}

export function validScheduleDraft(value: { editing: unknown; kind: string }): boolean {
  if (!['once', 'interval', 'daily'].includes(value.kind)) {
    return false
  }
  const editing = value.editing
  if (editing === null) {
    return true
  }
  if (
    !record(editing) ||
    typeof editing.id !== 'string' ||
    typeof editing.sessionId !== 'string' ||
    typeof editing.title !== 'string' ||
    typeof editing.prompt !== 'string' ||
    typeof editing.enabled !== 'boolean' ||
    !finite(editing.updatedAt) ||
    !record(editing.timing)
  ) {
    return false
  }
  const rule = editing.timing
  return rule.kind === 'once'
    ? finite(rule.at)
    : rule.kind === 'interval'
      ? finite(rule.minutes)
      : rule.kind === 'daily' && typeof rule.time === 'string'
}

/** A mutation outlives its panel. Remounts share this state until it settles. */
export function createOperation(onUnused?: () => void) {
  let pending = false
  const listeners = new Set<() => void>()
  const publish = (value: boolean): void => {
    pending = value
    for (const cb of listeners) {
      cb()
    }
    if (!pending && !listeners.size) {
      onUnused?.()
    }
  }
  return {
    getSnapshot: () => pending,
    subscribers: () => listeners.size,
    subscribe: (cb: () => void) => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
        if (!pending && !listeners.size) {
          onUnused?.()
        }
      }
    },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (pending) {
        throw new Error('此操作仍在进行，请稍后查看结果。')
      }
      publish(true)
      try {
        return await fn()
      } finally {
        publish(false)
      }
    }
  }
}

export function createOperationRegistry() {
  const operations = new Map<string, ReturnType<typeof createOperation>>()
  return {
    get(key: string) {
      let operation = operations.get(key)
      if (!operation) {
        const created = createOperation(() => {
          // A React effect can unsubscribe and immediately subscribe again during replay.
          queueMicrotask(() => {
            if (operations.get(key) === created && !created.getSnapshot() && !created.subscribers()) {
              operations.delete(key)
            }
          })
        })
        operation = created
        operations.set(key, created)
      }
      return operation
    },
    pending: (key: string) => operations.get(key)?.getSnapshot() === true,
    size: () => operations.size
  }
}

export function createQuoteRequests(limit = 64) {
  type Selection = { messageId: string; token: string; quote?: string }
  let requests: Record<string, Selection> = {}
  let revision = 0
  const epoch = Date.now().toString(36) + Math.random().toString(36).slice(2)
  const listeners = new Set<() => void>()
  const publish = (): void => {
    for (const listener of listeners) {
      listener()
    }
  }
  return {
    getSnapshot: () => requests,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    request(sessionId: string, messageId: string, quote?: string) {
      if (quote !== undefined && (!quote || quote.length > 8000)) {
        throw new Error('引用片段须为 1–8000 字符')
      }
      if (!requests[sessionId] && Object.keys(requests).length >= limit) {
        throw new Error('待处理引用过多，请先在引用与批注面板处理已有引用。')
      }
      requests = {
        ...requests,
        [sessionId]: { messageId, token: `${epoch}:${++revision}`, ...(quote === undefined ? {} : { quote }) }
      }
      publish()
    },
    consume(sessionId: string, token?: string) {
      if (!requests[sessionId] || (token && requests[sessionId].token !== token)) {
        return
      }
      const next = { ...requests }
      delete next[sessionId]
      requests = next
      publish()
    }
  }
}

export interface StyleOwner {
  effect?: (effect: () => () => void, label: string) => unknown
}

/** Effect-owned styles must never be adopted by an unrelated native module factory. */
export function installOwnedStyle(ctx: StyleOwner, key: string, cssText: string): void {
  if (!/^[a-z0-9-]+$/.test(key)) {
    throw new Error('Invalid PX stylesheet key')
  }
  ctx.effect?.(() => {
    const style =
      document.querySelector<HTMLStyleElement>(`style[data-dsh-px-style="${key}"]`) ??
      document.createElement('style')
    style.dataset.dshPxStyle = key
    // Native claimStyles only adopts untagged nodes. This reserved owner is disposed by
    // the ref-counted Cordis effects below, including when multiple features share CSS.
    style.setAttribute('data-plugin', `dsh-px-effect:${key}`)
    style.textContent = cssText
    style.dataset.users = String(Number(style.dataset.users ?? 0) + 1)
    if (!style.isConnected) {
      document.head.appendChild(style)
    }
    let disposed = false
    return () => {
      if (disposed) {
        return
      }
      disposed = true
      const users = Number(style.dataset.users) - 1
      style.dataset.users = String(users)
      if (users <= 0) {
        style.remove()
      }
    }
  }, `px: ${key} stylesheet`)
}
