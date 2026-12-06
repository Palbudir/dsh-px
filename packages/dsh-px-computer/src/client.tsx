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

  const s = view?.settings
  const supported = view?.status.platform === 'win32'
  return (
    <div
      className="px-ui"
      style={{ padding: 16, height: '100%', overflow: 'auto', overflowWrap: 'anywhere', fontSize: 13 }}
    >
      <h3>电脑操作</h3>
      <p className="px-muted">
        开启后，agent
        可以在你授权的范围内查看并操作本机应用和网页。普通访问遵循会话权限：完全权限直接执行，其余模式首次确认；删除、发送、付款等动作仍需单独确认。终端、密码管理器、安全软件、远程控制软件和
        DSH 本身始终不能操作。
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
                disabled={busy || (!s.desktop && s.browser === 'off')}
                onClick={() => void act({ action: 'pause' })}
              >
                停止并暂停本会话
              </button>
            )}
          </div>
          {view.session.paused && <p role="status">已暂停：agent 在本会话中的电脑和浏览器操作都会被拒绝。</p>}
          {view.status.desktop?.active && (
            <p role="status">
              {view.status.desktop.active.sessionId === sessionId ? '当前会话' : '其他会话'}正在使用桌面驱动；
              另有 {view.status.desktop.queued.length} 项调用排队。取消排队不会中断正在操作的会话。
            </p>
          )}
          {view.status.desktop?.foreground && (
            <div className="px-card" role="status">
              <strong>前台键鼠占用</strong>
              <p>
                {view.status.desktop.foreground.sessionId === sessionId ? '当前会话' : '其他会话'}
                {view.status.desktop.foreground.releasing
                  ? '正在释放；等待已发出的动作结束。'
                  : '保留连续操作；到期或本轮结束后释放。'}{' '}
                截止 {new Date(view.status.desktop.foreground.expiresAt).toLocaleTimeString()}。
                后台查看与独立浏览器不受此占用限制。
              </p>
              <button
                style={controlStyle}
                disabled={busy || view.status.desktop.foreground.releasing}
                onClick={() =>
                  void act({
                    action: 'release-foreground',
                    owner: view.status.desktop!.foreground!.sessionId,
                    generation: view.status.desktop!.foreground!.generation
                  })
                }
              >
                停止占用并暂停其电脑操作
              </button>
            </div>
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
          {!!view.session.foreground?.length && (
            <div className="px-card">
              <strong>本会话可前台控制的窗口</strong>
              <ul>
                {view.session.foreground.map((window) => (
                  <li key={window.key}>{window.label}</li>
                ))}
              </ul>
              <button
                style={controlStyle}
                disabled={busy}
                onClick={() => void act({ action: 'revoke-window-control' })}
              >
                停止并撤销窗口控制
              </button>
            </div>
          )}

          <ComputerPermissionsSection view={view} busy={busy} onAct={act} />
          <ComputerVmSection
            enabled={view.settings.roleVm === true}
            revision={view.settings.revision}
            vmHost={view.vmHost}
            roleVm={view.roleVm}
            busy={busy}
            onAct={act}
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
          <p className="px-muted">记录只保存在本次运行中，最多 200 条；确认与拒绝也写入会话日志。</p>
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
          order: 18,
          component: ({ scope, visible }) => (
            <ComputerPanel key={scope.sessionId} sessionId={scope.sessionId} visible={visible} />
          )
        }),
      'computer: panel'
    )
  )
}
