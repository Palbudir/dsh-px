import { useEffect, useState } from 'react'
import { controlStyle } from '../../../shared/ui'
import { RequestError, requestJson } from '../../../shared/client-http'
import { DEFAULT_QQ_SETTINGS, type QqSettings } from './policy'
import { AttentionPanel } from './attention-panel'
import { RoleRoutingPanel } from './role-routing-panel'
import {
  QQ_ENDPOINT,
  postQq,
  type QqFeedbackLocation,
  type QqModelCatalog,
  type QqSnapshot
} from './qq-panel-types'
import { QqInteractionsCard, QqUsageGuide } from './qq-interactions-card'
import { QqSettingsForm } from './qq-settings-form'

export function QqSettingsPanel(): unknown {
  const [view, setView] = useState<QqSnapshot | null>(null)
  const [draft, setDraft] = useState<QqSettings>({ ...DEFAULT_QQ_SETTINGS })
  const [revision, setRevision] = useState('')
  const [owners, setOwners] = useState('')
  const [secret, setSecret] = useState('')
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [roleName, setRoleName] = useState('')
  const [catalog, setCatalog] = useState<QqModelCatalog | null>(null)
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [loadStatus, setLoadStatus] = useState(0)
  const [feedbackAt, setFeedbackAt] = useState<QqFeedbackLocation>('settings')
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [feedbackInteraction, setFeedbackInteraction] = useState('')

  function adopt(value: QqSnapshot): void {
    setView(value)
    setDraft(value.settings)
    setRevision(value.revision)
    setOwners(value.settings.authorizedUsers.join(', '))
    setSecret('')
    setDirty(false)
  }

  useEffect(() => {
    let active = true
    let first = true
    let timer: ReturnType<typeof setTimeout> | undefined

    async function poll(): Promise<void> {
      try {
        const result = await requestJson<QqSnapshot>(QQ_ENDPOINT)
        if (!active) {
          return
        }
        setLoadError('')
        setLoadStatus(0)
        if (first) {
          adopt(result)
          first = false
        } else {
          setView(result)
        }
      } catch (err) {
        if (active) {
          setLoadError(err instanceof Error ? err.message : '无法读取 QQ 设置')
          setLoadStatus(err instanceof RequestError ? err.status : 0)
        }
      } finally {
        if (active) {
          timer = setTimeout(() => {
            void poll()
          }, 3000)
        }
      }
    }

    void poll()
    return () => {
      active = false
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }, [])

  function change<K extends keyof QqSettings>(key: K, value: QqSettings[K]): void {
    setDraft((current) => ({ ...current, [key]: value }))
    setDirty(true)
  }

  async function loadModels(): Promise<void> {
    setCatalogBusy(true)
    setCatalogError('')
    try {
      setCatalog(await postQq<QqModelCatalog>({ action: 'model-catalog' }))
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : '模型目录暂不可用')
    } finally {
      setCatalogBusy(false)
    }
  }

  async function runAction(kind: string, fields: Record<string, unknown> = {}): Promise<void> {
    setFeedbackInteraction(kind === 'answer-interaction' ? String(fields.id ?? '') : '')
    setFeedbackAt(kind === 'answer-interaction' ? 'interaction' : 'connection')
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await postQq<{ message?: string }>({ action: kind, ...fields })
      setMessage(result.message ?? '操作完成')
      setView(await requestJson<QqSnapshot>(QQ_ENDPOINT))
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作未完成')
    } finally {
      setBusy(false)
    }
  }

  async function save(): Promise<void> {
    setFeedbackAt('settings')
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await postQq<QqSnapshot>({
        action: 'save',
        revision,
        settings: {
          ...draft,
          authorizedUsers: owners
            .split(/[,，;\s]+/)
            .map((item) => item.trim())
            .filter(Boolean)
        },
        ...(secret ? { secret } : {})
      })
      adopt(result)
      setMessage(
        result.settings.enabled
          ? result.connection.state === 'error'
            ? '设置已保存，接入尚未就绪；请按状态提示修复。'
            : '设置已保存，正在连接 QQ。请以连接状态和实际收发结果为准。'
          : '设置已保存，QQ 接入保持关闭。'
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存未完成；填写内容已保留')
    } finally {
      setBusy(false)
    }
  }

  async function reload(): Promise<void> {
    setFeedbackAt('settings')
    setBusy(true)
    setError('')
    try {
      adopt(await requestJson<QqSnapshot>(QQ_ENDPOINT))
      setMessage('已重新加载保存的设置')
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取未完成')
    } finally {
      setBusy(false)
    }
  }

  async function createRole(): Promise<void> {
    setFeedbackAt('role')
    setBusy(true)
    setError('')
    try {
      const role = await postQq<{ id: string; name: string }>({
        action: 'create-role',
        name: roleName
      })
      setView(await requestJson<QqSnapshot>(QQ_ENDPOINT))
      change('roleId', role.id)
      setRoleName('')
      setMessage('角色已创建并选中，请保存 QQ 设置。角色私有记忆在“记忆与知识”中管理。')
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建未完成')
    } finally {
      setBusy(false)
    }
  }

  const componentDisabled = !view && (loadStatus === 404 || /\bHTTP 404\b/.test(loadError))
  const online = !loadError && view?.connection.state === 'online'

  function renderFeedback(location: QqFeedbackLocation, interactionId?: string): unknown {
    if (feedbackAt !== location) {
      return null
    }
    if (interactionId && interactionId !== feedbackInteraction) {
      return null
    }
    return (
      <>
        {location === 'interaction' && !interactionId && feedbackInteraction && (error || message) && (
          <p className="px-muted">请求 {feedbackInteraction} 的操作结果</p>
        )}
        {error && <p role="alert">{error}</p>}
        {message && (
          <p role="status" className="px-feedback">
            {message}
          </p>
        )}
      </>
    )
  }

  function statusHeading(): string {
    if (componentDisabled) {
      return '组件未启用'
    }
    if (loadError) {
      return '状态暂不可用'
    }
    if (!view) {
      return '正在读取'
    }
    if (view.componentEnabled === false) {
      return '组件未就绪'
    }
    if (view.connection.state === 'error') {
      return '接入异常'
    }
    if (online) {
      return '已连接'
    }
    return view.settings.enabled ? '等待连接' : '未开启'
  }

  return (
    <div style={{ minWidth: 0, overflowWrap: 'anywhere', paddingBottom: 24 }}>
      <h3 style={{ marginTop: 0 }}>个人 QQ 号（NapCat / OneBot 11）</h3>
      <p style={{ lineHeight: 1.7, opacity: 0.75 }}>
        通过 dsh-onebot-qq@0.12.1-px.1 连接个人 QQ 号，支持旁听模式、表情与文件收发及 OneBot
        控制。消息模式决定关注哪些聊天；只有授权成员能安排本机任务或访问私有资料。
      </p>
      <section className="px-card" aria-label="QQ 连接状态">
        <strong>{statusHeading()}</strong>
        {view?.connection.nickname && <span> · {view.connection.nickname}</span>}
        <p role={view?.connection.state === 'error' ? 'alert' : 'status'}>
          {componentDisabled
            ? 'QQ 接入组件（dsh-px-qq）当前未在插件配置中启用；启用并重启服务后即可配置与连接。'
            : loadError
              ? '暂时无法读取接入状态，已保留填写内容。'
              : (view?.connection.message ?? '正在读取设置…')}
        </p>
        {!!view?.active && (
          <p>当前有 {view.active} 个活动或排队会话。保存配置会重新连接，请先等待任务完成。</p>
        )}
        <div className="px-actions">
          {view?.connection.persistenceBlocked && (
            <button style={controlStyle} disabled={busy} onClick={() => void runAction('retry-persistence')}>
              重试保存接续记录
            </button>
          )}
          <button
            style={controlStyle}
            disabled={busy || !view?.credentialConfigured || view?.componentEnabled === false || dirty}
            onClick={() => void runAction('test-connection')}
          >
            检查已保存的连接
          </button>
          <button
            style={controlStyle}
            disabled={busy || !online || dirty}
            onClick={() => void runAction('send-test')}
          >
            发测试消息给负责人
          </button>
          {!!view?.active && (
            <button style={controlStyle} disabled={busy} onClick={() => void runAction('stop')}>
              停止当前任务
            </button>
          )}
        </div>
        {dirty && <p className="px-muted">有未保存的设置。连接检查使用保存后的配置。</p>}
        {loadError && !componentDisabled && <p role="alert">{loadError}</p>}
        {renderFeedback('connection')}
        {!view?.pendingInteractions?.length && renderFeedback('interaction')}
      </section>
      {view?.attention && !loadError && (
        <AttentionPanel key={view.settings.accountId} value={view.attention} refresh={setView} />
      )}
      {view?.attention && view.routing && (
        <RoleRoutingPanel
          key={view.settings.accountId}
          accountId={view.settings.accountId}
          available={view.routing.available}
          revision={view.routing.state?.revision ?? 0}
          chats={view.attention.inbox.items}
          nextOffset={view.attention.inbox.nextOffset}
          roles={view.roles}
          refresh={setView}
        />
      )}
      {!!view?.pendingInteractions?.length && (
        <QqInteractionsCard
          items={view.pendingInteractions}
          busy={busy}
          answers={answers}
          onAnswerChange={(key, value) => setAnswers((old) => ({ ...old, [key]: value }))}
          onAction={runAction}
          feedbackError={error}
          feedbackInteraction={feedbackInteraction}
          renderFeedback={renderFeedback}
        />
      )}
      <QqSettingsForm
        view={view}
        draft={draft}
        owners={owners}
        secret={secret}
        dirty={dirty}
        busy={busy}
        roleName={roleName}
        catalog={catalog}
        catalogBusy={catalogBusy}
        catalogError={catalogError}
        onChange={change}
        onOwnersChange={(value) => {
          setOwners(value)
          setDirty(true)
        }}
        onSecretChange={(value) => {
          setSecret(value)
          setDirty(true)
        }}
        onRoleNameChange={setRoleName}
        onCreateRole={createRole}
        onLoadModels={loadModels}
        onSave={save}
        onReload={reload}
        renderFeedback={renderFeedback}
      />
      {renderFeedback('settings')}
      <QqUsageGuide sessionModelSelection={view?.sessionModelSelection} />
    </div>
  )
}
