import { useEffect, useState } from 'react'
import { createNativeSidebar, type NativeSidebarHost } from '../../shared/native-sidebar'
import { controlStyle, installUiStyles } from '../../shared/ui'
import { requestJson } from '../../shared/client-http'
import {
  BROWSER_LABEL,
  ComputerPermissionsSection,
  ComputerSettingsCard,
  type View
} from './computer-settings-sections'
import { ComputerVmSection } from './computer-vm-section'
import type { RoleVmBgOutput } from '../../shared/role-vm-contract'
import type { ActivityEntry } from './runtime'

export const inject: string[] = []

interface ClientPluginContext {
  effect?: (fn: () => () => void, label: string) => unknown
  inject: (services: string[], callback: (host: NativeSidebarHost) => unknown) => unknown
}

const OUTCOME: Record<ActivityEntry['outcome'], string> = {
  ok: '工具已返回',
  error: '失败',
  denied: '已拦截',
  rejected: '未获允许'
}

function time(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
}

function ComputerPanel({ sessionId, visible }: { sessionId: string; visible: boolean }): unknown {
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const url = `/dsh-px-computer?sessionId=${encodeURIComponent(sessionId)}`

  useEffect(() => {
    if (!visible) {
      return
    }
    const ac = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const data = await requestJson<View>(url, { signal: ac.signal })
        if (!ac.signal.aborted) {
          setView(data)
          setError('')
        }
      } catch (e: unknown) {
        if (!ac.signal.aborted) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }
      if (!ac.signal.aborted) {
        timer = setTimeout(() => void refresh(), 2500)
      }
    }
    void refresh()
    return () => {
      ac.abort()
      clearTimeout(timer)
    }
  }, [url, visible])

  const act = async (action: Record<string, unknown>): Promise<boolean> => {
    setBusy(true)
    setError('')
    try {
      setView(
        await requestJson<View>(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...action, revision: view?.settings.revision })
        })
      )
      return true
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  const readBgJob = async (jobId: string): Promise<RoleVmBgOutput | undefined> => {
    setBusy(true)
    setError('')
    try {
      const res = await requestJson<{ bgOutput: RoleVmBgOutput }>(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'vm-bg-read', jobId })
      })
      return res.bgOutput
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
      return undefined
    } finally {
      setBusy(false)
    }
  }

  const s = view?.settings
  const supported = view?.status.platform === 'win32'
  const anyEnabled =
    !!s && (s.desktop || s.browser !== 'off' || s.independentInstances === true || s.roleVm === true)
  return (
    <div
      className="px-ui"
      style={{ padding: 16, height: '100%', overflow: 'auto', overflowWrap: 'anywhere', fontSize: 13 }}
    >
      <h3>电脑操作</h3>
      <p className="px-muted">
        本机桌面由官方 Windows CUA（后台优先，默认开启）驱动并叠加 PX 硬安全护栏，同时提供三模式本地 Edge
        浏览器、WSL2 角色专属虚拟空间与可选的 Minecraft 独立输入桥。终端、密码管理器、安全/UAC
        窗口、远程控制软件与 DSH 自身始终不能操作。
      </p>
      {error && <p role="alert">{error}</p>}
      {!view && !error && <p>正在读取…</p>}
      {view && !supported && <p className="px-empty">电脑操作目前只支持 Windows。</p>}
      {view && s && supported && (
        <>
          <ComputerSettingsCard view={view} busy={busy} onAct={act} />

          <div className="px-actions">
            {view.session.paused ? (
              <button
                className="px-primary"
                style={controlStyle}
                disabled={busy}
                onClick={() => void act({ action: 'resume' })}
              >
                恢复本会话的电脑操作
              </button>
            ) : (
              <button
                className="px-danger"
                style={controlStyle}
                disabled={busy || !anyEnabled}
                onClick={() => void act({ action: 'pause' })}
              >
                停止并暂停本会话
              </button>
            )}
          </div>
          {view.session.paused && (
            <p role="status">已暂停：agent 在本会话中的电脑、CUA 与浏览器操作都会被拒绝。</p>
          )}
          {!!view.status.browsers?.length && (
            <div className="px-card">
              <strong>浏览器占用</strong>
              <ul>
                {view.status.browsers.map((owner) => (
                  <li key={owner.generation}>
                    {owner.role ? `${owner.role} · ` : ''}
                    {owner.title ?? (owner.sessionId === sessionId ? '当前会话' : '其他会话')}
                    {' · '}
                    {BROWSER_LABEL[owner.mode] ?? owner.mode}
                    {' · '}
                    {{
                      opening: '正在连接',
                      ready: owner.activeCalls ? '正在操作' : '保持连接',
                      closing: '正在释放',
                      'close-failed': '释放失败'
                    }[owner.phase] ?? owner.phase}{' '}
                    <button
                      style={controlStyle}
                      disabled={busy || owner.phase === 'closing'}
                      onClick={() =>
                        void act({
                          action: 'release-browser',
                          owner: owner.sessionId,
                          generation: owner.generation
                        })
                      }
                    >
                      {owner.phase === 'close-failed' ? '重试释放' : '释放此连接'}
                    </button>
                    {owner.error && <p role="alert">{owner.error}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <ComputerPermissionsSection view={view} busy={busy} onAct={act} />
          <ComputerVmSection
            enabled={view.settings.roleVm === true}
            revision={view.settings.revision}
            vmHost={view.vmHost}
            vmPresets={view.vmPresets}
            roleVm={view.roleVm}
            roleVmBgJobs={view.roleVmBgJobs}
            roleVmDropzone={view.roleVmDropzone}
            busy={busy}
            onAct={act}
            onReadBgJob={readBgJob}
          />

          <h4>操作记录</h4>
          {view.session.log.length === 0 ? (
            <p className="px-empty">本会话还没有电脑操作。</p>
          ) : (
            <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {view.session.log.map((entry, index) => (
                <li
                  key={`${entry.at}-${index}`}
                  style={{ borderBottom: '1px solid var(--px-border)', padding: '6px 0' }}
                >
                  <div className="px-actions" style={{ margin: 0 }}>
                    <span className="px-muted">{time(entry.at)}</span>
                    <code>{entry.tool}</code>
                    <span className={entry.outcome === 'ok' ? 'px-muted' : 'px-danger'}>
                      {OUTCOME[entry.outcome]}
                    </span>
                  </div>
                  <div>{entry.target}</div>
                  {entry.detail && <div className="px-muted">{entry.detail}</div>}
                  {entry.message && <div className="px-muted">{entry.message}</div>}
                </li>
              ))}
            </ol>
          )}
          <p className="px-muted">
            记录只保存在本次运行中，最多 200 条；护栏拦截、确认与拒绝也写入会话日志。
          </p>
        </>
      )}
    </div>
  )
}

export function apply(ctx: ClientPluginContext): void {
  installUiStyles(ctx)
  ctx.inject(['sidebarRight', 'sidebarRightTabs', 'slots'], (host) =>
    host.effect(
      () =>
        createNativeSidebar(host).registerTab({
          id: 'dsh-px-computer',
          title: '电脑操作',
          description: '管理桌面 CUA 护栏、三模式本地 Edge 与角色虚拟空间',
          order: 18,
          component: ({ scope, visible }) => (
            <ComputerPanel key={scope.sessionId} sessionId={scope.sessionId} visible={visible} />
          )
        }),
      'computer: panel'
    )
  )
}
