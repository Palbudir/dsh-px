import { useEffect, useState } from 'react'
import { requestJson } from '../../shared/client-http'
import { cardStyle, controlStyle } from '../../shared/ui'
import type {
  RoleVmBgJob,
  RoleVmBgOutput,
  RoleVmDropzoneListing,
  RoleVmHostStatus,
  RoleVmPresetInfo,
  RoleVmSummary,
  VmSpaceEvent
} from '../../shared/role-vm-contract'

interface VmSpaceView {
  host: RoleVmHostStatus
  presets?: RoleVmPresetInfo[]
  roles: Array<{
    roleId: string
    roleName: string
    vm: RoleVmSummary
    dropzone: RoleVmDropzoneListing
    bgJobs?: RoleVmBgJob[]
  }>
  events: VmSpaceEvent[]
  pendingInboxCount: number
}

interface DropzonePreview {
  roleId: string
  box: 'inbox' | 'outbox'
  name: string
  content: string
  bytes: number
}

export function VmSpacePanel(): unknown {
  const [view, setView] = useState<VmSpaceView | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [noteText, setNoteText] = useState<Record<string, string>>({})
  const [preview, setPreview] = useState<DropzonePreview | null>(null)
  const [jobPreview, setJobPreview] = useState<RoleVmBgOutput | null>(null)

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

  async function inspectDropzone(roleId: string, box: 'inbox' | 'outbox', fileName: string): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const res = await requestJson<{ file: { name: string; content: string; bytes: number } }>(
        '/dsh-px-vm-space',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'read-dropzone', roleId, box, fileName })
        }
      )
      setPreview({ roleId, box, ...res.file })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function inspectBgJob(roleId: string, jobId: string): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const res = await requestJson<{ jobOutput: RoleVmBgOutput }>('/dsh-px-vm-space', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'read-bg-job', roleId, jobId })
      })
      setJobPreview(res.jobOutput)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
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

  const alpine = view?.presets?.[0]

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
            {alpine ? (
              <div style={{ fontSize: 12, opacity: 0.78, marginTop: 2 }}>
                一键预置镜像：{alpine.label} ·{' '}
                {alpine.cached ? '已缓存（SHA-256 已校验）' : '首次初始化将自动下载并校验 SHA-256'}
              </div>
            ) : null}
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
            {row.vm.state === 'unprovisioned' ? (
              <button
                type="button"
                disabled={busy || !view.host.wslInstalled}
                onClick={() =>
                  void act({
                    type: 'bootstrap-provision',
                    roleId: row.roleId,
                    presetId: alpine?.id ?? 'alpine-3.21-x86_64'
                  })
                }
                style={controlStyle}
              >
                {alpine?.cached ? '一键初始化 Alpine 环境' : '一键下载并初始化 Alpine'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy || row.vm.state === 'stopped'}
                  onClick={() => void act({ type: 'sync-dropzone', roleId: row.roleId })}
                  style={controlStyle}
                >
                  同步交换区
                </button>
                <button
                  type="button"
                  disabled={busy || !view.host.wslInstalled}
                  onClick={() => void act({ type: 'open-takeover-terminal', roleId: row.roleId })}
                  style={controlStyle}
                >
                  打开接管终端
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
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void act({ type: 'takeover', roleId: row.roleId })}
                    style={controlStyle}
                  >
                    接管空间
                  </button>
                )}
              </>
            )}
          </div>
          {row.dropzone.inbox.length > 0 || row.dropzone.outbox.length > 0 ? (
            <div style={{ marginTop: 8, fontSize: 12, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {row.dropzone.inbox.slice(0, 8).map((f) => (
                <button
                  key={`in:${f.name}`}
                  type="button"
                  disabled={busy}
                  onClick={() => void inspectDropzone(row.roleId, 'inbox', f.name)}
                  style={controlStyle}
                >
                  收件箱: {f.name}
                </button>
              ))}
              {row.dropzone.outbox.slice(0, 8).map((f) => (
                <button
                  key={`out:${f.name}`}
                  type="button"
                  disabled={busy}
                  onClick={() => void inspectDropzone(row.roleId, 'outbox', f.name)}
                  style={controlStyle}
                >
                  发件箱: {f.name}
                </button>
              ))}
            </div>
          ) : null}
          {row.bgJobs && row.bgJobs.length > 0 ? (
            <div style={{ marginTop: 8, fontSize: 12 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>后台作业（{row.bgJobs.length}）</div>
              {row.bgJobs.map((job) => (
                <div
                  key={job.jobId}
                  style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginBottom: 4 }}
                >
                  <code>{job.jobId}</code>
                  <span>{job.status === 'running' ? '运行中' : `已退出(${job.exitCode ?? 0})`}</span>
                  <span style={{ opacity: 0.8 }}>{job.command.slice(0, 60)}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void inspectBgJob(row.roleId, job.jobId)}
                    style={controlStyle}
                  >
                    查看日志
                  </button>
                  {job.status === 'running' ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void act({ type: 'stop-bg-job', roleId: row.roleId, jobId: job.jobId })}
                      style={controlStyle}
                    >
                      停止作业
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ))}

      {jobPreview ? (
        <div style={{ ...cardStyle, marginBottom: 10 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 6
            }}
          >
            <div style={{ fontWeight: 600 }}>
              后台作业日志：{jobPreview.jobId}（
              {jobPreview.status === 'running' ? '运行中' : `已退出 ${jobPreview.exitCode ?? 0}`}
              {jobPreview.truncated ? ' · 尾部截断' : ''}）
            </div>
            <button type="button" onClick={() => setJobPreview(null)} style={controlStyle}>
              关闭日志
            </button>
          </div>
          <pre
            style={{
              margin: 0,
              padding: 8,
              maxHeight: 220,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              fontSize: 12,
              background: 'rgba(128,128,128,0.08)',
              borderRadius: 6
            }}
          >
            {jobPreview.output || '（暂无输出）'}
          </pre>
        </div>
      ) : null}

      {preview ? (
        <div style={{ ...cardStyle, marginBottom: 10 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 6
            }}
          >
            <div style={{ fontWeight: 600 }}>
              交换区文件预览：{preview.box}/{preview.name}（{preview.bytes} 字节）
            </div>
            <button type="button" onClick={() => setPreview(null)} style={controlStyle}>
              关闭预览
            </button>
          </div>
          <pre
            style={{
              margin: 0,
              padding: 8,
              maxHeight: 220,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              fontSize: 12,
              background: 'rgba(128,128,128,0.08)',
              borderRadius: 6
            }}
          >
            {preview.content.slice(0, 8000)}
          </pre>
        </div>
      ) : null}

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
