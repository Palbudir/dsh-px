import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { requestJson } from '../../../shared/client-http'
import { Icon } from '../../../shared/ui'
import type { MemoryView } from './role-config-section'
import { catalogueCreatedSession, type CreatedSessionCatalog } from './created-session-client'
import { subscribeRoleSelection } from './role-navigation-client'

export interface SessionRoleBadgeHost {
  sessions: CreatedSessionCatalog
  uiWorkspace: {
    openSession: (id: string) => void
  }
}

interface PopoverCoords {
  top: number
  left: number
}

const INTERNAL_SESSION_RE =
  /^px-(?:experience|(?:qq|channel)-attention)-(?:root-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

function isInternalSession(id: string): boolean {
  return INTERNAL_SESSION_RE.test(id)
}

const POPOVER_WIDTH = 304

function channelBadgeLabel(provider: string | undefined): string | null {
  if (!provider) {
    return null
  }
  if (provider === 'feishu') {
    return '飞书'
  }
  if (provider === 'qq' || provider === 'qq-official') {
    return 'QQ'
  }
  return provider
}

function measurePopover(anchor: HTMLElement | null): PopoverCoords | null {
  if (!anchor || typeof window === 'undefined') {
    return null
  }
  const rect = anchor.getBoundingClientRect()
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - POPOVER_WIDTH - 12))
  const top = Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - 240))
  return { top, left }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function SessionRoleBadge({
  host,
  sessionId,
  openMaterials
}: {
  host: SessionRoleBadgeHost
  sessionId?: string
  openMaterials: (sessionId: string) => void
}): unknown {
  const [view, setView] = useState<MemoryView | null>(null)
  const [open, setOpen] = useState(false)
  const [targetRoleId, setTargetRoleId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  const [coords, setCoords] = useState<PopoverCoords | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => subscribeRoleSelection(() => setReloadTick((value) => value + 1)), [])

  useEffect(() => {
    setOpen(false)
    setError('')
    if (!sessionId || isInternalSession(sessionId)) {
      setView(null)
      return
    }
    const ac = new AbortController()
    void requestJson<MemoryView>(`/dsh-px-memory?sessionId=${encodeURIComponent(sessionId)}`, {
      signal: ac.signal
    })
      .then((data) => {
        if (ac.signal.aborted) {
          return
        }
        setView(data)
        const others = data.roles.filter((role) => !role.archived && role.id !== data.role.id)
        setTargetRoleId((current) =>
          others.some((role) => role.id === current) ? current : (others[0]?.id ?? '')
        )
      })
      .catch(() => {
        if (!ac.signal.aborted) {
          setView(null)
        }
      })
    return () => ac.abort()
  }, [sessionId, reloadTick])

  useEffect(() => {
    if (!open) {
      setCoords(null)
      return
    }
    const updatePosition = (): void => {
      setCoords(measurePopover(triggerRef.current))
    }
    updatePosition()
    const onPointerDown = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        !triggerRef.current?.contains(event.target) &&
        !popoverRef.current?.contains(event.target)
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

  if (!sessionId || !view) {
    return null
  }

  const otherRoles = view.roles.filter((role) => !role.archived && role.id !== view.role.id)
  const channelTag = channelBadgeLabel(view.binding.channel?.provider)

  const startContinuation = async (): Promise<void> => {
    if (!targetRoleId || busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await requestJson<{ createdSessionId: string }>(
        `/dsh-px-memory?sessionId=${encodeURIComponent(sessionId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'new-session',
            roleId: targetRoleId,
            handoff: true,
            requestId: crypto.randomUUID()
          })
        }
      )
      await catalogueCreatedSession(host.sessions, result.createdSessionId)
      setOpen(false)
      host.uiWorkspace.openSession(result.createdSessionId)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const canPortal = typeof document !== 'undefined' && !!document.body
  const popoverNode =
    open && (!canPortal || coords) ? (
      <div
        ref={popoverRef}
        role="dialog"
        aria-label="当前会话角色信息"
        className="px-ui px-role-popover"
        style={
          canPortal && coords
            ? { position: 'fixed', top: coords.top, left: coords.left, width: POPOVER_WIDTH }
            : { position: 'absolute', top: 'calc(100% + 6px)', left: 0, width: POPOVER_WIDTH }
        }
      >
        <div className="px-role-popover-title">
          <strong>{view.role.name}</strong>
          <span className="px-muted">
            版本 v{view.binding.roleRevision}
            {channelTag ? ` · ${channelTag}会话` : ''}
          </span>
        </div>
        <p className="px-muted" style={{ margin: '6px 0 10px' }}>
          会话开始后固定当前角色身份；如需切换角色，可基于当前对话新建接续会话。
        </p>
        {error && (
          <p role="alert" style={{ margin: '6px 0', fontSize: 12 }}>
            {error}
          </p>
        )}
        <div className="px-actions" style={{ margin: '0 0 10px' }}>
          <button
            type="button"
            className="px-primary"
            disabled={busy}
            onClick={() => {
              setOpen(false)
              openMaterials(sessionId)
            }}
          >
            查看此角色记忆与资料
          </button>
        </div>
        {otherRoles.length > 0 && view.binding.channel?.access !== 'public' && (
          <div className="px-role-handoff-box">
            <label className="px-muted" style={{ display: 'block', marginBottom: 6 }}>
              换其他角色接续此对话
            </label>
            <div className="px-actions" style={{ margin: 0 }}>
              <select
                aria-label="选择接续角色"
                style={{ flex: 1, minWidth: 0 }}
                value={targetRoleId}
                disabled={busy}
                onChange={(event: { target: { value: string } }) => setTargetRoleId(event.target.value)}
              >
                {otherRoles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                  </option>
                ))}
              </select>
              <button type="button" disabled={busy || !targetRoleId} onClick={() => void startContinuation()}>
                {busy ? '创建中…' : '接续'}
              </button>
            </div>
          </div>
        )}
      </div>
    ) : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="px-session-role-badge"
        aria-label={`当前会话角色：${view.role.name}`}
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => {
            const next = !value
            if (next) {
              setCoords(measurePopover(triggerRef.current))
            }
            return next
          })
        }}
      >
        <Icon name="role" />
        <span className="px-session-role-name">{view.role.name}</span>
        {channelTag && <span className="px-session-channel-tag">{channelTag}</span>}
      </button>
      {popoverNode ? (canPortal ? createPortal(popoverNode, document.body) : popoverNode) : null}
    </>
  )
}

const VISIBLE_ADVANCED_PRESETS: Record<string, string> = {
  ptc: 'PTC 模式',
  cordis: '创造模式'
}

export function SessionPresetBadge({ presetId }: { presetId?: string | null }): unknown {
  const label = presetId ? VISIBLE_ADVANCED_PRESETS[presetId] : undefined
  if (!label) {
    return null
  }
  return (
    <span className="px-session-preset-badge" title={`高级执行预设：${label}`}>
      {label}
    </span>
  )
}
