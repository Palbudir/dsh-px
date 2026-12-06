import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { requestJson } from '../../shared/client-http'
import type { createCapabilities } from '../../shared/client-capabilities'
import { defaultChannelAttention } from './core/channel-attention'
import type { ChannelConfiguration } from './channel-settings'
import { RoleMailPanel } from './role-mail-panel'
import { QqSettingsPanel } from './qq/qq-panel'
import { VmSpacePanel } from './vm-space-panel'
import { FeishuAccountEditor, type FeishuEdit } from './feishu-account-editor'
import {
  FeishuAccountCard,
  type FeishuActivity,
  type FeishuReplyConfirm,
  type FeishuRuntime
} from './feishu-account-card'

type ValueChangeEvent = { target: { value: string } }
type ChannelTab = 'feishu' | 'qq' | 'mail' | 'vm-space'

export interface ChannelNavigation {
  openSession?: (id: string) => void | Promise<void>
  openPlugin?: (name: string) => void
}

type Navigation = ReturnType<typeof createCapabilities<ChannelNavigation>>

interface ChannelsView {
  revision: string
  configuration: ChannelConfiguration
  available: boolean
  componentEnabled: boolean
  roles: Array<{ id: string; name: string }>
  accounts: Array<{ botId: string; channel: string }>
  runtimes: FeishuRuntime[]
  activities: FeishuActivity[]
  knownChats: Array<{ accountId: string; conversations: Array<{ conversationId: string; kind: string }> }>
  failures: Array<{ id: string; error: string }>
  discoveryError?: string
}

interface AccountDescription {
  accountId: string
  name: string
  fingerprint: string
  connected: boolean
  supported: boolean
  reception?: { mode: string; active: boolean }
}

const CHANNEL_TABS: ReadonlyArray<{ id: ChannelTab; label: string }> = [
  { id: 'feishu', label: '飞书渠道' },
  { id: 'qq', label: 'QQ 账号' },
  { id: 'mail', label: '角色通信' },
  { id: 'vm-space', label: '虚拟空间' }
]

function postChannels<T>(body: unknown): Promise<T> {
  return requestJson<T>('/dsh-px-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
}

export function ChannelsPanel({ navigation }: { navigation: Navigation }): unknown {
  const nav = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
  const [tab, setTab] = useState<ChannelTab>('feishu')
  const [view, setView] = useState<ChannelsView | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState<FeishuEdit | null>(null)
  const [selected, setSelected] = useState('')
  const [description, setDescription] = useState<AccountDescription | null>(null)
  const [confirm, setConfirm] = useState<FeishuReplyConfirm | null>(null)
  const alive = useRef(true)
  const sequence = useRef(0)

  async function refresh(signal?: AbortSignal): Promise<void> {
    const request = ++sequence.current
    const data = await requestJson<ChannelsView>('/dsh-px-channels', { signal })
    if (alive.current && request === sequence.current) {
      setView(data)
      setError('')
    }
  }

  useEffect(() => {
    alive.current = true
    if (tab !== 'feishu') {
      return () => {
        alive.current = false
      }
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined

    async function poll(): Promise<void> {
      try {
        await refresh(controller.signal)
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : '无法读取渠道状态')
        }
      }
      if (!controller.signal.aborted) {
        timer = setTimeout(() => {
          void poll()
        }, 5000)
      }
    }

    void poll()
    return () => {
      alive.current = false
      controller.abort()
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }, [tab])

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await work()
    } catch (err) {
      if (alive.current) {
        setError(err instanceof Error ? err.message : '操作未完成')
      }
    } finally {
      if (alive.current) {
        setBusy(false)
      }
    }
  }

  async function command(body: unknown): Promise<void> {
    await postChannels(body)
    try {
      await refresh()
    } catch {
      if (alive.current) {
        setNotice('操作已受理，但状态暂未刷新；请稍后刷新查看。')
      }
    }
  }

  function openSession(id?: string): void {
    if (id && nav.openSession) {
      void run(async () => {
        await nav.openSession!(id)
        setNotice('会话已在工作区选中，关闭设置后即可查看。')
      })
    }
  }

  function beginNewFeishuAccount(): void {
    if (!view || !description || !view.roles.length) {
      return
    }
    setEdit({
      revision: view.revision,
      configuration: structuredClone(view.configuration),
      account: {
        provider: 'feishu',
        accountId: description.accountId,
        fingerprint: description.fingerprint,
        enabled: false,
        roleId: view.roles[0].id,
        workspace: '',
        routeRevision: 1,
        authorizedUsers: [],
        publicInstructions: '',
        attention: { ...defaultChannelAttention(), allowAgentChanges: true }
      }
    })
  }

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

      {tab === 'qq' && <QqSettingsPanel />}
      {tab === 'mail' && <RoleMailPanel />}
      {tab === 'vm-space' && <VmSpacePanel />}

      {tab === 'feishu' && (
        <div>
          <p className="px-muted">
            连接飞书账号、选择接收角色，并核对消息与回复。账号凭据仍在原生插件中管理。
          </p>
          <div className="px-actions">
            <button disabled={busy} onClick={() => void run(() => refresh())}>
              刷新状态
            </button>
            {nav.openPlugin && (
              <button onClick={() => nav.openPlugin?.('@xmanrui/dsh-im')}>打开原生 IM</button>
            )}
          </div>
          {error && <p role="alert">{error}</p>}
          {notice && <p role="status">{notice}</p>}
          {!view ? (
            <p role="status">正在读取渠道状态…</p>
          ) : (
            <>
              {!view.available && (
                <p role="status">原生渠道服务尚未就绪。已保存的配置保留；请检查 IM 与角色插件是否已启用。</p>
              )}
              {!view.componentEnabled && (
                <p role="status">渠道配置项已在内置插件中停用，已保存的账号设置仍然保留。</p>
              )}
              {view.discoveryError && <p role="alert">{view.discoveryError}</p>}
              {view.failures.map((row) => (
                <p key={row.id} role="alert">
                  {row.id}：{row.error}
                </p>
              ))}
              <section className="px-card">
                <h3>添加飞书账号</h3>
                <p className="px-muted">
                  先在原生 IM 配置账号，再核对身份。可接收文字交流，并让明确授权的成员发起原生任务。
                </p>
                <div className="px-actions">
                  <select
                    aria-label="选择飞书账号"
                    disabled={busy}
                    value={selected}
                    onChange={(e: ValueChangeEvent) => {
                      setSelected(e.target.value)
                      setDescription(null)
                    }}
                  >
                    <option value="">选择已配置的机器人</option>
                    {view.accounts
                      .filter(
                        (a) =>
                          a.channel === 'feishu' &&
                          !view.configuration.accounts.some((c) => c.accountId === a.botId)
                      )
                      .map((a) => (
                        <option key={a.botId} value={a.botId}>
                          {a.botId}
                        </option>
                      ))}
                  </select>
                  <button
                    disabled={busy || !selected}
                    onClick={() =>
                      void run(async () => {
                        const result = await requestJson<AccountDescription>(
                          '/dsh-px-channels?describe=' + encodeURIComponent(selected)
                        )
                        if (alive.current) {
                          setDescription(result)
                        }
                      })
                    }
                  >
                    核对账号
                  </button>
                </div>
                {description &&
                  !view.configuration.accounts.some(
                    (account) => account.accountId === description.accountId
                  ) && (
                    <div>
                      <p>
                        {description.name} · {description.connected ? '已连接' : '未连接'} ·{' '}
                        {description.supported ? '支持 PX 接收与恢复' : '需要配套 IM 接收适配'}
                      </p>
                      <button
                        disabled={busy || !description.supported || !view.roles.length || !!edit}
                        onClick={beginNewFeishuAccount}
                      >
                        配置此账号
                      </button>
                    </div>
                  )}
              </section>
              {edit && (
                <FeishuAccountEditor
                  key={edit.account.accountId + edit.revision}
                  edit={edit}
                  roles={view.roles}
                  available={view.available && view.componentEnabled}
                  observedMembers={
                    view.runtimes.find((r) => r.accountId === edit.account.accountId)?.observedMembers ?? []
                  }
                  onClose={() => setEdit(null)}
                  onSaved={refresh}
                />
              )}
              {!view.configuration.accounts.length && !edit && (
                <div className="px-empty">尚未启用 PX 渠道接收。原生 IM 与 QQ 的现有设置不会自动改变。</div>
              )}
              {view.configuration.accounts.map((account) => {
                const runtime = view.runtimes.find((r) => r.accountId === account.accountId)
                const activity = view.activities.find((r) => r.accountId === account.accountId)
                const known =
                  view.knownChats.find((row) => row.accountId === account.accountId)?.conversations ?? []
                return (
                  <FeishuAccountCard
                    key={account.accountId}
                    account={account}
                    revision={view.revision}
                    available={view.available}
                    componentEnabled={view.componentEnabled}
                    roles={view.roles}
                    knownChats={known}
                    runtime={runtime}
                    activity={activity}
                    busy={busy}
                    editing={!!edit}
                    canOpenSession={Boolean(nav.openSession)}
                    confirm={confirm}
                    onConfirmChange={setConfirm}
                    onEdit={() =>
                      setEdit({
                        revision: view.revision,
                        configuration: structuredClone(view.configuration),
                        account: structuredClone(account)
                      })
                    }
                    onRefresh={() => refresh()}
                    onRun={run}
                    onCommand={command}
                    onOpenSession={openSession}
                    onNotice={setNotice}
                  />
                )
              })}
            </>
          )}
        </div>
      )}
    </div>
  )
}
