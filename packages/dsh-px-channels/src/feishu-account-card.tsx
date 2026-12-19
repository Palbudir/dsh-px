import type { ChannelAccount } from './channel-settings'
import type { FeishuChannel } from './feishu-channel'
import type { FeishuTasks } from './feishu-tasks'
import { ChannelRoutesPanel } from './channel-routes-panel'
import { ChannelInteractionPanel } from './core/channel-interactions-panel'
import { providerDisplayName } from './core/channel-provider'
import { FEISHU_MODES } from './feishu-account-editor'

export type FeishuRuntime = ReturnType<FeishuChannel['status']>
export type FeishuActivity = ReturnType<FeishuTasks['status']> & { accountId: string }

export interface FeishuReplyConfirm {
  accountId: string
  id: string
  revision: string
  decision: 'sent' | 'release'
  task?: boolean
}

interface FeishuTaskRecord {
  taskId: string
  requesterId: string
  conversationId: string
  roleId: string
  state: string
  paused: boolean
  stopping: boolean
  authorized: boolean
}

interface PendingReplyItem {
  id: string
  revision: string
  conversationId: string
  phase: string
  draft?: string | null
  sessionId?: string
}

const OBSERVER_PHASES: Record<string, string> = {
  idle: '空闲',
  queued: '等待检查',
  running: '检查中',
  completed: '已检查',
  failed: '检查失败',
  stopped: '已停止'
}

const TASK_STATES: Record<string, string> = {
  running: '运行中',
  idle: '当前未运行',
  stored: '已保存，未加载'
}

export interface FeishuAccountCardProps {
  account: ChannelAccount
  revision: string
  available: boolean
  componentEnabled: boolean
  roles: Array<{ id: string; name: string }>
  knownChats: Array<{ conversationId: string; kind: string }>
  runtime?: FeishuRuntime
  activity?: FeishuActivity
  busy: boolean
  editing: boolean
  canOpenSession: boolean
  confirm: FeishuReplyConfirm | null
  onConfirmChange: (next: FeishuReplyConfirm | null) => void
  onEdit: () => void
  onRefresh: () => Promise<void>
  onRun: (work: () => Promise<void>) => Promise<void>
  onCommand: (body: unknown) => Promise<void>
  onOpenSession: (id?: string) => void
  onNotice: (text: string) => void
}

function PendingReplyCard(props: {
  card: FeishuAccountCardProps
  reply: PendingReplyItem
  task: boolean
}): unknown {
  const { card, reply, task } = props
  const { account, busy, canOpenSession, confirm } = card
  const showConfirm = Boolean(confirm && Boolean(confirm.task) === task && confirm.id === reply.id)
  const phaseLabel = reply.phase === 'sending' ? '发送尚未结算' : '发送结果不明'
  const fallbackDraft = task ? '请查看原生会话中的结果。' : '旧记录没有保留待发正文，请查看原生会话。'
  const confirmText = task
    ? confirm?.decision === 'sent'
      ? '记录为人工确认已发送，不会补发。'
      : '原回复仍未确认；仅解除后续输出的阻塞，不会补发旧内容。旧回复仍可能稍后送达。'
    : confirm?.decision === 'sent'
      ? '将记录为人工确认已发送，不会补发。'
      : '原回复仍未确认；只解除后续回复的阻塞，不会补发旧内容。请留意旧回复仍可能稍后送达。'

  function selectDecision(decision: 'sent' | 'release'): void {
    const next: FeishuReplyConfirm = task
      ? { accountId: account.accountId, id: reply.id, revision: reply.revision, decision, task: true }
      : { accountId: account.accountId, id: reply.id, revision: reply.revision, decision }
    card.onConfirmChange(next)
  }

  function submitConfirm(): void {
    if (!confirm) {
      return
    }
    void card.onRun(async () => {
      await card.onCommand({ type: task ? 'resolve-task-reply' : 'resolve-reply', ...confirm })
      card.onConfirmChange(null)
      if (!task) {
        card.onNotice('已记录你的核对决定，没有重新发送旧内容。')
      }
    })
  }

  return (
    <div className="px-card">
      <p>
        {task ? `任务回复${phaseLabel} · ${reply.conversationId}` : `${reply.conversationId} · ${phaseLabel}`}
      </p>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit' }}>
        {reply.draft ?? fallbackDraft}
      </pre>
      <div className="px-actions">
        {(task || canOpenSession) && (
          <button
            disabled={task ? busy || !canOpenSession : false}
            onClick={() => card.onOpenSession(reply.sessionId)}
          >
            {task ? '查看任务会话' : '查看原生会话'}
          </button>
        )}
        <button disabled={busy} onClick={() => selectDecision('sent')}>
          确认已发送
        </button>
        <button disabled={busy} onClick={() => selectDecision('release')}>
          允许后续新回复
        </button>
      </div>
      {showConfirm && (
        <div role="group" aria-label={task ? '确认任务回复核对' : '确认回复核对'}>
          <p>{confirmText}</p>
          <button disabled={busy} onClick={submitConfirm}>
            确认记录
          </button>{' '}
          <button disabled={busy} onClick={() => card.onConfirmChange(null)}>
            取消
          </button>
        </div>
      )}
    </div>
  )
}

export function FeishuAccountCard(props: FeishuAccountCardProps): unknown {
  const { account, revision, available, componentEnabled, roles, knownChats } = props
  const { runtime, activity, busy, editing, canOpenSession } = props

  function roleName(id: string): string {
    return roles.find((role) => role.id === id)?.name ?? id
  }

  function receptionStatus(): string {
    if (runtime?.accepting) {
      return '接收方已注册'
    }
    if (runtime?.leaseHeld) {
      return '正在结束处理'
    }
    return account.enabled ? '接收方未运行' : '已停用'
  }

  function runCmd(body: unknown): void {
    void props.onRun(() => props.onCommand(body))
  }

  const observerPhase = runtime?.attention.observer.phase ?? ''
  const channelLabel = providerDisplayName(account.provider)

  return (
    <section className="px-card" aria-label={`${channelLabel}账号 ${account.accountId}`}>
      <h3>
        {channelLabel} · {account.accountId}
      </h3>
      {runtime && (
        <details className="px-card">
          <summary>
            通知判断 ·{' '}
            {runtime.attention.enabled ? (OBSERVER_PHASES[observerPhase] ?? observerPhase) : '仅保留预览'}
          </summary>
          <p>只判断是否临时关注聊天；回复和本机任务仍在原聊天中核对。</p>
          {runtime.attention.observer.error && <p role="alert">{runtime.attention.observer.error}</p>}
          {runtime.attention.temporary.map((lease) => (
            <p key={lease.chatId}>
              {lease.chatId} · {roleName(lease.roleId)} · {lease.quiet ? '临时安静旁听' : '临时关注'}
              ，至 {new Date(lease.until).toLocaleTimeString()}
            </p>
          ))}
          <div className="px-actions">
            <button
              disabled={busy || !runtime.attention.enabled}
              onClick={() =>
                runCmd({ type: 'attention-observer', accountId: account.accountId, action: 'retry' })
              }
            >
              重新检查通知
            </button>
            <button
              disabled={busy || !['running', 'queued'].includes(observerPhase)}
              onClick={() =>
                runCmd({ type: 'attention-observer', accountId: account.accountId, action: 'stop' })
              }
            >
              停止本次检查
            </button>
          </div>
        </details>
      )}
      <ChannelRoutesPanel
        account={account}
        revision={revision}
        roles={roles}
        chats={knownChats}
        onSaved={props.onRefresh}
      />
      {activity && (
        <ChannelInteractionPanel
          items={activity.pendingInteractions ?? []}
          answer={(input) =>
            props.onCommand({ type: 'answer-interaction', accountId: account.accountId, ...input })
          }
        />
      )}
      {activity?.admissionBlocked && (
        <div role="status">
          <p>有任务在投入原生会话前失败。可重试尚未投入的任务；已受理或收件待核对的输入不会重复执行。</p>
          {!activity.records.length && activity.errors?.map((row) => <p key={row.id}>{row.error}</p>)}
          <button
            disabled={busy || activity.receptionPaused || !available}
            onClick={() => runCmd({ type: 'retry-task-admission', accountId: account.accountId })}
          >
            重试未投入任务
          </button>
        </div>
      )}
      {!!activity?.records.length && (
        <details>
          <summary>
            原生任务（{activity.total}
            {activity.partial ? '，显示最近 100 项' : ''}）
          </summary>
          {!activity.connected && <p role="status">渠道连接不可用；已授权的本机工作可继续，结果保留待发。</p>}
          {!!activity.queuedReplies?.length && (
            <p>有 {activity.queuedReplies.length} 条尚未发送的任务结果或通知，连接恢复后继续交付。</p>
          )}
          {activity.records.map((task: FeishuTaskRecord) => (
            <div key={task.taskId} className="px-card">
              <p>
                {task.conversationId} · {task.requesterId} · {TASK_STATES[task.state] ?? task.state}
                {task.stopping
                  ? ' · 正在停止'
                  : task.paused
                    ? ' · 交付已暂停'
                    : task.authorized
                      ? ''
                      : ' · 当前授权不可用'}
              </p>
              <div className="px-actions">
                <button disabled={busy || !canOpenSession} onClick={() => props.onOpenSession(task.taskId)}>
                  打开任务会话
                </button>
                <button
                  disabled={busy || task.stopping}
                  onClick={() =>
                    runCmd({ type: 'stop-task', accountId: account.accountId, taskId: task.taskId })
                  }
                >
                  停止任务
                </button>
              </div>
            </div>
          ))}
          {activity.replies?.map((reply) => (
            <PendingReplyCard key={reply.id} card={props} reply={reply} task={true} />
          ))}
          {activity.errors?.map((row) => (
            <p key={row.id} role="alert">
              {row.error}
            </p>
          ))}
        </details>
      )}
      <p>
        账号默认角色：{roleName(account.roleId)} · {FEISHU_MODES[account.attention.mode]} ·{' '}
        {receptionStatus()}
      </p>
      <div className="px-actions">
        <button disabled={busy || editing} onClick={props.onEdit}>
          编辑设置
        </button>
        {runtime && (
          <button
            disabled={busy}
            onClick={() =>
              void props.onRun(async () => {
                await props.onCommand({ type: 'stop', accountId: account.accountId })
                props.onNotice(
                  '本次接收与处理已停止。可重新开始接收；若需重启后也保持停用，请编辑设置并关闭接收。'
                )
              })
            }
          >
            {runtime.accepting ? '停止接收与处理' : '重试停止'}
          </button>
        )}
        {account.enabled && !runtime?.accepting && (
          <button
            disabled={busy || !!runtime?.leaseHeld || !available || !componentEnabled}
            onClick={() => runCmd({ type: 'retry-account', accountId: account.accountId })}
          >
            开始或重试接收
          </button>
        )}
      </div>
      {runtime && (
        <>
          <p className="px-muted">
            待处理 {runtime.counts.inputs.received} 条 · 收件待核对 {runtime.counts.inputs.uncertain} 条 ·
            回复待核对 {runtime.counts.replies} 条
          </p>
          {runtime.recovering && <p role="status">正在读取原生记录核对，不会重新投递旧消息。</p>}
          {runtime.failures.length > 0 && (
            <details>
              <summary>查看处理问题（{runtime.failures.length}）</summary>
              {runtime.failures.map((row) => (
                <p key={row.id}>
                  {row.error}
                  {runtime.blocked.includes(row.id) && (
                    <button
                      disabled={busy}
                      onClick={() => runCmd({ type: 'retry', accountId: account.accountId, id: row.id })}
                    >
                      重试准备
                    </button>
                  )}
                </p>
              ))}
            </details>
          )}
          {!!runtime.pending.length && (
            <details>
              <summary>待处理消息预览（前 {runtime.pending.length} 条）</summary>
              {runtime.pending.map((row) => (
                <div key={row.id}>
                  <strong>{row.conversationId}</strong>
                  <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.preview}</p>
                </div>
              ))}
            </details>
          )}
          {!!runtime.uncertain.length && (
            <div>
              <h4>收件待核对</h4>
              <button
                disabled={busy || runtime.recovering}
                onClick={() => runCmd({ type: 'reconcile', accountId: account.accountId })}
              >
                核对原生记录
              </button>
              {runtime.uncertain.map((row) => (
                <div key={row.id} className="px-card">
                  <p>{row.preview}</p>
                  <p className="px-muted">
                    {row.conversationId} · 原角色 {roleName(row.roleId)} · 已检查至事件 {row.cursor}
                    ；未重新投递。
                    {row.retiredRoute ? '旧路由不再接收新消息。' : ''}
                  </p>
                  {canOpenSession && (
                    <button onClick={() => props.onOpenSession(row.sessionId)}>查看原生会话</button>
                  )}
                </div>
              ))}
            </div>
          )}
          {!!runtime.replies.length && (
            <div>
              <h4>回复待核对</h4>
              <p>请先在对方聊天中核对。接收回执不明时，不会自动补发。</p>
              {runtime.replies.map((reply) => (
                <PendingReplyCard key={reply.id} card={props} reply={reply} task={false} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}
