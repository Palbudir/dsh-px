import { useState } from 'react'
import { cardStyle, controlStyle } from '../../shared/ui'
import type {
  RoleVmBgJob,
  RoleVmBgOutput,
  RoleVmDropzoneListing,
  RoleVmHostStatus,
  RoleVmPresetInfo,
  RoleVmSummary
} from '../../shared/role-vm-contract'

const STATE_LABEL: Record<string, string> = {
  unprovisioned: '未初始化（支持一键下载 Alpine 轻量环境或导入自定义镜像）',
  stopped: '已停止',
  running: '运行中（隔离模式）',
  'taken-over': '人工接管中（已暂停角色执行）'
}

export function ComputerVmSection({
  enabled,
  revision,
  vmHost,
  vmPresets,
  roleVm,
  roleVmBgJobs,
  roleVmDropzone,
  busy,
  onAct,
  onReadBgJob
}: {
  enabled: boolean
  revision: number
  vmHost?: RoleVmHostStatus
  vmPresets?: RoleVmPresetInfo[]
  roleVm?: RoleVmSummary
  roleVmBgJobs?: RoleVmBgJob[]
  roleVmDropzone?: RoleVmDropzoneListing
  busy: boolean
  onAct: (action: Record<string, unknown>) => Promise<boolean | void>
  onReadBgJob?: (jobId: string) => Promise<RoleVmBgOutput | undefined>
}): unknown {
  const [rootfsPath, setRootfsPath] = useState('')
  const [returnNote, setReturnNote] = useState('')
  const [showCustomImport, setShowCustomImport] = useState(false)
  const [bgPreview, setBgPreview] = useState<RoleVmBgOutput | null>(null)
  const alpine = vmPresets?.[0]

  return (
    <div style={{ ...cardStyle, margin: '12px 0' }}>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>角色专属虚拟空间（WSL2 隔离）</div>
      <div style={{ fontSize: 12, opacity: 0.85, marginBottom: 8 }}>
        宿主状态：{vmHost ? `${vmHost.wslInstalled ? '已就绪' : '未就绪'} — ${vmHost.detail}` : '未检测'}
      </div>
      <label style={{ display: 'block', marginBottom: 8 }}>
        <input
          type="checkbox"
          checked={enabled}
          disabled={busy || !vmHost?.wslInstalled}
          onChange={(e: { target: { checked: boolean } }) =>
            void onAct({ action: 'settings', revision, roleVm: e.target.checked })
          }
        />{' '}
        允许私有会话通过 role_vm 工具访问当前角色的专属隔离虚拟空间（关闭宿主机盘符自动挂载，不抢占前台焦点）
      </label>
      {roleVm ? (
        <div style={{ fontSize: 12, marginTop: 8 }}>
          <div>
            当前角色空间：{roleVm.distroName} · 状态：{STATE_LABEL[roleVm.state] ?? roleVm.state}
            {roleVm.snapshotAvailable ? ' · 已有快照' : ''}
          </div>
          {roleVm.takeoverNote ? <div style={{ marginTop: 4 }}>接管原因：{roleVm.takeoverNote}</div> : null}
          {roleVm.state === 'unprovisioned' ? (
            <div style={{ marginTop: 8 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  disabled={busy || !vmHost?.wslInstalled}
                  onClick={() =>
                    void onAct({ action: 'vm-bootstrap', presetId: alpine?.id ?? 'alpine-3.21-x86_64' })
                  }
                  style={controlStyle}
                >
                  {alpine?.cached ? '使用已缓存 Alpine 一键初始化' : '一键下载并初始化 Alpine 轻量环境'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setShowCustomImport((v) => !v)}
                  style={controlStyle}
                >
                  {showCustomImport ? '收起自定义镜像导入' : '导入本地自定义 .tar 镜像'}
                </button>
              </div>
              <div style={{ opacity: 0.78, marginTop: 4 }}>
                预置镜像：{alpine?.label ?? 'Alpine Linux 3.21.3 (x86_64)'} · SHA-256 强制校验
                {alpine?.cached ? ' · 已本地缓存' : ''}
              </div>
              {showCustomImport ? (
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <input
                    type="text"
                    value={rootfsPath}
                    placeholder="输入本机 Linux rootfs .tar/.tar.gz 路径"
                    onChange={(e: { target: { value: string } }) => setRootfsPath(e.target.value)}
                    style={{ ...controlStyle, flex: 1 }}
                  />
                  <button
                    type="button"
                    disabled={busy || !vmHost?.wslInstalled || !rootfsPath.trim()}
                    onClick={() =>
                      void onAct({ action: 'vm-provision', rootfsArchivePath: rootfsPath.trim() })
                    }
                    style={controlStyle}
                  >
                    初始化空间
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              <button
                type="button"
                disabled={busy || roleVm.state === 'running' || roleVm.state === 'taken-over'}
                onClick={() => void onAct({ action: 'vm-start' })}
                style={controlStyle}
              >
                启动
              </button>
              <button
                type="button"
                disabled={busy || roleVm.state === 'stopped'}
                onClick={() => void onAct({ action: 'vm-stop' })}
                style={controlStyle}
              >
                停止
              </button>
              <button
                type="button"
                disabled={busy || !vmHost?.wslInstalled}
                onClick={() => void onAct({ action: 'vm-open-terminal' })}
                style={controlStyle}
              >
                打开接管终端
              </button>
              {roleVm.state === 'taken-over' ? (
                <>
                  <input
                    type="text"
                    value={returnNote}
                    placeholder="交还说明（可选）"
                    onChange={(e: { target: { value: string } }) => setReturnNote(e.target.value)}
                    style={{ ...controlStyle, minWidth: 160 }}
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void onAct({ action: 'vm-return', note: returnNote.trim() || undefined }).then((ok) => {
                        if (ok !== false) {
                          setReturnNote('')
                        }
                      })
                    }
                    style={controlStyle}
                  >
                    交还给角色继续
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onAct({ action: 'vm-takeover', reason: '用户手动接管虚拟空间' })}
                  style={controlStyle}
                >
                  手动接管
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void onAct({ action: 'vm-snapshot' })}
                style={controlStyle}
              >
                创建快照
              </button>
              <button
                type="button"
                disabled={busy || !roleVm.snapshotAvailable}
                onClick={() => void onAct({ action: 'vm-restore' })}
                style={controlStyle}
              >
                回滚快照
              </button>
              <button
                type="button"
                disabled={busy || roleVm.state === 'stopped'}
                onClick={() => void onAct({ action: 'vm-sync-dropzone' })}
                style={controlStyle}
              >
                同步交换区
              </button>
            </div>
          )}
          {roleVm.state !== 'unprovisioned' && roleVmDropzone ? (
            <div style={{ marginTop: 6, opacity: 0.8 }}>
              交换区：收件箱 {roleVmDropzone.inbox.length} 文件 · 发件箱 {roleVmDropzone.outbox.length} 文件
            </div>
          ) : null}
          {roleVm.state !== 'unprovisioned' && roleVmBgJobs && roleVmBgJobs.length > 0 ? (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>
                虚拟空间后台作业（{roleVmBgJobs.length}）
              </div>
              {roleVmBgJobs.map((job) => (
                <div
                  key={job.jobId}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 6,
                    alignItems: 'center',
                    marginBottom: 4
                  }}
                >
                  <code>{job.jobId}</code>
                  <span>{job.status === 'running' ? '运行中' : `已退出(${job.exitCode ?? 0})`}</span>
                  <span style={{ opacity: 0.82 }}>{job.command.slice(0, 60)}</span>
                  {onReadBgJob ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void onReadBgJob(job.jobId).then((out) => {
                          if (out) {
                            setBgPreview(out)
                          }
                        })
                      }
                      style={controlStyle}
                    >
                      查看日志
                    </button>
                  ) : null}
                  {job.status === 'running' ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onAct({ action: 'vm-bg-stop', jobId: job.jobId })}
                      style={controlStyle}
                    >
                      停止
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          {bgPreview ? (
            <div style={{ marginTop: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>
                  作业日志：<code>{bgPreview.jobId}</code>
                  {bgPreview.truncated ? '（已截断尾部）' : ''}
                </span>
                <button type="button" onClick={() => setBgPreview(null)} style={controlStyle}>
                  关闭日志
                </button>
              </div>
              <pre
                style={{
                  margin: '4px 0 0',
                  padding: 8,
                  maxHeight: 180,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  background: 'rgba(128,128,128,0.08)',
                  borderRadius: 6
                }}
              >
                {bgPreview.output || '（暂无输出）'}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
