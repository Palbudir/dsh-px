import { useEffect, useState } from 'react'
import { requestJson } from '../../shared/client-http'
import { cardStyle, controlStyle } from '../../shared/ui'
import type {
  RoleVmDropzoneListing,
  RoleVmHostStatus,
  RoleVmSummary,
  VmSpaceEvent
} from '../../shared/role-vm-contract'

interface VmSpaceView {
  host: RoleVmHostStatus
  roles: Array<{
    roleId: string
    roleName: string
    vm: RoleVmSummary
    dropzone: RoleVmDropzoneListing
  }>
  events: VmSpaceEvent[]
  pendingInboxCount: number
}

export function VmSpacePanel(): unknown {
  const [view, setView] = useState<VmSpaceView | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [noteText, setNoteText] = useState<Record<string, string>>({})

  async function refresh(): Promise<void> {
    try {
      const data = await requestJson<VmSpaceView>('/dsh-px-vm-space')
      setView(data)
      setUnavailable(false)
      setError('')
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/404|Not Found/i.test(msg)) {
        setUnavailable(true)
        setError('')
      } else {
        setError(msg)
      }
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function act(body: Record<string, unknown>): Promise<boolean> {
    setBusy(true)
    setError('')
    try {
      const data = await requestJson<VmSpaceView>('/dsh-px-vm-space', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
      setView(data)
      return true
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusy(false)
    }
  }

  if (unavailable) {
    return (
      <div style={cardStyle}>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>虚拟空间渠道未启用</div>
        <div style={{ fontSize: 13, opacity: 0.85 }}>
          请先在插件管理中启用「电脑操作（dsh-px-computer）」，即可在此查看并协作管理各角色的专属隔离虚拟空间。
        </div>
      </div>
    )
  }

  return (
    <div>
      {error ? <div style={{ color: '#c62828', marginBottom: 8 }}>{error}</div> : null}
      <div style={{ ...cardStyle, marginBottom: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ fontWeight: 600 }}>角色专属虚拟空间渠道（vm-space）</div>
            <div style={{ fontSize: 12, opacity: 0.85 }}>
              宿主：
              {view
                ? `${view.host.wslInstalled ? 'WSL2 已就绪' : 'WSL2 未就绪'} — ${view.host.detail}`
                : '加载中…'}
              {view ? ` · 收件箱事件：${view.pendingInboxCount}` : ''}
            </div>
          </div>
          <button type="button" disabled={busy} onClick={() => void refresh()} style={controlStyle}>
            刷新
          </button>
        </div>
      </div>

      {view?.roles.map((row) => (
        <div key={row.roleId} style={{ ...cardStyle, marginBottom: 10 }}>
          <div style={{ fontWeight: 600 }}>
            {row.roleName} · <code>{row.vm.distroName}</code>（{row.vm.state}）
          </div>
          <div style={{ fontSize: 12, opacity: 0.8, marginTop: 4 }}>
            收件箱：{row.dropzone.inbox.length} 文件 · 发件箱：{row.dropzone.outbox.length} 文件
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
            <input
              type="text"
              value={noteText[row.roleId] ?? ''}
              placeholder="向该角色虚拟空间收件箱投递便签…"
              onChange={(e: { target: { value: string } }) =>
                setNoteText((prev) => ({ ...prev, [row.roleId]: e.target.value }))
              }
              style={{ ...controlStyle, flex: 1, minWidth: 200 }}
            />
            <button
              type="button"
              disabled={busy || !(noteText[row.roleId] ?? '').trim()}
              onClick={() =>
                void act({ type: 'drop-note', roleId: row.roleId, text: noteText[row.roleId] }).then((ok) => {
                  if (ok) {
                    setNoteText((prev) => ({ ...prev, [row.roleId]: '' }))
                  }
                })
              }
              style={controlStyle}
            >
              投递便签
            </button>
            {row.vm.state === 'taken-over' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void act({ type: 'return-control', roleId: row.roleId })}
                style={controlStyle}
              >
                交还给角色继续
              </button>
            ) : row.vm.state !== 'unprovisioned' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void act({ type: 'takeover', roleId: row.roleId })}
                style={controlStyle}
              >
                接管空间
              </button>
            ) : null}
          </div>
        </div>
      ))}

      {view?.events.length ? (
        <div style={cardStyle}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>最近虚拟空间事件</div>
          {view.events.slice(0, 10).map((ev) => (
            <div key={ev.eventId} style={{ fontSize: 12, marginBottom: 4 }}>
              [{ev.kind}] {ev.text}（{ev.at}）
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
