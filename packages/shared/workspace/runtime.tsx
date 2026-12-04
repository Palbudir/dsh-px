import { useState } from 'react'
import { createNativeSidebar } from '../native-sidebar'
import { createCapabilities } from '../client-capabilities'
import { installUiStyles } from '../ui'
import { installOwnedStyle, type Client, type StyleOwner } from './contracts'
import { base, errorText, post, useData, useOperation } from './data'

export { installOwnedStyle, type StyleOwner }

export const WORKSPACE_CSS = `
[data-dsh-px-layout-owner]{padding-top:var(--dsh-px-toolbar-height,46px);box-sizing:border-box;grid-template-rows:minmax(0,1fr)}
[data-dsh-px-layout-owner][data-rightbar-fullscreen]{padding-top:0}
[data-dsh-px-layout-owner][data-rightbar-fullscreen] .px-bar{display:none}
[data-windows-titlebar] [data-dsh-px-layout-owner]{padding-top:calc(var(--dsh-windows-titlebar-height,0px) + var(--dsh-px-toolbar-height,46px))}
[data-windows-titlebar] [data-dsh-px-layout-owner] .px-bar{top:var(--dsh-windows-titlebar-height,0px)}
[data-windows-titlebar] [data-dsh-px-layout-owner][data-rightbar-fullscreen]{padding-top:var(--dsh-windows-titlebar-height,0px)}
.px-bar{position:absolute;inset:0 0 auto;min-height:46px;box-sizing:border-box;pointer-events:auto;background:var(--px-bg);border-bottom:1px solid var(--px-border);display:flex;flex-direction:column;padding:6px 12px;gap:6px;isolation:isolate}
.px-tools{display:flex;align-items:center;gap:4px;overflow-x:auto;scrollbar-width:thin}.px-tools>button{white-space:nowrap;flex:none;border-color:transparent;background:transparent;padding:4px 8px}
.px-status{margin-left:auto;white-space:nowrap;color:var(--px-muted);font-size:12px;padding:0 5px}
.px-tool-popup{position:absolute;left:12px;top:calc(100% + 4px);width:288px;max-width:calc(100% - 24px);max-height:min(560px,calc(100dvh - 120px));overflow:auto;box-sizing:border-box;padding:6px;background:var(--px-bg);border:1px solid var(--px-border);border-radius:12px;box-shadow:0 8px 28px #0002;z-index:3;animation:px-panel-in 100ms ease-out}
.px-tool-group+.px-tool-group{border-top:1px solid var(--px-border);margin-top:4px;padding-top:4px}
.px-tool-heading{padding:4px 8px;color:var(--px-muted);font-size:11px}
.px-tool-group>button{display:flex;width:100%;justify-content:flex-start;border-color:transparent;background:transparent;padding:5px 8px;text-align:left}
.px-tool-popup .px-dependency-warning{padding:6px 8px}
.px-bar-error{position:absolute;right:12px;top:calc(100% + 2px);max-width:min(540px,calc(100vw - 24px));border:1px solid var(--px-error);background:var(--px-bg);padding:9px 12px;border-radius:9px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;box-shadow:0 4px 18px #0002;z-index:2}
.px-dependency-warning{font-size:12px;line-height:1.5;color:var(--px-muted)}
.px-panel{padding:16px;height:100%;overflow:auto;overflow-wrap:anywhere;box-sizing:border-box;animation:px-panel-in 130ms ease-out}
.px-panel h3{font-size:17px;line-height:1.45;margin:0 0 8px}.px-panel h4{font-size:14px;margin:4px 0}.px-panel p{margin:8px 0 12px}
.px-panel label{display:block;font-size:13px}.px-panel :is(textarea,input,select){display:block;width:100%;margin:5px 0 12px}.px-panel textarea{min-height:80px}
.px-panel fieldset{border:0;margin:0;padding:0;min-width:0}.px-panel fieldset:disabled{opacity:.7}
.px-panel label.px-check{display:flex;gap:7px;align-items:center}.px-panel input[type=checkbox]{display:inline;width:16px;height:16px;margin:0}
.px-panel pre,.px-panel blockquote{white-space:pre-wrap;margin:9px 0;max-height:220px;overflow:auto;font:inherit}.px-panel blockquote{border-left:3px solid var(--px-accent);padding-left:11px;color:var(--px-muted)}
.px-load-status{font-size:12px;min-height:20px;color:var(--px-muted);display:block}
.px-quote-wrap{display:inline-flex;flex:none}
.px-ui .px-quote-action{width:28px;height:28px;min-height:28px!important;padding:5px!important;box-sizing:border-box;white-space:nowrap;flex:none;border-color:transparent;background:transparent}
.px-quote-action-label{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
@keyframes px-panel-in{from{opacity:.6}to{opacity:1}}
@media(max-width:1000px){.px-status{display:none}.px-bar{padding-left:6px;padding-right:6px}.px-tools>button{padding-inline:6px}}
@media(max-width:560px){.px-tools{min-height:34px}}
`

export const inject = ['slots', 'sessions', 'uiWorkspace', 'conversation', 'layout']

export function createWorkspaceClient(raw: Omit<Client, 'capabilities'>): Client {
  const capabilities = createCapabilities<ReturnType<Client['capabilities']['getSnapshot']>>({})
  const ctx: Client = {
    sessions: raw.sessions,
    layout: raw.layout,
    uiWorkspace: raw.uiWorkspace,
    conversation: raw.conversation,
    slots: raw.slots,
    effect: raw.effect.bind(raw),
    inject: raw.inject.bind(raw),
    capabilities
  }
  installUiStyles(ctx)
  installOwnedStyle(ctx, 'workspace', WORKSPACE_CSS)
  ctx.inject(['sidebarRight'], (host) => {
    const terminal = host.sidebarRight
    capabilities.set({ terminal })
    host.effect(
      () => () => {
        if (capabilities.getSnapshot().terminal === terminal) {
          capabilities.set({ terminal: undefined })
        }
      },
      'workspace: terminal capability'
    )
  })
  ctx.inject(['sidebarRightTabs'], (host) => {
    const nativeTabs = host.sidebarRightTabs
    capabilities.set({ nativeTabs })
    host.effect(
      () => () => {
        if (capabilities.getSnapshot().nativeTabs === nativeTabs) {
          capabilities.set({ nativeTabs: undefined })
        }
      },
      'workspace: native panel registry'
    )
  })
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], (host) => {
    if (typeof host.sidebarRightTabs.entries !== 'function') {
      return
    }
    const sidebar = createNativeSidebar(host)
    capabilities.set({ sidebar })
    host.effect(
      () => () => {
        if (capabilities.getSnapshot().sidebar === sidebar) {
          capabilities.set({ sidebar: undefined })
        }
      },
      'workspace: panels'
    )
  })
  return ctx
}

interface StorageStatus {
  ready: boolean
  error?: string
  revision: string
  snapshots: { id: string; createdAt: number; annotations: number; schedules: number }[]
}

export function StorageNotice({
  visible,
  onRestored
}: {
  visible: boolean
  onRestored: () => void
}): unknown {
  const status = useData<StorageStatus>(`${base}/storage`, visible)
  const [selected, setSelected] = useState<string | null>(null)
  const [failure, setFailure] = useState('')
  const [busy, run] = useOperation('storage:restore')
  if (!status.data || status.data.ready) {
    return null
  }
  return (
    <section className="px-card" role="alert">
      <h4>批注与定时存储需要恢复</h4>
      <p>{status.data.error} 会话正文与产物仍可查看。</p>
      {failure ? <p>{failure}</p> : null}
      {status.data.snapshots.length ? (
        <>
          <p>恢复会保留当前损坏文件，并暂停全部定时任务；核对后再启用。</p>
          {status.data.snapshots.map((snapshot) => (
            <div className="px-actions" key={snapshot.id}>
              <span>
                {new Date(snapshot.createdAt).toLocaleString()} · {snapshot.annotations} 条批注 ·{' '}
                {snapshot.schedules} 个任务
              </span>
              <button disabled={busy} onClick={() => setSelected(snapshot.id)}>
                选择此快照
              </button>
            </div>
          ))}
          {selected ? (
            <div className="px-actions">
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    setFailure('')
                    try {
                      await post('storage', {
                        action: 'restore',
                        snapshotId: selected,
                        revision: status.data!.revision
                      })
                      setSelected(null)
                      status.refresh()
                      onRestored()
                    } catch (err) {
                      setFailure(errorText(err))
                    }
                  })
                }
              >
                {busy ? '恢复中…' : '确认恢复所选快照'}
              </button>
              <button disabled={busy} onClick={() => setSelected(null)}>
                取消
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <p>没有可恢复快照，请从数据目录备份恢复；不会以空数据覆盖当前文件。</p>
      )}
    </section>
  )
}
