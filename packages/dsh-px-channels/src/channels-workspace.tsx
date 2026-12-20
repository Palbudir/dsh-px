import { useState, useSyncExternalStore } from 'react'
import { createPanelShadowNavigation, type PanelShadowHost } from '../../shared/panel-shadow-navigation'
import { ChannelsPanel } from './channels-panel'
import type { NavigationCapabilities } from './official-im-section'

export function registerChannelsWorkspace(
  host: PanelShadowHost,
  navigation: NavigationCapabilities
): () => void {
  const Main = () => {
    const [notice, setNotice] = useState('')
    const hasOfficialBots = useSyncExternalStore(
      (listener) => host.slots.subscribe('main', listener),
      () => shadow.hasNative()
    )
    return (
      <div
        className="px-ui"
        style={{ height: '100%', minWidth: 0, display: 'flex', flexDirection: 'column' }}
      >
        <div
          className="px-actions"
          style={{
            margin: '14px 20px 0',
            paddingBottom: 10,
            borderBottom: '1px solid var(--px-border)',
            flexShrink: 0
          }}
        >
          <button type="button" onClick={() => host.layout.selectPanel(null)}>
            返回会话
          </button>
          <button type="button" className="px-primary" aria-pressed="true">
            渠道与角色路由
          </button>
          <button
            type="button"
            disabled={!hasOfficialBots}
            title={
              hasOfficialBots
                ? '打开官方机器人扫码与凭据管理页（飞书 / QQ Bot）'
                : '官方机器人插件（@deepseek-ai/dsh-im-bundle）当前未启用'
            }
            onClick={() => {
              setNotice('')
              try {
                shadow.openNative()
              } catch (err: unknown) {
                setNotice(err instanceof Error ? err.message : String(err))
              }
            }}
          >
            官方机器人连接（飞书 / QQ Bot）
          </button>
        </div>
        {notice && (
          <p role="alert" style={{ margin: '10px 20px 0' }}>
            {notice}
          </p>
        )}
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <ChannelsPanel navigation={navigation} />
        </div>
      </div>
    )
  }

  const Icon = ({ size = 20 }: { size?: number }) => (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7A2.5 2.5 0 0 1 17.5 16H11l-4.5 4v-4H6.5A2.5 2.5 0 0 1 4 13.5v-7Z" />
      <path d="M8.5 9.5h7M8.5 12.5h4.5" />
    </svg>
  )

  const shadow = createPanelShadowNavigation(host, {
    panelKey: 'im-bots',
    label: '渠道与协作',
    order: 20,
    component: Main,
    icon: Icon,
    missingNativeMessage: '官方机器人页面未启用，请检查 @deepseek-ai/dsh-im-bundle 插件状态。'
  })

  const ReturnOverlay = () => {
    const panelInfo = useSyncExternalStore(host.layout.panelInfo.subscribe, host.layout.panelInfo.getSnapshot)
    const state = useSyncExternalStore(shadow.subscribeState, shadow.getSnapshot)
    if (panelInfo.activePanelId !== 'im-bots' || !state.nativeActive) {
      return null
    }
    return (
      <div
        className="px-ui"
        style={{
          position: 'fixed',
          bottom: 24,
          right: 24,
          zIndex: 1100,
          pointerEvents: 'auto'
        }}
      >
        <button
          type="button"
          className="px-primary"
          style={{
            borderRadius: 999,
            padding: '8px 16px',
            boxShadow: '0 6px 18px rgba(15, 23, 42, 0.14)'
          }}
          onClick={() => shadow.open()}
        >
          ← 返回渠道与角色路由
        </button>
      </div>
    )
  }

  const stopReturnOverlay = host.slots.inject('shell.overlay', () =>
    host.slots.register({ name: 'shell.overlay', id: 'dsh-px-channels-return', order: 95 }, ReturnOverlay)
  )

  return () => {
    stopReturnOverlay()
    shadow.dispose()
  }
}
