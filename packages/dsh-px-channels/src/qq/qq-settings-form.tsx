import { controlStyle } from '../../../shared/ui'
import { renderPersonaExpression } from '../../../shared/persona-expression'
import type { QqSettings } from './policy'
import type { QqFeedbackLocation, QqModelCatalog, QqSnapshot } from './qq-panel-types'

type ValueChangeEvent = { target: { value: string } }
type CheckedChangeEvent = { target: { checked: boolean } }
type SubmitEventLike = { preventDefault: () => void }

export interface QqSettingsFormProps {
  view: QqSnapshot | null
  draft: QqSettings
  owners: string
  secret: string
  dirty: boolean
  busy: boolean
  personaName: string
  catalog: QqModelCatalog | null
  catalogBusy: boolean
  catalogError: string
  onChange: <K extends keyof QqSettings>(key: K, value: QqSettings[K]) => void
  onOwnersChange: (value: string) => void
  onSecretChange: (value: string) => void
  onPersonaNameChange: (value: string) => void
  onCreatePersona: () => Promise<void>
  onLoadModels: () => Promise<void>
  onSave: () => Promise<void>
  onReload: () => Promise<void>
  renderFeedback: (location: QqFeedbackLocation, interactionId?: string) => unknown
}

export function QqSettingsForm({
  view,
  draft,
  owners,
  secret,
  dirty,
  busy,
  personaName,
  catalog,
  catalogBusy,
  catalogError,
  onChange,
  onOwnersChange,
  onSecretChange,
  onPersonaNameChange,
  onCreatePersona,
  onLoadModels,
  onSave,
  onReload,
  renderFeedback
}: QqSettingsFormProps): unknown {
  const selectedModel = catalog?.groups
    .find((group) => group.id === draft.model?.provider)
    ?.models.find((model) => model.id === draft.model?.model)
  const modelValue = draft.model ? JSON.stringify([draft.model.provider, draft.model.model]) : ''
  const selectedPersona = view?.personas.find((persona) => persona.id === draft.personaId)

  function handleModelChange(event: ValueChangeEvent): void {
    if (!event.target.value) {
      onChange('model', undefined)
      return
    }
    const parsed = JSON.parse(event.target.value) as [string, string]
    onChange('model', { provider: parsed[0], model: parsed[1] })
  }

  function handleReasoningChange(event: ValueChangeEvent): void {
    if (!draft.model) {
      return
    }
    const next = { ...draft.model }
    if (event.target.value) {
      next.reasoningEffort = event.target.value
    } else {
      delete next.reasoningEffort
    }
    onChange('model', next)
  }

  return (
    <form
      onSubmit={(e: SubmitEventLike) => {
        e.preventDefault()
        void onSave()
      }}
    >
      <fieldset
        disabled={busy || !view?.installed || view?.componentEnabled === false}
        style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
      >
        <section
          className="px-card"
          style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}
        >
          <label>
            交给 DSH-PX 的 QQ 号
            <input
              aria-label="QQ 账号"
              inputMode="numeric"
              style={{ display: 'block', width: '100%', marginTop: 5 }}
              value={draft.accountId}
              onChange={(e: ValueChangeEvent) => onChange('accountId', e.target.value.trim())}
              placeholder="例如：机器人专用 QQ 号"
            />
          </label>
          <label>
            授权成员
            <input
              aria-label="授权成员"
              inputMode="numeric"
              style={{ display: 'block', width: '100%', marginTop: 5 }}
              value={owners}
              onChange={(e: ValueChangeEvent) => onOwnersChange(e.target.value)}
              placeholder="填写你的 QQ 号；多个号码用逗号分隔"
            />
            <span className="px-muted">
              其他人仍可交流，但不能执行本机任务或读取私有资料。群任务留在原群；私有资料需明确分享到该群，才可用于任务。
            </span>
          </label>
          <label>
            独立工作区
            <input
              aria-label="QQ 工作区"
              style={{ display: 'block', width: '100%', marginTop: 5 }}
              value={draft.workspace}
              onChange={(e: ValueChangeEvent) => onChange('workspace', e.target.value)}
              placeholder="选择或填写独立的本机工作目录"
            />
          </label>
          <div className="px-actions">
            {view?.suggestedWorkspace && (
              <button
                type="button"
                style={controlStyle}
                onClick={() => onChange('workspace', view.suggestedWorkspace ?? '')}
              >
                使用建议目录
              </button>
            )}
            {!!view?.workspaces.length && (
              <select
                aria-label="使用已有工作区"
                style={{ minWidth: 0, maxWidth: '100%', flex: '1 1 180px' }}
                value=""
                onChange={(e: ValueChangeEvent) => onChange('workspace', e.target.value)}
              >
                <option value="">使用已有工作区…</option>
                {view.workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.path}>
                    {workspace.path}
                  </option>
                ))}
              </select>
            )}
          </div>
          <label>
            固定人格
            <select
              aria-label="QQ 人格"
              style={{ display: 'block', width: '100%', marginTop: 5 }}
              value={draft.personaId}
              onChange={(e: ValueChangeEvent) => onChange('personaId', e.target.value)}
            >
              <option value="">请选择人格</option>
              {draft.personaId && view && !view.personas.some((p) => p.id === draft.personaId) && (
                <option value={draft.personaId}>原人格已归档或不可用，请重新选择</option>
              )}
              {view?.personas.map((persona) => (
                <option key={persona.id} value={persona.id}>
                  {persona.name}
                </option>
              ))}
            </select>
          </label>
          <details>
            <summary>公开人格预览</summary>
            <p className="px-muted">
              新会话采用所选人格的最新版本；在“记忆与知识 → 人格记忆”编辑性格、原则和说话示例。
            </p>
            <p style={{ whiteSpace: 'pre-wrap' }}>
              {renderPersonaExpression(selectedPersona?.expression) ||
                '尚未设置统一的公开表达，当前沿用原有渠道配置。'}
            </p>
          </details>
          <details>
            <summary>创建新人格</summary>
            <div className="px-actions">
              <input
                aria-label="新人格名称"
                value={personaName}
                maxLength={60}
                onChange={(e: ValueChangeEvent) => onPersonaNameChange(e.target.value)}
                placeholder="例如：项目助手"
              />
              <button
                type="button"
                style={controlStyle}
                disabled={!personaName.trim()}
                onClick={() => void onCreatePersona()}
              >
                创建并选中
              </button>
            </div>
            {renderFeedback('persona')}
          </details>
          <label>
            QQ 补充说明
            <textarea
              aria-label="QQ 补充说明"
              maxLength={2000}
              rows={3}
              style={{ display: 'block', width: '100%', marginTop: 5, resize: 'vertical' }}
              value={draft.publicIntroduction}
              onChange={(e: ValueChangeEvent) => onChange('publicIntroduction', e.target.value)}
              placeholder="仅补充这个 QQ 渠道的交流背景；统一性格请在人格页编辑。请勿填写私有资料。"
            />
          </label>
          <p className="px-muted">
            已开始的会话固定人格版本和渠道说明。修改默认值后，新会话使用新设置；现有会话保持原有身份。
          </p>
          <label>
            QQ 新会话默认模型
            <select
              aria-label="QQ 默认模型"
              style={{ display: 'block', width: '100%', marginTop: 5 }}
              value={modelValue}
              onFocus={() => {
                if (!catalog && !catalogBusy) {
                  void onLoadModels()
                }
              }}
              onChange={handleModelChange}
            >
              <option value="">
                跟随 DSH 默认
                {catalog?.default ? ' · ' + catalog.default.provider + '/' + catalog.default.model : ''}
              </option>
              {draft.model && !selectedModel && (
                <option value={modelValue}>
                  已保存：{draft.model.provider}/{draft.model.model}
                </option>
              )}
              {catalog?.groups.map((group) => (
                <optgroup key={group.id} label={group.name}>
                  {group.models.map((model) => (
                    <option key={model.id} value={JSON.stringify([group.id, model.id])}>
                      {model.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          {!!selectedModel?.reasoning?.efforts.length && (
            <label>
              推理强度
              <select
                aria-label="QQ 推理强度"
                style={{ marginLeft: 8 }}
                value={draft.model?.reasoningEffort ?? ''}
                onChange={handleReasoningChange}
              >
                <option value="">模型默认</option>
                {draft.model?.reasoningEffort &&
                  !selectedModel.reasoning.efforts.some(
                    (effort) => effort.id === draft.model?.reasoningEffort
                  ) && (
                    <option value={draft.model.reasoningEffort}>已保存：{draft.model.reasoningEffort}</option>
                  )}
                {selectedModel.reasoning.efforts.map((effort) => (
                  <option key={effort.id} value={effort.id}>
                    {effort.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="px-actions">
            <button
              type="button"
              style={controlStyle}
              disabled={catalogBusy}
              onClick={() => void onLoadModels()}
            >
              {catalogBusy ? '正在读取模型…' : '刷新模型目录'}
            </button>
          </div>
          {catalogError && <p role="alert">{catalogError}</p>}
          {!!catalog?.failures?.length && (
            <p role="alert">
              部分模型目录未能读取：{catalog.failures.map((failure) => failure.name).join('、')}
              。请到“模型”设置检查后重试。
            </p>
          )}
          <p className="px-muted">
            这里只设置 QQ 后续新会话的模型，不改变 DSH 全局默认，也不替换已有会话的模型。
          </p>
        </section>
        <details className="px-card" open={!view?.credentialConfigured}>
          <summary>本机 QQ 桥与连接设置</summary>
          <p>
            先启动并登录 NapCat，启用本机 WebSocket 服务。该 QQ 号的普通电脑客户端需退出同账号，手机 QQ
            可以保留登录。
          </p>
          <p>
            <a href="https://napneko.github.io/guide/boot/Shell" target="_blank" rel="noreferrer">
              查看 NapCat 官方安装说明
            </a>
          </p>
          <label style={{ display: 'block', margin: '12px 0' }}>
            OneBot 地址
            <input
              aria-label="OneBot 地址"
              style={{ display: 'block', width: '100%', marginTop: 5 }}
              value={draft.endpoint}
              onChange={(e: ValueChangeEvent) => onChange('endpoint', e.target.value)}
            />
          </label>
          <label style={{ display: 'block', margin: '12px 0' }}>
            连接令牌
            <input
              aria-label="OneBot 连接令牌"
              type="password"
              autoComplete="new-password"
              style={{ display: 'block', width: '100%', marginTop: 5 }}
              value={secret}
              onChange={(e: ValueChangeEvent) => onSecretChange(e.target.value)}
              placeholder={
                view?.credentialConfigured ? '已配置；留空保留，填写新值替换' : '填写 OneBot 连接令牌'
              }
            />
          </label>
          <p className="px-muted">
            使用 OneBot 令牌，不是 NapCat WebUI 密码。仅连接本机服务，令牌由 DSH 原生凭据服务保存。
          </p>
        </details>
        <label style={{ display: 'block', margin: '16px 0' }}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e: CheckedChangeEvent) => onChange('enabled', e.target.checked)}
          />{' '}
          开启 QQ 接入
        </label>
        <div className="px-actions">
          <button type="submit" style={controlStyle} className="px-primary" disabled={!dirty}>
            保存设置
          </button>
          <button type="button" style={controlStyle} onClick={() => void onReload()}>
            {dirty ? '放弃修改并重新加载' : '重新加载设置'}
          </button>
        </div>
      </fieldset>
    </form>
  )
}
