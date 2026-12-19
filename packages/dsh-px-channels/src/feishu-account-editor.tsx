import { useEffect, useRef, useState } from 'react'
import { requestJson } from '../../shared/client-http'
import { providerDisplayName } from './core/channel-provider'
import type { ChannelAccount, ChannelConfiguration } from './channel-settings'

type ValueChangeEvent = { target: { value: string } }
type CheckedChangeEvent = { target: { checked: boolean } }

export interface FeishuEdit {
  revision: string
  configuration: ChannelConfiguration
  account: ChannelAccount
}

export interface ObservedMember {
  id: string
  conversationId: string
  at: string
  preview: string
}

export const FEISHU_MODES: Record<ChannelAccount['attention']['mode'], string> = {
  focus: '专注聊天',
  normal: '普通',
  notifications: '仅通知'
}

const NOTIFY_KEYS: ReadonlyArray<
  readonly ['notifyDirect' | 'notifyMentions' | 'notifyGroups' | 'mentionOverridesMute', string]
> = [
  ['notifyDirect', '私聊提醒'],
  ['notifyMentions', '@ 提醒'],
  ['notifyGroups', '其他群消息提醒'],
  ['mentionOverridesMute', '@ 可以打破免打扰']
]

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function isConflictError(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && 'status' in err && (err as { status?: unknown }).status === 409
  )
}

export function FeishuAccountEditor({
  edit,
  roles,
  available,
  observedMembers,
  onClose,
  onSaved
}: {
  edit: FeishuEdit
  roles: Array<{ id: string; name: string }>
  available: boolean
  observedMembers: ObservedMember[]
  onClose: () => void
  onSaved: () => Promise<void>
}): unknown {
  const [draft, setDraft] = useState(() => structuredClone(edit.account))
  const [focused, setFocused] = useState(() => edit.account.attention.focusedChats.join('\n'))
  const [muted, setMuted] = useState(() => edit.account.attention.mutedChats.join('\n'))
  const [members, setMembers] = useState(() => edit.account.authorizedUsers.join('\n'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  function update(change: Partial<ChannelAccount>): void {
    setDraft((old) => ({ ...old, ...change }))
  }

  async function save(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const configuration = structuredClone(edit.configuration)
      const index = configuration.accounts.findIndex((row) => row.accountId === draft.accountId)
      const account: ChannelAccount = {
        ...draft,
        authorizedUsers: [...new Set(splitLines(members))],
        attention: {
          ...draft.attention,
          focusedChats: splitLines(focused),
          mutedChats: splitLines(muted)
        }
      }
      if (index < 0) {
        configuration.accounts.push(account)
      } else {
        configuration.accounts[index] = account
      }
      await requestJson('/dsh-px-channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'save', revision: edit.revision, configuration })
      })
      if (alive.current) {
        await onSaved()
        onClose()
      }
    } catch (err) {
      if (alive.current) {
        const suffix = isConflictError(err) ? '。草稿仍保留；请先保留需要的内容，再放弃草稿并重新读取。' : ''
        setError(err instanceof Error ? err.message + suffix : '保存失败')
      }
    } finally {
      if (alive.current) {
        setBusy(false)
      }
    }
  }

  function addMemberId(memberId: string): void {
    setMembers((value) => [...new Set([...splitLines(value), memberId])].join('\n'))
  }

  const channelLabel = providerDisplayName(draft.provider)

  return (
    <section className="px-card" aria-label="渠道设置草稿">
      <h3>{channelLabel}账号设置</h3>
      <p className="px-muted">{draft.accountId} · 刷新状态不会覆盖这份草稿。</p>
      {error && <p role="alert">{error}</p>}
      <fieldset disabled={busy} style={{ border: 0, padding: 0, display: 'grid', gap: 12 }}>
        <label>
          任务授权成员（每行一个接收记录中的 ID，最多 32 个）
          <textarea
            aria-label={`${channelLabel}任务授权成员`}
            value={members}
            onChange={(e: ValueChangeEvent) => setMembers(e.target.value)}
            rows={3}
            style={{ width: '100%' }}
          />
        </label>
        <p className="px-muted">
          请先私聊机器人发送一条可辨认的消息，再核对下方记录并添加对应
          ID。昵称不用于授权；任务权限不会自动开放角色私有资料。
        </p>
        {!!observedMembers.length && (
          <details>
            <summary>最近接收成员</summary>
            {observedMembers.map((member) => (
              <div key={member.id}>
                <code>{member.id}</code> · {member.conversationId}
                <p>{member.preview || '旧记录未保留预览'}</p>
                <button type="button" onClick={() => addMemberId(member.id)}>
                  添加此成员 ID
                </button>
              </div>
            ))}
          </details>
        )}
        <label>
          使用角色{' '}
          <select
            aria-label="渠道角色"
            value={draft.roleId}
            onChange={(e: ValueChangeEvent) => update({ roleId: e.target.value })}
          >
            {!roles.some((p) => p.id === draft.roleId) && (
              <option value={draft.roleId}>当前角色不可用</option>
            )}
            {roles.map((role) => (
              <option key={role.id} value={role.id}>
                {role.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          聊天工作目录{' '}
          <input
            aria-label="聊天工作目录"
            style={{ width: '100%' }}
            value={draft.workspace}
            onChange={(e: ValueChangeEvent) => update({ workspace: e.target.value })}
          />
        </label>
        <label>
          消息模式{' '}
          <select
            aria-label="消息模式"
            value={draft.attention.mode}
            onChange={(e: ValueChangeEvent) =>
              update({
                attention: {
                  ...draft.attention,
                  mode: e.target.value as ChannelAccount['attention']['mode']
                }
              })
            }
          >
            {Object.entries(FEISHU_MODES).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <p className="px-muted">
          专注聊天会处理可见文字，由角色决定回复或旁听。普通模式优先处理私聊、@
          和关注聊天；仅通知保留预览，打开聊天后再处理。
        </p>
        <label style={{ display: 'block' }}>
          <input
            type="checkbox"
            checked={draft.attention.allowAgentChanges === true}
            onChange={(e: CheckedChangeEvent) =>
              update({ attention: { ...draft.attention, allowAgentChanges: e.target.checked } })
            }
          />
          允许角色判断通知并临时关注聊天
        </label>
        <p className="px-muted">
          开启后会使用少量模型请求检查通知预览；只调整关注，不授予任务权限。原有配置默认保持关闭。
        </p>
        <label>
          本账号的公共交流说明{' '}
          <textarea
            aria-label="公共交流说明"
            rows={3}
            maxLength={2000}
            style={{ width: '100%' }}
            value={draft.publicInstructions}
            onChange={(e: ValueChangeEvent) => update({ publicInstructions: e.target.value })}
          />
        </label>
        <details>
          <summary>关注与提醒</summary>
          <label style={{ display: 'block' }}>
            关注的聊天 ID，每行一个
            <textarea
              aria-label="关注聊天"
              rows={3}
              style={{ width: '100%' }}
              value={focused}
              onChange={(e: ValueChangeEvent) => setFocused(e.target.value)}
            />
          </label>
          <label style={{ display: 'block' }}>
            免打扰聊天 ID，每行一个
            <textarea
              aria-label="免打扰聊天"
              rows={3}
              style={{ width: '100%' }}
              value={muted}
              onChange={(e: ValueChangeEvent) => setMuted(e.target.value)}
            />
          </label>
          {NOTIFY_KEYS.map(([key, label]) => (
            <label key={key} style={{ display: 'block' }}>
              <input
                type="checkbox"
                checked={draft.attention[key]}
                onChange={(e: CheckedChangeEvent) =>
                  update({ attention: { ...draft.attention, [key]: e.target.checked } })
                }
              />
              {label}
            </label>
          ))}
        </details>
        <label>
          <input
            type="checkbox"
            aria-label="启用PX接收"
            checked={draft.enabled}
            disabled={!available && !draft.enabled}
            onChange={(e: CheckedChangeEvent) => update({ enabled: e.target.checked })}
          />
          启用 PX 文本接收
        </label>
        <p>
          消息模式会即时生效。更换角色或目录会停止相关处理，新消息使用新会话，旧记录保留。启用后由 PX
          接管该官方 IM 机器人的角色与注意力路由，避免官方默认调度重复回复；关闭后立即恢复官方 IM 默认处理。
        </p>
        <div className="px-actions">
          <button className="px-primary" onClick={() => void save()}>
            保存设置
          </button>
          <button onClick={onClose}>放弃草稿</button>
        </div>
      </fieldset>
    </section>
  )
}
