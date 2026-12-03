import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  MemoryError,
  isInternalSession,
  projectKey,
  validId,
  type MemoryStore,
  type SessionBinding
} from './store'
import { getHostService } from '../../../shared/host-contracts'

export interface NavigationNativeResult {
  sessionId: string
  agentPreset?: string
}

export interface NavigationResult {
  ok: boolean
  value?: NavigationNativeResult
  error?: {
    code: string
    message: string
    details?: Record<string, unknown>
  }
}

interface NavigationRunArgs {
  personaId?: string
  currentSessionId?: string
  workspaceId: string
  agentPreset?: string
}

interface Receipt {
  fingerprint: string
  personaId: string
  workspaceId: string
  cwd: string
  requestedPreset?: string
  target: string
  attempt?: NavigationNativeResult & { kind: 'create' | 'reuse' }
  resolved?: NavigationNativeResult
  complete?: boolean
}

interface NativeSessionRow {
  sessionId: string
  blank?: boolean
  running?: boolean
  origin?: string
  cwd?: string
  projectionValues?: { agentPreset?: string }
}

interface NavigationAttemptPayload extends NavigationNativeResult {
  cwd: string
}

interface NavigationSessionController {
  pxPersonaCreationVersion?: number
  list: (query: Record<string, unknown>) => Promise<{ items?: NativeSessionRow[] } | undefined>
  createForPersona?: (
    request: { sessionId: string; workspaceId: string; agentPreset?: string },
    callbacks: {
      reusable: (id: string) => boolean
      beforeReuse: (value: NavigationAttemptPayload) => boolean
      beforeCreate: (value: NavigationAttemptPayload) => void
      resolved: (value: NavigationNativeResult) => void
    }
  ) => Promise<NavigationResult>
}

interface NavigationWorkspace {
  id: string
  path: string
  sessionIds: readonly string[]
  attachSession: (sessionId: string) => Promise<void>
}

interface NavigationWorkspaceRegistry {
  archivedSessionIds: readonly string[]
  get?: (id: string) => NavigationWorkspace | undefined
}

interface InspectedNavigationEvent {
  type?: string
  data?: { agentPreset?: string }
}

interface InspectedNavigationSession {
  meta: { cwd?: string; agentPreset?: string }
  events: InspectedNavigationEvent[]
}

interface NavigationSessionObservation {
  header: { cwd?: string; agentPreset?: string }
  events: Iterable<InspectedNavigationEvent>
  [Symbol.dispose]: () => void
}

interface NavigationSessionQuery {
  observeSession: (id: string, options: { projectionMode: 'none' }) => Promise<NavigationSessionObservation>
}

function errorCode(error: unknown): unknown {
  if (!error || typeof error !== 'object') {
    return undefined
  }
  return (error as { code?: unknown }).code
}

/** Small creation receipts only. Native sessions remain the authority for existence, presets and execution. */
export class PersonaNavigation {
  private db: DatabaseSync
  private pending = new Map<string, { fingerprint: string; promise: Promise<NavigationResult> }>()

  constructor(
    private readonly store: MemoryStore,
    path: string
  ) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;')
      const versionRow = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
      const checkRow = this.db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
      if ((versionRow?.user_version ?? 0) > 1 || checkRow?.quick_check !== 'ok') {
        throw new MemoryError('新会话创建记录需要检查，未覆盖原记录', 503)
      }
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, body TEXT NOT NULL); PRAGMA user_version=1;'
      )
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close() {
    this.db.close()
  }

  private read(id: string): Receipt | undefined {
    const row = this.db.prepare('SELECT body FROM requests WHERE id=?').get(id) as
      { body?: unknown } | undefined
    return row ? (JSON.parse(String(row.body)) as Receipt) : undefined
  }

  private save(id: string, receipt: Receipt) {
    this.db
      .prepare('INSERT INTO requests(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(id, JSON.stringify(receipt))
  }

  create(host: unknown, args: unknown): Promise<NavigationResult> {
    const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
    const requestId = input.requestId
    if (
      typeof requestId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId)
    ) {
      throw new MemoryError('新会话请求标识无效')
    }
    const workspaceId = validId(input.workspaceId)
    const personaId = input.personaId === undefined ? undefined : validId(input.personaId)
    const currentSessionId =
      input.currentSessionId === undefined ? undefined : validId(input.currentSessionId)
    const agentPreset = input.agentPreset === undefined ? undefined : validId(input.agentPreset)
    const fingerprint = JSON.stringify([personaId, currentSessionId, workspaceId, agentPreset])
    const active = this.pending.get(requestId)
    if (active) {
      if (active.fingerprint !== fingerprint) {
        throw new MemoryError('此请求已用于另一项新建操作', 409)
      }
      return active.promise
    }
    const promise = Promise.resolve().then(() =>
      this.run(host, requestId, fingerprint, { personaId, currentSessionId, workspaceId, agentPreset })
    )
    this.pending.set(requestId, { fingerprint, promise })
    void promise
      .finally(() => {
        this.pending.delete(requestId)
      })
      .catch(() => {})
    return promise
  }

  private async run(
    host: unknown,
    requestId: string,
    fingerprint: string,
    args: NavigationRunArgs
  ): Promise<NavigationResult> {
    const controller = getHostService<NavigationSessionController>(host, 'sessionController')
    const registry = getHostService<NavigationWorkspaceRegistry>(host, 'workspaceRegistry')
    if (controller?.pxPersonaCreationVersion !== 1 || typeof controller.createForPersona !== 'function') {
      throw new MemoryError('当前宿主未安装人格导航接入，请从“人格与会话”新建', 503)
    }
    const workspace = registry?.get?.(args.workspaceId)
    if (!registry || !workspace) {
      throw new MemoryError('工作区不存在，请刷新后选择', 404)
    }
    let receipt = this.read(requestId)
    if (
      receipt &&
      (receipt.fingerprint !== fingerprint || projectKey(receipt.cwd) !== projectKey(workspace.path))
    ) {
      throw new MemoryError('此请求的目标或工作区路径已改变，请重新选择', 409)
    }
    if (!receipt) {
      const state = this.store.read()
      const current = args.currentSessionId ? state.bindings[args.currentSessionId] : undefined
      const personaId =
        args.personaId ?? (current && !current.purpose && !current.pending ? current.personaId : 'default')
      this.assertPersona(personaId)
      const native = await controller.list({})
      if (!Array.isArray(native?.items)) {
        throw new MemoryError('原生会话目录不可用', 503)
      }
      const blank = native.items.find(
        (row) =>
          row.blank === true &&
          row.running !== true &&
          row.origin !== 'subagent' &&
          projectKey(row.cwd) === projectKey(workspace.path) &&
          workspace.sessionIds.includes(row.sessionId) &&
          !registry.archivedSessionIds.includes(row.sessionId) &&
          this.owned(row.sessionId, personaId, false, state.bindings) &&
          (args.agentPreset === undefined ||
            row.projectionValues?.agentPreset === undefined ||
            row.projectionValues.agentPreset === args.agentPreset)
      )
      receipt = {
        fingerprint,
        personaId,
        workspaceId: workspace.id,
        cwd: workspace.path,
        requestedPreset: args.agentPreset,
        target: blank?.sessionId ?? 'session-' + requestId
      }
      this.save(requestId, receipt)
    }
    this.assertPersona(receipt.personaId)
    if (receipt.resolved || receipt.attempt) {
      const previous = receipt.resolved ?? receipt.attempt!
      let inspected: InspectedNavigationSession | undefined
      try {
        const sessionQuery = getHostService<NavigationSessionQuery>(host, 'sessionQuery')
        const observation = await sessionQuery!.observeSession(previous.sessionId, {
          projectionMode: 'none'
        })
        try {
          inspected = { meta: observation.header, events: [...observation.events] }
        } finally {
          observation[Symbol.dispose]()
        }
      } catch (error: unknown) {
        // Only a definite native not-found permits another creation attempt.
        if (errorCode(error) !== 'SESSION_QUERY_SESSION_NOT_FOUND') {
          throw error
        }
        if (receipt.resolved || receipt.attempt?.kind !== 'create') {
          throw new MemoryError('原创建会话已不存在，请在目录确认后重新新建', 409)
        }
      }
      if (inspected) {
        const recoveringCreation = !receipt.resolved && receipt.attempt?.kind === 'create'
        if (
          !this.owned(previous.sessionId, receipt.personaId, recoveringCreation) ||
          projectKey(inspected.meta.cwd) !== projectKey(receipt.cwd)
        ) {
          throw new MemoryError('原创建会话的身份或目录已变化，未重建或重新绑定', 409)
        }
        const preset =
          [...inspected.events].reverse().find((e) => e.type === 'agent-preset/selected')?.data
            ?.agentPreset ?? inspected.meta.agentPreset
        if (!receipt.resolved && preset !== previous.agentPreset) {
          throw new MemoryError('上次新建结果尚不明确，请在“人格与会话”打开原会话检查；未重复切换预设', 409)
        }
        const value: NavigationNativeResult = {
          sessionId: previous.sessionId,
          ...(preset === undefined ? {} : { agentPreset: preset })
        }
        this.store.bind(value.sessionId, { personaId: receipt.personaId, locked: true })
        receipt.resolved = value
        this.save(requestId, receipt)
        if (receipt.complete && !workspace.sessionIds.includes(value.sessionId)) {
          throw new MemoryError('原会话已移出这个工作区，请从人格目录打开；未自动移回', 409)
        }
        try {
          if (!workspace.sessionIds.includes(value.sessionId)) {
            await workspace.attachSession(value.sessionId)
          }
        } catch (error) {
          return this.attachmentFailure(value.sessionId, workspace.id, error)
        }
        receipt.complete = true
        this.save(requestId, receipt)
        return { ok: true, value }
      }
      receipt.target = previous.sessionId
    }
    const activeReceipt = receipt
    const attempt = (kind: 'create' | 'reuse', value: NavigationAttemptPayload) => {
      this.assertPersona(activeReceipt.personaId)
      if (projectKey(value.cwd) !== projectKey(activeReceipt.cwd)) {
        throw new MemoryError('原生创建目录已变化', 409)
      }
      if (kind === 'reuse' && !this.owned(value.sessionId, activeReceipt.personaId)) {
        return false
      }
      activeReceipt.attempt = { kind, sessionId: value.sessionId, agentPreset: value.agentPreset }
      this.save(requestId, activeReceipt)
      // This is an explicit persona New operation. Fix the existing SAME owner before native reuse awaits.
      this.store.bind(value.sessionId, {
        personaId: activeReceipt.personaId,
        locked: true,
        ...(kind === 'create' ? { pending: true, creationWorkspaceId: workspace.id } : {})
      })
      return true
    }
    const result = await controller.createForPersona(
      {
        sessionId: activeReceipt.target,
        workspaceId: workspace.id,
        ...(activeReceipt.requestedPreset === undefined ? {} : { agentPreset: activeReceipt.requestedPreset })
      },
      {
        reusable: (id: string) => this.owned(id, activeReceipt.personaId),
        beforeReuse: (value: NavigationAttemptPayload) => attempt('reuse', value),
        beforeCreate: (value: NavigationAttemptPayload) => {
          attempt('create', value)
        },
        resolved: (value: NavigationNativeResult) => {
          if (!this.owned(value.sessionId, activeReceipt.personaId, true)) {
            throw new MemoryError('创建结果的人格不匹配', 409)
          }
          this.store.bind(value.sessionId, { personaId: activeReceipt.personaId, locked: true })
          activeReceipt.resolved = { sessionId: value.sessionId, agentPreset: value.agentPreset }
          this.save(requestId, activeReceipt)
        }
      }
    )
    if (result.ok) {
      activeReceipt.complete = true
      this.save(requestId, activeReceipt)
    }
    return result
  }

  private assertPersona(id: string) {
    if (!this.store.read().personas.some((p) => p.id === id && !p.archived)) {
      throw new MemoryError('人格不存在或已归档，请重新选择', 409)
    }
  }

  private owned(id: string, personaId: string, pending = false, bindings?: Record<string, SessionBinding>) {
    const b = (bindings ?? this.store.read().bindings)[id]
    return (
      !isInternalSession(id) &&
      !b?.channel &&
      !b?.purpose &&
      !b?.handoff &&
      b?.creation?.complete !== false &&
      (pending || !b?.pending) &&
      (b?.personaId ?? 'default') === personaId
    )
  }

  private attachmentFailure(sessionId: string, workspaceId: string, error: unknown): NavigationResult {
    return {
      ok: false,
      error: {
        code: 'session/workspace-attach-failed',
        message: '会话已创建，但未能加入工作区：' + String(error),
        details: { sessionId, workspaceId }
      }
    }
  }
}
