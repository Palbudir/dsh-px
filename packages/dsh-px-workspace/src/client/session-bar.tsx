import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Client } from '../../../shared/workspace/contracts'
import { errorText, useSnapshot } from '../../../shared/workspace/data'
import { panelAvailability, usePanelCapabilities } from '../../../shared/workspace/panel-availability'
import { Icon } from '../../../shared/ui'
import { selectedSession } from '../../../shared/native-navigation'

const panels = [
  ['editor', '文件', 'file'],
  ['terminal', '终端', 'terminal'],
  ['git', '文件变动', 'git'],
  ['subagent', '后台任务', 'jobs']
] as const
const emptyPanel = { activePanelId: null }
const defaultPanel = { getSnapshot: () => emptyPanel, subscribe: () => () => {} }
const featureIcons: Record<string, string> = {
  'px-notes': 'note',
  'dsh-px-taskflow': 'ledger',
  'dsh-px-computer': 'computer'
}

interface KeyboardLikeEvent {
  key: string
  stopPropagation: () => void
}

interface PopupCoords {
  top: number
  left: number
}

const POPUP_WIDTH = 264

function measurePopup(anchor: HTMLElement | null): PopupCoords | null {
  if (!anchor || typeof window === 'undefined') {
    return null
  }
  const rect = anchor.getBoundingClientRect()
  const left = Math.max(12, Math.min(rect.right - POPUP_WIDTH, window.innerWidth - POPUP_WIDTH - 12))
  const top = Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - 160))
  return { top, left }
}

export function SessionBar({ ctx, sessionId }: { ctx: Client; sessionId?: string }): unknown {
  const sessions = useSnapshot(ctx.sessions.list)
  const panelInfo = useSnapshot(ctx.layout?.panelInfo ?? defaultPanel)
  const capabilities = usePanelCapabilities(ctx)
  const [error, setError] = useState('')
  const [more, setMore] = useState(false)
  const [coords, setCoords] = useState<PopupCoords | null>(null)
  const bar = useRef<HTMLDivElement | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const popup = useRef<HTMLDivElement | null>(null)
  const current = sessionId ?? selectedSession(sessions, panelInfo.activePanelId)
  const row = current ? sessions.byId[current] : undefined
  const shown = !!current && panelInfo.activePanelId === null
  useEffect(() => {
    setError('')
    setMore(false)
  }, [current, shown])
  useEffect(() => {
    if (!more) {
      setCoords(null)
      return
    }
    const updatePosition = (): void => {
      setCoords(measurePopup(trigger.current))
    }
    updatePosition()
    const dismiss = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        !bar.current?.contains(event.target) &&
        !popup.current?.contains(event.target)
      ) {
        setMore(false)
      }
    }
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setMore(false)
        trigger.current?.focus()
      }
    }
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('keydown', onEscape, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('keydown', onEscape, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [more])
  const canPortal = typeof document !== 'undefined' && !!document.body
  useEffect(() => {
    if (more && (!canPortal || coords)) {
      popup.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    }
  }, [more, canPortal, !!coords])
  const panel = (type: string): void => {
    if (!current) return
    try {
      const live = ctx.capabilities.getSnapshot()
      const availability = panelAvailability(live, type)
      if (!availability.enabled) {
        setError(availability.reason)
        return
      }
      if (type === 'terminal') live.terminal!.openTabIn(current, 'terminal', { revealIfOpened: true })
      else live.sidebar!.openTab({ type }, { sessionId: current, cwd: row?.cwd })
      setError('')
      setMore(false)
    } catch (e) {
      setError(errorText(e))
    }
  }
  // Feature-owned native tab registrations supply the optional actions and their titles.
  const entries = capabilities.sidebar?.getSnapshot()
  const optional: Array<readonly [string, string, string]> = []
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const kind = entry.kind ?? entry.id
      if (typeof kind !== 'string' || !/^px-|^dsh-px-/.test(kind)) continue
      const title = entry.title ?? entry.guide?.[0]?.title
      if (typeof title !== 'function') continue
      const label = title()
      if (typeof label === 'string') optional.push([kind, label, featureIcons[kind] ?? 'artifact'])
    }
  }
  const panelStates = [...panels, ...optional].map(([type, text, icon]) => ({
    type,
    text,
    icon,
    ...panelAvailability(capabilities, type)
  }))
  const missingPanels = panelStates.filter((item) => item.state === 'missing' || item.state === 'unknown')
  const primary = ['editor', 'dsh-px-taskflow']
  const primaryPanels = primary.flatMap((type) => panelStates.filter((p) => p.type === type))
  const secondaryPanels = panelStates.filter((p) => !primary.includes(p.type))
  const groups = [
    { label: '工作区', types: ['terminal', 'git'] },
    { label: '会话', types: ['subagent', 'px-notes'] },
    { label: '能力', types: ['dsh-px-computer'] }
  ]
  const known = groups.flatMap((group) => group.types)
  groups.push({
    label: '其他',
    types: secondaryPanels.filter((p) => !known.includes(p.type)).map((p) => p.type)
  })
  if (!shown) return null
  const action = ({ type, text, icon, enabled, reason }: (typeof panelStates)[number]) => (
    <button
      key={type}
      type="button"
      disabled={!enabled}
      title={enabled ? text : `${text}不可用：${reason}`}
      onClick={() => panel(type)}
    >
      <Icon name={icon} />
      {text}
    </button>
  )
  const popupNode =
    more && (!canPortal || coords) ? (
      <div
        ref={popup}
        id="px-more-tools"
        className={canPortal && coords ? 'px-ui px-tool-popup px-tool-popup-fixed' : 'px-ui px-tool-popup'}
        style={canPortal && coords ? { top: coords.top, left: coords.left } : undefined}
        aria-label="工作工具"
      >
        {groups.map(({ label, types }) => {
          const items = types.flatMap((type) => secondaryPanels.filter((p) => p.type === type))
          return items.length ? (
            <div key={label} className="px-tool-group" role="group" aria-label={label}>
              <div className="px-tool-heading" aria-hidden="true">
                {label}
              </div>
              {items.map(action)}
            </div>
          ) : null
        })}
        {missingPanels.length > 0 && (
          <div role="status" className="px-dependency-warning">
            暂不可用：{missingPanels.map((item) => item.text).join('、')}
            。请在插件设置或“运行与帮助”中检查。
          </div>
        )}
      </div>
    ) : null
  const errorNode = error ? (
    <div className="px-ui px-bar-error" role="alert">
      {error}
      <button type="button" aria-label="关闭提示" onClick={() => setError('')}>
        <Icon name="close" />
      </button>
    </div>
  ) : null
  return (
    <div
      ref={bar}
      className="px-ui px-header-tools"
      aria-label="DSH-PX 工作工具"
      onKeyDown={(event: KeyboardLikeEvent) => {
        if (event.key === 'Escape' && more) {
          event.stopPropagation()
          setMore(false)
          trigger.current?.focus()
        }
      }}
    >
      <div className="px-tools">
        {primaryPanels.map(action)}
        {secondaryPanels.length > 0 && (
          <button
            ref={trigger}
            type="button"
            aria-expanded={more}
            aria-controls="px-more-tools"
            onClick={() => {
              setMore((value) => {
                const next = !value
                if (next) {
                  setCoords(measurePopup(trigger.current))
                }
                return next
              })
            }}
          >
            工具{more ? ' ▴' : ' ▾'}
          </button>
        )}
        {row?.origin === 'subagent' && <span className="px-status">正在查看子 Agent</span>}
      </div>
      {popupNode ? (canPortal ? createPortal(popupNode, document.body) : popupNode) : null}
      {errorNode ? (canPortal ? createPortal(errorNode, document.body) : errorNode) : null}
    </div>
  )
}
