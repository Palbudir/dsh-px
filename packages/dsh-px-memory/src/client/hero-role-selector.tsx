import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { requestJson } from '../../../shared/client-http'
import { Icon } from '../../../shared/ui'
import type { RoleHubView } from '../role/role-hub'
import type { MemoryView } from './role-config-section'
import { catalogueCreatedSession, type CreatedSessionCatalog } from './created-session-client'
import {
  notifyRoleCatalogChanged,
  rememberRole,
  savedRole,
  subscribeRoleSelection,
  switchHeroRole
} from './role-navigation-client'

export interface HeroRoleWorkspace {
  workspaceId: string
  sessionIds: readonly string[]
}

export interface HeroRoleHost {
  sessions: CreatedSessionCatalog & {
    pxRoleTransportVersion?: number
  }
  uiWorkspace: {
    pxRoleNavigationVersion?: number
    openSession: (id: string) => void
    startSession?: (
      workspaceId: string | undefined,
      options?: { clearPreviousDraft?: boolean }
    ) => Promise<unknown> | unknown
  }
}

interface MenuCoords {
  top: number
  left: number
}

const MENU_WIDTH = 276

function measureMenu(anchor: HTMLElement | null): MenuCoords | null {
  if (!anchor || typeof window === 'undefined') {
    return null
  }
  const rect = anchor.getBoundingClientRect()
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 12))
  const top = Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - 240))
  return { top, left }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const value = (error as { status?: unknown }).status
    return typeof value === 'number' ? value : undefined
  }
  return undefined
}

export function HeroRoleSelector({
  host,
  sessionId,
  workspaceId,
  openDirectory
}: {
  host: HeroRoleHost
  sessionId?: string
  workspaceId?: string
  openDirectory: (sessionId?: string) => void
}): unknown {
  const [open, setOpen] = useState(false)
  const [hub, setHub] = useState<RoleHubView | null>(null)
  const [memoryView, setMemoryView] = useState<MemoryView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  const [coords, setCoords] = useState<MenuCoords | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => subscribeRoleSelection(() => setReloadTick((value) => value + 1)), [])

  useEffect(() => {
    const ac = new AbortController()
    setMemoryView(null)
    const query = new URLSearchParams()
    const remembered = !sessionId ? savedRole() : undefined
    if (sessionId) {
      query.set('currentSessionId', sessionId)
    } else if (remembered) {
      query.set('roleId', remembered)
    }
    const readHub = requestJson<RoleHubView>('/dsh-px-roles?' + query, { signal: ac.signal })
    const readMemory = sessionId
      ? requestJson<MemoryView>(`/dsh-px-memory?sessionId=${encodeURIComponent(sessionId)}`, {
          signal: ac.signal
        }).catch(() => null)
      : Promise.resolve(null)
    void Promise.all([readHub, readMemory])
      .then(([hubData, memData]) => {
        if (ac.signal.aborted) {
          return
        }
        setHub(hubData)
        setMemoryView(memData)
        setError('')
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) {
          return
        }
        if (remembered && errorStatus(err) === 404) {
          rememberRole(undefined)
        } else {
          setError(errorMessage(err))
        }
      })
    return () => ac.abort()
  }, [sessionId, reloadTick])

  useEffect(() => {
    if (!open) {
      setCoords(null)
      setCreating(false)
      setNewName('')
      return
    }
    const updatePosition = (): void => {
      setCoords(measureMenu(triggerRef.current))
    }
    updatePosition()
    const onPointerDown = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        !triggerRef.current?.contains(event.target) &&
        !menuRef.current?.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [open])

  const activeRoles = (hub?.roles ?? []).filter((role) => !role.archived)
  const resolvedRoleId =
    memoryView?.role.id ??
    (sessionId ? hub?.selectedRoleId : (savedRole() ?? hub?.selectedRoleId)) ??
    'default'
  const currentRoleName =
    memoryView?.role.name ?? hub?.roles.find((role) => role.id === resolvedRoleId)?.name ?? '默认助手'
  const resolvedWorkspaceId = workspaceId ?? hub?.workspaces[0]?.id
  const nativeNavigation =
    host.sessions.pxRoleTransportVersion === 1 && host.uiWorkspace.pxRoleNavigationVersion === 1

  const applyRoleSwitch = async (nextRoleId: string): Promise<void> => {
    const result = await switchHeroRole(
      {
        sessionId,
        workspaceId: resolvedWorkspaceId,
        locked: memoryView?.binding.locked,
        revision: memoryView?.revision,
        nativeNavigation,
        remember: rememberRole,
        startSession: host.uiWorkspace.startSession
          ? (ws, opts) => host.uiWorkspace.startSession!(ws, opts)
          : undefined,
        postMemory: (id, body) =>
          requestJson(`/dsh-px-memory?sessionId=${encodeURIComponent(id)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          }),
        postRoles: (body) =>
          requestJson<{ createdSessionId: string }>('/dsh-px-roles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          }),
        prepareCreatedSession: (id) => catalogueCreatedSession(host.sessions, id),
        openSession: (id) => host.uiWorkspace.openSession(id),
        uuid: () => crypto.randomUUID()
      },
      nextRoleId
    )
    if (sessionId && result.switched === 'staged') {
      setError('当前会话缺少关联工作区，已记住新会话默认角色；选择工作区后将按该角色新建。')
      return
    }
    setOpen(false)
    setReloadTick((value) => value + 1)
  }

  const chooseRole = async (nextRoleId: string): Promise<void> => {
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      await applyRoleSwitch(nextRoleId)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const createAndUseRole = async (): Promise<void> => {
    const trimmed = newName.trim()
    if (!trimmed || busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const created = await requestJson<{ id: string }>('/dsh-px-roles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'create-role', name: trimmed })
      })
      setNewName('')
      setCreating(false)
      await applyRoleSwitch(created.id)
      notifyRoleCatalogChanged()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const canPortal = typeof document !== 'undefined' && !!document.body
  const menuNode =
    open && (!canPortal || coords) ? (
      <div
        ref={menuRef}
        role="menu"
        aria-label="选择新对话角色"
        className="px-ui px-role-menu"
        style={
          canPortal && coords
            ? { position: 'fixed', top: coords.top, left: coords.left, width: MENU_WIDTH }
            : { position: 'absolute', top: 'calc(100% + 6px)', left: 0, width: MENU_WIDTH }
        }
      >
        <div className="px-role-menu-header">选择对话角色（开始后固定身份）</div>
        {error && (
          <div role="alert" style={{ padding: '4px 8px', fontSize: 12 }}>
            {error}
          </div>
        )}
        {activeRoles.length === 0 && !error && <div className="px-role-menu-empty">正在读取角色列表…</div>}
        {activeRoles.map((role) => {
          const selected = role.id === resolvedRoleId
          return (
            <button
              key={role.id}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              className={selected ? 'px-role-item px-role-item-active' : 'px-role-item'}
              disabled={busy}
              onClick={() => void chooseRole(role.id)}
            >
              <span className="px-role-item-name">{role.name}</span>
              <span className="px-role-item-meta">
                {role.sessionCount} 个会话{selected ? ' ✓' : ''}
              </span>
            </button>
          )
        })}
        <div className="px-role-menu-sep" />
        {creating ? (
          <div className="px-role-create-row">
            <input
              aria-label="新角色名称"
              placeholder="输入角色名称"
              maxLength={60}
              value={newName}
              disabled={busy}
              onChange={(event: { target: { value: string } }) => setNewName(event.target.value)}
              onKeyDown={(event: { key: string; isComposing?: boolean }) => {
                if (event.key === 'Enter' && !event.isComposing) {
                  void createAndUseRole()
                }
              }}
            />
            <button
              type="button"
              className="px-primary"
              disabled={busy || !newName.trim()}
              onClick={() => void createAndUseRole()}
            >
              创建
            </button>
          </div>
        ) : (
          <button type="button" className="px-role-item" disabled={busy} onClick={() => setCreating(true)}>
            <span className="px-role-item-name">+ 新建独立角色</span>
          </button>
        )}
        <button
          type="button"
          className="px-role-item"
          disabled={busy}
          onClick={() => {
            setOpen(false)
            openDirectory(sessionId)
          }}
        >
          <span className="px-role-item-name">管理角色与记忆 →</span>
        </button>
      </div>
    ) : null

  return (
    <div className="px-role-chip-anchor">
      <button
        ref={triggerRef}
        type="button"
        className="px-hero-role-chip"
        aria-label="选择新对话角色"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => {
          setOpen((value) => {
            const next = !value
            if (next) {
              setCoords(measureMenu(triggerRef.current))
            }
            return next
          })
        }}
      >
        <Icon name="role" />
        <span className="px-hero-role-label">{currentRoleName}</span>
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 4.5 6 7.5 9 4.5" />
        </svg>
      </button>
      {menuNode ? (canPortal ? createPortal(menuNode, document.body) : menuNode) : null}
    </div>
  )
}
