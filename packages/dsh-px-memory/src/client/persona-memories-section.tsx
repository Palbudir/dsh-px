import { useState } from 'react'
import { cardStyle, controlStyle } from '../../../shared/ui'
import { requestJson } from '../../../shared/client-http'
import type { MemoryEntry } from '../persona/store'
import { MemoryFeedbackPanel } from './memory-feedback-panel'
import type { MemoryView } from './persona-config-section'

type ValueChangeEvent = { target: { value: string } }

interface MemoryEvidence {
  sessionId: string
  seq: number
  text: string
  totalCharacters: number
  nextOffset: number | null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function MemoryAdvancedSection({
  hidden,
  disabled,
  openKnowledge,
  openSettings,
  openTasks,
  onError
}: {
  hidden: boolean
  disabled: boolean
  openKnowledge: () => void
  openSettings: () => void
  openTasks: () => void
  onError: (message: string) => void
}): unknown {
  return (
    <section hidden={hidden}>
      <h3>引擎配置与诊断</h3>
      <p className="px-muted">
        日常资料在前面的页面管理。这里保留 Mnemon 原生设置、项目档案及其他记忆来源。
        后台上下文整理由“经历与历史”中的开关控制；记忆建议和技能更改仍需明确采纳。
      </p>
      <div className="px-actions">
        <button
          disabled={disabled}
          onClick={() => {
            try {
              openKnowledge()
            } catch (e: unknown) {
              onError(errorMessage(e))
            }
          }}
        >
          打开原生记忆管理
        </button>
        <button
          disabled={disabled}
          onClick={() => {
            try {
              openSettings()
            } catch (e: unknown) {
              onError(errorMessage(e))
            }
          }}
        >
          打开 Mnemon 配置
        </button>
      </div>
      <h3>当前工作放在哪里？</h3>
      <p>
        任务进度和下一步保存在工作账本，Goal 与 Team
        仍以原生执行状态为准。长期约定放在人格记忆，可复用结论放在知识库。
      </p>
      <button disabled={disabled} onClick={openTasks}>
        查看当前任务与工作账本
      </button>
    </section>
  )
}

export function PersonaMemoriesSection({
  url,
  view,
  busy,
  dirty,
  note,
  editing,
  scope,
  onOpenConversationMemory,
  onEditEntry,
  onNoteChange,
  onScopeChange,
  onSaveNote,
  onCancelNote,
  onClearEditingEntry,
  onBusyChange,
  onError,
  onAct
}: {
  url: string
  view: MemoryView
  busy: boolean
  dirty: boolean
  note: string
  editing: string | undefined
  scope: string
  onOpenConversationMemory: () => void
  onEditEntry: (entry: MemoryEntry) => void
  onNoteChange: (value: string) => void
  onScopeChange: (value: string) => void
  onSaveNote: () => void
  onCancelNote: () => void
  onClearEditingEntry: () => void
  onBusyChange: (value: boolean) => void
  onError: (message: string) => void
  onAct: (action?: object) => Promise<boolean>
}): unknown {
  const [memoryEvidence, setMemoryEvidence] = useState<MemoryEvidence | null>(null)
  const readMemoryEvidence = async (ref: { sessionId: string; seq: number }, offset = 0) => {
    onBusyChange(true)
    onError('')
    try {
      const result = await requestJson<{ result: MemoryEvidence }>(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'read-history', targetSessionId: ref.sessionId, seq: ref.seq, offset })
      })
      setMemoryEvidence((previous) =>
        offset > 0 && previous?.sessionId === ref.sessionId && previous?.seq === ref.seq
          ? { ...result.result, text: previous.text + result.result.text }
          : result.result
      )
    } catch (e: unknown) {
      onError(errorMessage(e))
    } finally {
      onBusyChange(false)
    }
  }
  if (view.binding.channel?.access === 'public') {
    return (
      <p>
        此聊天按自己的资料范围使用记忆。
        <button onClick={onOpenConversationMemory}>查看本聊天记忆</button>
      </p>
    )
  }
  return (
    <>
      <h3>保存的约定</h3>
      <p style={{ opacity: 0.7 }}>
        只显示本目录及此人格通用的记忆。可直接编辑，也可在对话中明确要求 Agent 记住或忘记。
      </p>
      {!view.persona.memoryEnabled && (
        <p role="status">此人格的记忆已关闭，条目仍保留。可在“人格与协作偏好”中开启。</p>
      )}
      {!view.persona.memories.some((m) => !m.project || m.project === view.project) && (
        <p className="px-empty">还没有保存约定。可以记下你的协作偏好，也可以在对话中明确要求助手记住。</p>
      )}
      {view.persona.memories
        .filter((m) => !m.project || m.project === view.project)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((m) => (
          <section key={m.id} style={{ ...cardStyle, marginBottom: 8 }}>
            <small>{m.project ? '本目录' : '此人格通用'}</small>
            <small>
              {' '}
              · v{m.entryRevision ?? 1} ·{' '}
              {m.provenance?.actor === 'human'
                ? '用户保存'
                : m.provenance?.actor === 'model'
                  ? '模型整理'
                  : '来源未标注'}
            </small>
            {m.current === false && (
              <p role="status">此修订已标记为不正确，已停止自动注入。可编辑纠正或忘记。</p>
            )}
            <p style={{ whiteSpace: 'pre-wrap' }}>{m.text}</p>
            <button
              style={controlStyle}
              disabled={busy || view.persona.archived}
              onClick={() => onEditEntry(m)}
            >
              编辑
            </button>{' '}
            <button
              style={controlStyle}
              disabled={busy}
              onClick={() =>
                void onAct({ type: 'forget', id: m.id }).then((ok) => {
                  if (ok && editing === m.id) {
                    onClearEditingEntry()
                  }
                })
              }
            >
              忘记
            </button>
            {!!m.provenance?.events.length && (
              <details>
                <summary>原始依据</summary>
                {m.provenance.events.map((ref) => (
                  <button
                    key={ref.sessionId + ':' + ref.seq}
                    disabled={busy}
                    onClick={() => void readMemoryEvidence(ref)}
                  >
                    读取事件 {ref.seq}
                  </button>
                ))}
              </details>
            )}
            {m.previous && (
              <details>
                <summary>前一版来源（v{m.previous.entryRevision}）</summary>
                {m.previous.provenance?.events.length ? (
                  m.previous.provenance.events.map((ref) => (
                    <button
                      key={ref.sessionId + ':' + ref.seq}
                      disabled={busy}
                      onClick={() => void readMemoryEvidence(ref)}
                    >
                      读取事件 {ref.seq}
                    </button>
                  ))
                ) : (
                  <p>前一版没有关联原始事件。</p>
                )}
              </details>
            )}
            {m.origin && m.origin.entryRevision !== m.previous?.entryRevision && (
              <details>
                <summary>最早保留的来源（v{m.origin.entryRevision}）</summary>
                <p className="px-muted">用于追溯条目由来，不表示旧证据能证明当前修订。</p>
                {m.origin.provenance?.events.length ? (
                  m.origin.provenance.events.map((ref) => (
                    <button
                      key={ref.sessionId + ':' + ref.seq}
                      disabled={busy}
                      onClick={() => void readMemoryEvidence(ref)}
                    >
                      读取事件 {ref.seq}
                    </button>
                  ))
                ) : (
                  <p>这一版没有关联原始事件。</p>
                )}
              </details>
            )}
            <MemoryFeedbackPanel
              key={m.id + ':' + (m.entryRevision ?? 1)}
              value={m.feedback}
              busy={busy}
              disabled={view.persona.archived || dirty}
              readSource={(ref) => void readMemoryEvidence(ref)}
              submit={async (kind, reason) => {
                await onAct({
                  type: 'memory-feedback',
                  id: m.id,
                  entryRevision: m.entryRevision ?? 1,
                  kind,
                  reason
                })
              }}
            />
          </section>
        ))}
      {memoryEvidence && (
        <section style={cardStyle}>
          <button onClick={() => setMemoryEvidence(null)}>收起依据</button>
          <p>
            来源会话 {memoryEvidence.sessionId} · 事件 {memoryEvidence.seq} · 已显示{' '}
            {memoryEvidence.text.length} / {memoryEvidence.totalCharacters} 字符
          </p>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{memoryEvidence.text}</pre>
          {memoryEvidence.nextOffset !== null && (
            <button
              disabled={busy}
              onClick={() => void readMemoryEvidence(memoryEvidence, memoryEvidence.nextOffset!)}
            >
              继续读取原文
            </button>
          )}
        </section>
      )}
      <textarea
        disabled={busy || view.persona.archived}
        aria-label="记忆内容"
        rows={3}
        maxLength={2000}
        style={{ ...controlStyle, width: '100%', resize: 'vertical' }}
        placeholder="写下需要在以后的会话中记住的约定…"
        value={note}
        onChange={(e: ValueChangeEvent) => onNoteChange(e.target.value)}
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
        <select
          disabled={busy || view.persona.archived}
          aria-label="记忆范围"
          style={controlStyle}
          value={scope}
          onChange={(e: ValueChangeEvent) => onScopeChange(e.target.value)}
        >
          <option value="project" disabled={!view.project}>
            本目录
          </option>
          <option value="persona">此人格通用</option>
        </select>
        <button
          style={controlStyle}
          disabled={busy || !note.trim() || view.persona.archived}
          onClick={onSaveNote}
        >
          {editing ? '保存修改' : '记住'}
        </button>
        {note && (
          <button style={controlStyle} onClick={onCancelNote}>
            取消编辑
          </button>
        )}
      </div>
      <p style={{ opacity: 0.65 }}>
        每条最多 2000 字，每个人格合计最多 8000 字。临时任务进度请放在会话账本中。
      </p>
    </>
  )
}
