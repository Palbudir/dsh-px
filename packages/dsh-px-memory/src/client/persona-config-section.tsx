import { useEffect, useRef, useState } from 'react'
import { cardStyle, controlStyle } from '../../../shared/ui'
import { requestJson } from '../../../shared/client-http'
import { createDraftRegistry } from '../../../shared/draft-store'
import {
  parsePersonaExpression,
  renderPersonaExpression,
  type PersonaExpression
} from '../../../shared/persona-expression'
import type { Persona, SessionBinding } from '../persona/store'
import { PersonaExpressionEditor } from './persona-expression-editor'

type ValueChangeEvent = { target: { value: string } }
type CheckedChangeEvent = { target: { checked: boolean } }

export interface MemoryView {
  revision: number
  personas: Array<{ id: string; name: string; archived?: boolean }>
  persona: Persona
  template: Persona
  binding: SessionBinding
  project: string | null
}

export interface PersonaDraft {
  revision: number
  personaId: string
  configDirty: boolean
  name: string
  instructions: string
  expression: PersonaExpression | null
  enabled: boolean
  newName: string
  note: string
  editing: string
  scope: string
}

const personaDrafts = createDraftRegistry(64)

export function acquirePersonaDraft(sessionId: string) {
  let storage
  try {
    storage = sessionStorage
  } catch {
    /* Storage may be unavailable in restricted contexts. */
  }
  return personaDrafts.acquire<PersonaDraft>(
    'px-persona-form-v2:' + sessionId,
    {
      revision: -1,
      personaId: '',
      configDirty: false,
      name: '',
      instructions: '',
      expression: null,
      enabled: true,
      newName: '',
      note: '',
      editing: '',
      scope: 'project'
    },
    storage,
    (v) => {
      try {
        parsePersonaExpression(v.expression)
      } catch {
        return false
      }
      return (
        v.note.length <= 2000 &&
        v.instructions.length <= 2000 &&
        v.name.length <= 60 &&
        v.newName.length <= 60 &&
        Number.isSafeInteger(v.revision) &&
        v.revision >= -1 &&
        ['project', 'persona'].includes(v.scope)
      )
    }
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const value = (error as { status?: unknown }).status
    return typeof value === 'number' ? value : undefined
  }
  return undefined
}

export function PersonaConfigSection({
  sessionId,
  url,
  visible,
  view,
  busy,
  dirty,
  name,
  instructions,
  expression,
  enabled,
  newName,
  note,
  onNameChange,
  onInstructionsChange,
  onExpressionChange,
  onEnabledChange,
  onNewNameChange,
  onBusyChange,
  onError,
  onAct,
  onCancelDirty,
  openSession,
  prepareCreatedSession
}: {
  sessionId: string
  url: string
  visible: boolean
  view: MemoryView
  busy: boolean
  dirty: boolean
  name: string
  instructions: string
  expression: PersonaExpression | null
  enabled: boolean
  newName: string
  note: string
  onNameChange: (value: string) => void
  onInstructionsChange: (value: string) => void
  onExpressionChange: (value: PersonaExpression | null) => void
  onEnabledChange: (checked: boolean) => void
  onNewNameChange: (value: string) => void
  onBusyChange: (value: boolean) => void
  onError: (message: string) => void
  onAct: (action?: object) => Promise<boolean>
  onCancelDirty: () => void
  openSession: (id: string) => void
  prepareCreatedSession: (id: string) => Promise<void>
}): unknown {
  const [targetPersona, setTargetPersona] = useState('')
  const newRequest = useRef<{ key: string; id: string } | null>(null)
  const alive = useRef(true)
  const isVisible = useRef(visible)
  useEffect(() => {
    isVisible.current = visible
  }, [visible])
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const createSession = async (handoff: boolean) => {
    if (!targetPersona) {
      return
    }
    onBusyChange(true)
    onError('')
    const key = `${sessionId}:${targetPersona}:${handoff}`
    if (newRequest.current?.key !== key) {
      newRequest.current = { key, id: crypto.randomUUID() }
    }
    const requestId = newRequest.current.id
    try {
      const data = await requestJson<{ createdSessionId: string }>(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'new-session',
          personaId: targetPersona,
          handoff,
          requestId
        })
      }).catch((err: unknown) => {
        if (errorStatus(err) === 409 && newRequest.current?.id === requestId) {
          newRequest.current = null
        }
        throw err
      })
      await prepareCreatedSession(data.createdSessionId)
      if (alive.current && isVisible.current) {
        openSession(data.createdSessionId)
      }
      newRequest.current = null
    } catch (e: unknown) {
      onError(errorMessage(e))
    } finally {
      onBusyChange(false)
    }
  }
  return (
    <details className="px-card">
      <summary>人格与协作偏好</summary>
      <label>
        当前会话的人格
        <select
          aria-label="当前人格"
          style={{ ...controlStyle, width: '100%', margin: '8px 0 16px' }}
          disabled={busy || view.binding.locked}
          value={view.persona.id}
          onChange={(e: ValueChangeEvent) => {
            if (dirty) {
              onError('请先保存或清空当前编辑，再切换人格。')
              return
            }
            void onAct({ type: 'select', personaId: e.target.value })
          }}
        >
          {view.personas.map((p) => (
            <option key={p.id} value={p.id} disabled={p.archived}>
              {p.name}
              {p.archived ? '（已归档）' : ''}
            </option>
          ))}
        </select>
      </label>
      <p className="px-muted">
        本会话使用配置版本 {view.binding.personaRevision}。
        {view.binding.locked ? '人格已固定。' : '尚未开始，可以选择人格。'}
      </p>
      {view.persona.archived && <p role="status">此人格已归档。历史仍可查看，请新建其他人格的会话继续。</p>}
      {view.template.revision !== view.binding.personaRevision && (
        <button
          disabled={busy || view.persona.archived}
          onClick={() => void onAct({ type: 'adopt-version' })}
        >
          本会话采用最新人格配置（版本 {view.template.revision}）
        </button>
      )}
      {view.binding.handoff && (
        <p className="px-muted">
          已接续来源会话截至事件 {view.binding.handoff.throughSeq} 的对话与执行记录；原会话任务不会自动恢复。
        </p>
      )}
      <details className="px-card">
        <summary>用另一个人格继续</summary>
        <p>
          接续会话可按需读取原会话截至创建时的可见对话与执行记录，不复制旧人格的私有记忆注入。原会话已说出的内容也在交接范围内。
        </p>
        <select
          aria-label="新会话人格"
          value={targetPersona}
          disabled={busy}
          onChange={(e: ValueChangeEvent) => setTargetPersona(e.target.value)}
        >
          <option value="">选择人格</option>
          {view.personas
            .filter((p) => !p.archived)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </select>
        <div className="px-actions">
          <button disabled={busy || dirty || !targetPersona} onClick={() => void createSession(true)}>
            新建接续会话
          </button>
          <button disabled={busy || dirty || !targetPersona} onClick={() => void createSession(false)}>
            新建空白会话
          </button>
        </div>
      </details>
      <section>
        <details style={{ ...cardStyle, marginBottom: 16 }}>
          <summary>本会话的人格配置 · 版本 {view.binding.personaRevision}</summary>
          <p style={{ whiteSpace: 'pre-wrap' }}>
            {renderPersonaExpression(view.persona.expression) ||
              '未设置独立的公开表达，沿用原有协作和渠道配置。'}
          </p>
          {!!view.persona.expression?.scenes?.length && (
            <p className="px-muted">
              本版本另有 {view.persona.expression.scenes.length} 条按对象与场合使用的表达规则。
            </p>
          )}
        </details>
        <details style={{ ...cardStyle, marginBottom: 16 }}>
          <summary>编辑人格模板（保存为新版本）</summary>
          <label>
            名称
            <input
              disabled={busy || view.persona.archived}
              aria-label="人格名称"
              style={{ ...controlStyle, width: '100%' }}
              maxLength={60}
              value={name}
              onChange={(e: ValueChangeEvent) => onNameChange(e.target.value)}
            />
          </label>
          <label>
            私人协作要求
            <textarea
              disabled={busy || view.persona.archived}
              aria-label="私人协作要求"
              rows={4}
              maxLength={2000}
              style={{ ...controlStyle, width: '100%', resize: 'vertical' }}
              placeholder="只用于私人和本机工作会话，不自动公开到群聊。例如：研究时标明来源。"
              value={instructions}
              onChange={(e: ValueChangeEvent) => onInstructionsChange(e.target.value)}
            />
          </label>
          <PersonaExpressionEditor
            value={expression}
            disabled={busy || !!view.persona.archived}
            onChange={onExpressionChange}
          />
          <label>
            <input
              disabled={busy || view.persona.archived}
              type="checkbox"
              checked={enabled}
              onChange={(e: CheckedChangeEvent) => onEnabledChange(e.target.checked)}
            />{' '}
            使用并允许保存此人格的记忆
          </label>
          <p>
            <button
              style={controlStyle}
              disabled={busy || !name.trim() || view.persona.archived}
              onClick={() =>
                void onAct({
                  type: 'configure',
                  name,
                  instructions,
                  expression,
                  memoryEnabled: enabled
                })
              }
            >
              保存人格
            </button>
          </p>
        </details>
        {dirty && (
          <button style={controlStyle} disabled={busy} onClick={onCancelDirty}>
            取消未保存的编辑
          </button>
        )}
        {view.persona.id !== 'default' && !view.persona.archived && (
          <button
            style={{ ...controlStyle, marginBottom: 16 }}
            disabled={busy || !!note}
            onClick={() => {
              if (
                window.confirm(
                  '归档此人格？历史与记忆仍可查看，它将不能用于新的模型轮次；已有会话不会变成其他人格。'
                )
              ) {
                void onAct({ type: 'archive-persona' })
              }
            }}
          >
            归档此人格
          </button>
        )}
        <details style={{ ...cardStyle, marginBottom: 16 }}>
          <summary>新增人格</summary>
          <p>新建后使用独立的空记忆，不复制其他人格的记忆。</p>
          <input
            disabled={busy}
            aria-label="新人格名称"
            style={controlStyle}
            placeholder="例如：研究助手"
            value={newName}
            maxLength={60}
            onChange={(e: ValueChangeEvent) => onNewNameChange(e.target.value)}
          />{' '}
          <button
            style={controlStyle}
            disabled={
              busy ||
              !newName.trim() ||
              !!note ||
              name !== view.template.name ||
              instructions !== view.template.instructions ||
              JSON.stringify(expression) !== JSON.stringify(view.template.expression ?? null) ||
              enabled !== view.template.memoryEnabled
            }
            onClick={() =>
              void onAct({ type: 'create', name: newName }).then((ok) => {
                if (ok) {
                  onNewNameChange('')
                }
              })
            }
          >
            {view.binding.locked ? '创建人格' : '创建并选择'}
          </button>
        </details>
      </section>
    </details>
  )
}
