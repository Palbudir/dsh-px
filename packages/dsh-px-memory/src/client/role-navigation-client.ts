import { requestJson } from '../../../shared/client-http'
import { selectedSession } from '../../../shared/native-navigation'

const selectionKey = 'dsh-px-role-directory'
const pendingKey = 'dsh-px-role-new-pending'
let transientSelection: string | undefined

export interface RoleNavigationRequest {
  sessionId?: string
  workspaceId?: string
  agentPreset?: string
}

export interface RoleNavigationHost {
  sessions: {
    pxRoleTransportVersion?: number
    list: {
      getSnapshot: () => {
        current?: string
        byId: Record<string, { id: string; retainedBy?: Readonly<Record<string, number>> }>
      }
    }
  }
  uiWorkspace: {
    pxRoleNavigationVersion?: number
  }
  effect: (factory: () => void, label: string) => () => void
  provide: (name: string, value: unknown) => void
}

export const savedRole = (): string | undefined => {
  try {
    const value = sessionStorage.getItem(selectionKey)
    return value && /^(?:default|[a-f0-9-]{36})$/.test(value) ? value : undefined
  } catch {
    return transientSelection
  }
}

export const rememberRole = (value?: string): void => {
  transientSelection = value
  try {
    if (value) {
      sessionStorage.setItem(selectionKey, value)
    } else {
      sessionStorage.removeItem(selectionKey)
    }
  } catch {
    /* Per-window memory still works when persistence is disabled. */
  }
}

/** Capture at New's admission, before any await. Never mutate the selected or restored Session. */
export function roleNavigationClient<TResult = unknown>(ports: {
  selection(): { roleId?: string; currentSessionId?: string }
  load(): Record<string, string>
  save(value: Record<string, string>): void
  uuid(): string
  post(body: unknown): Promise<TResult>
}) {
  const pending = ports.load()
  return {
    capture() {
      const selection = ports.selection()
      const key = JSON.stringify(selection)
      return {
        key,
        transport: async (request: RoleNavigationRequest): Promise<TResult> => {
          const operation = JSON.stringify([key, request.workspaceId, request.agentPreset])
          const requestId = pending[operation] ?? ports.uuid()
          pending[operation] = requestId
          ports.save(pending)
          const result = await ports.post({
            type: 'navigate-new',
            ...selection,
            workspaceId: request.workspaceId,
            agentPreset: request.agentPreset,
            requestId
          })
          // A lost HTTP response retains the receipt for the next click/reload. A definite reply ends this operation.
          if (pending[operation] === requestId) {
            delete pending[operation]
            ports.save(pending)
          }
          return result
        }
      }
    }
  }
}

export function registerRoleNavigationClient(host: RoleNavigationHost): () => void {
  if (host.sessions.pxRoleTransportVersion !== 1 || host.uiWorkspace.pxRoleNavigationVersion !== 1) {
    return () => {}
  }
  const navigation = roleNavigationClient({
    selection: () => {
      const roleId = savedRole()
      return roleId
        ? { roleId }
        : { currentSessionId: selectedSession(host.sessions.list.getSnapshot(), null) }
    },
    load: () => {
      try {
        const entries: unknown = JSON.parse(sessionStorage.getItem(pendingKey) ?? '{}')
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
          return Object.create(null) as Record<string, string>
        }
        return Object.fromEntries(
          Object.entries(entries as Record<string, unknown>).filter(
            ([key, value]) => key.length < 1000 && typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)
          )
        ) as Record<string, string>
      } catch {
        return Object.create(null) as Record<string, string>
      }
    },
    save: (value) => {
      try {
        sessionStorage.setItem(pendingKey, JSON.stringify(value))
      } catch {
        /* Ignore storage quota or disabled storage errors. */
      }
    },
    uuid: () => crypto.randomUUID(),
    post: (body) =>
      requestJson<unknown>('/dsh-px-roles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
  })
  return host.effect(() => {
    host.provide('pxRoleNavigation', navigation)
  }, 'memory: native New role selection')
}
