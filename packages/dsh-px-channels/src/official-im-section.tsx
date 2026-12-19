import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { requestJson } from '../../shared/client-http'
import type { createCapabilities } from '../../shared/client-capabilities'
import { defaultChannelAttention } from './core/channel-attention'
import { providerDisplayName } from './core/channel-provider'
import type { ChannelConfiguration, ChannelProvider } from './channel-settings'
import { FeishuAccountEditor, type FeishuEdit } from './feishu-account-editor'
import {
  FeishuAccountCard,
  type FeishuActivity,
  type FeishuReplyConfirm,
  type FeishuRuntime
} from './feishu-account-card'

type ValueChangeEvent = { target: { value: string } }

export interface ChannelNavigation {
  openSession?: (id: string) => void | Promise<void>
  openPlugin?: (name: string) => void
}

export type NavigationCapabilities = ReturnType<typeof createCapabilities<ChannelNavigation>>

interface OfficialBotItem {
  botId: string
  connectorId?: string
  platform?: string
  channel: ChannelProvider
  label?: string
  appId?: string
  enabled?: boolean
  connected?: boolean
  stateKind?: string
  fingerprint?: string
}

interface ChannelsView {
  revision: string
  configuration: ChannelConfiguration
  available: boolean
  componentEnabled: boolean
  roles: Array<{ id: string; name: string }>
  accounts: OfficialBotItem[]
  runtimes: FeishuRuntime[]
  activities: FeishuActivity[]
  knownChats: Array<{ accountId: string; conversations: Array<{ conversationId: string; kind: string }> }>
  failures: Array<{ id: string; error: string }>
  discoveryError?: string
}

interface AccountDescription {
  accountId: string
  provider: ChannelProvider
  name: string
  fingerprint: string
  connected: boolean
  supported: boolean
  reception?: { mode: string; active: boolean }
}

function postChannels<T>(body: unknown): Promise<T> {
  return requestJson<T>('/dsh-px-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
}

export function OfficialImSection({
  provider,
  navigation
}: {
  provider: ChannelProvider
  navigation: NavigationCapabilities
}): unknown {
  const nav = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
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

  const label = providerDisplayName(provider)
  const isOfficialQq = provider === 'qq-official'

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
  }, [provider])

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

  function beginNewAccount(): void {
    if (!view || !description || !view.roles.length) {
      return
    }
    setEdit({
      revision: view.revision,
      configuration: structuredClone(view.configuration),
      account: {
        provider: description.provider ?? provider,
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

  const configuredAccounts = (view?.configuration.accounts ?? []).filter(
    (account) => account.provider === provider
  )
  const discoverableBots = (view?.accounts ?? []).filter(
    (bot) =>
      bot.channel === provider &&
      !(view?.configuration.accounts ?? []).some((configured) => configured.accountId === bot.botId)
  )

  return (
    <div style={{ marginBottom: isOfficialQq ? 28 : 0 }}>
      {isOfficialQq && <h3 style={{ marginTop: 0 }}>官方 QQ 机器人（扫码绑定）</h3>}
      <p className="px-muted">
        {isOfficialQq
          ? '通过官方 IM 连接器（@deepseek-ai/dsh-im-connector-qq）扫码绑定 QQ 机器人，统一配置角色、三级注意力（专注/普通/仅通知）、授权成员与工作目录。未在 PX 启用的机器人继续由官方 IM 默认处理。'
          : '连接官方 IM 飞书机器人、选择接收角色，并核对消息与回复。机器人凭据在官方 IM 连接器中管理；个人飞书 CLI 账号与技能请通过飞书插件配置。'}
      </p>
      <div className="px-actions">
        <button disabled={busy} onClick={() => void run(() => refresh())}>
          刷新状态
        </button>
        {nav.openPlugin && (
          <button onClick={() => nav.openPlugin?.('@deepseek-ai/dsh-im-bundle')}>
            {isOfficialQq ? '打开官方 IM 连接器（扫码绑定）' : '打开官方 IM 连接器'}
          </button>
        )}
        {!isOfficialQq && nav.openPlugin && (
          <button onClick={() => nav.openPlugin?.('@deepseek-ai/dsh-feishu')}>配置飞书 CLI 账号与技能</button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!view ? (
        <p role="status">正在读取渠道状态…</p>
      ) : (
        <>
          {!view.available && (
            <p role="status">
              官方 IM 连接器服务尚未就绪。已保存的配置保留；请检查官方 IM 与角色插件是否已启用。
            </p>
          )}
          {!view.componentEnabled && (
            <p role="status">渠道配置项已在内置插件中停用，已保存的账号设置仍然保留。</p>
          )}
          {view.discoveryError && <p role="alert">{view.discoveryError}</p>}
          {view.failures
            .filter(
              (row) =>
                row.id === 'configuration' ||
                row.id === 'preset' ||
                configuredAccounts.some((account) => account.accountId === row.id)
            )
            .map((row) => (
              <p key={row.id} role="alert">
                {row.id}：{row.error}
              </p>
            ))}
          <section className="px-card">
            <h3>{isOfficialQq ? '添加官方 QQ 机器人' : '添加飞书账号'}</h3>
            <p className="px-muted">
              {isOfficialQq
                ? '先在官方 IM 连接器中扫码绑定 QQ 机器人，再核对身份并配置接收角色、关注模式与授权成员。'
                : '先在官方 IM 连接器中配置飞书机器人，再核对身份。可接收文字交流，并让明确授权的成员发起原生任务。'}
            </p>
            <div className="px-actions">
              <select
                aria-label={`选择${label}`}
                disabled={busy}
                value={selected}
                onChange={(e: ValueChangeEvent) => {
                  setSelected(e.target.value)
                  setDescription(null)
                }}
              >
                <option value="">选择已配置的机器人</option>
                {discoverableBots.map((bot) => (
                  <option key={bot.botId} value={bot.botId}>
                    {bot.label ? `${bot.label} (${bot.botId})` : bot.botId}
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
              description.provider === provider &&
              !view.configuration.accounts.some((account) => account.accountId === description.accountId) && (
                <div>
                  <p>
                    {description.name} · {description.connected ? '已连接' : '未连接'} ·{' '}
                    {description.supported ? '支持 PX 官方 IM 路由' : '需要官方 IM 连接器支持'}
                  </p>
                  <button
                    disabled={busy || !description.supported || !view.roles.length || !!edit}
                    onClick={beginNewAccount}
                  >
                    配置此账号
                  </button>
                </div>
              )}
          </section>
          {edit && edit.account.provider === provider && (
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
          {!configuredAccounts.length && !edit && (
            <div className="px-empty">
              {isOfficialQq
                ? '尚未配置 PX 托管的官方 QQ 机器人。未托管的机器人将继续由官方 IM 默认处理。'
                : '尚未启用 PX 飞书渠道接收。未托管的官方 IM 机器人将继续按官方默认方式运行。'}
            </div>
          )}
          {configuredAccounts.map((account) => {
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
  )
}
