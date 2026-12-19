import { useState } from 'react'
import { RoleMailPanel } from './role-mail-panel'
import { QqSettingsPanel } from './qq/qq-panel'
import { VmSpacePanel } from './vm-space-panel'
import { OfficialImSection, type ChannelNavigation, type NavigationCapabilities } from './official-im-section'

export type { ChannelNavigation }

type ChannelTab = 'feishu' | 'qq' | 'mail' | 'vm-space'

const CHANNEL_TABS: ReadonlyArray<{ id: ChannelTab; label: string }> = [
  { id: 'feishu', label: '飞书渠道' },
  { id: 'qq', label: 'QQ 账号' },
  { id: 'mail', label: '角色通信' },
  { id: 'vm-space', label: '虚拟空间' }
]

export function ChannelsPanel({ navigation }: { navigation: NavigationCapabilities }): unknown {
  const [tab, setTab] = useState<ChannelTab>('feishu')

  return (
    <div className="px-ui" style={{ padding: 20, maxWidth: 1100, margin: 'auto' }}>
      <h2>渠道与协作</h2>
      <p>连接外部渠道账号、配置负责接收的角色，并管理角色间通信与消息核对。</p>
      <div role="tablist" aria-label="渠道分类" className="px-actions" style={{ marginBottom: 16 }}>
        {CHANNEL_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? 'px-primary' : undefined}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'feishu' && <OfficialImSection provider="feishu" navigation={navigation} />}
      {tab === 'qq' && (
        <div>
          <OfficialImSection provider="qq-official" navigation={navigation} />
          <hr style={{ margin: '24px 0', opacity: 0.2 }} />
          <QqSettingsPanel />
        </div>
      )}
      {tab === 'mail' && <RoleMailPanel />}
      {tab === 'vm-space' && <VmSpacePanel />}
    </div>
  )
}
