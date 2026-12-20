import { cardStyle, controlStyle } from '../../../shared/ui'

type ValueChangeEvent = { target: { value: string } }

export interface ExperienceTask {
  requestId: string
  jobId?: string
  phase: string
  startedAt?: number
  progress?: string
  error?: string
}

export interface ExperienceRunCheck {
  checkId: string
  pass: boolean
  note: string
}

export interface ExperienceRunEntry {
  caseId: string
  title: string
  verdict: string
  answer: string
  checks: ExperienceRunCheck[]
}

export interface ExperienceRun {
  id: string
  status: string
  awaitingRecovery?: boolean
  matchesCurrentContent?: boolean
  target: { kind: string }
  progress: { done: number; total: number }
  passRate?: number
  results: ExperienceRunEntry[]
  error?: string
}

export interface ExperienceDraft {
  id: string
  suggestionId?: string
  skillName: string
  notes?: string
  content: string
  status?: string
  action?: string
  baseKey?: string
}

export interface ExperienceDraftDetailData {
  revision: number | string
  value: {
    draft: ExperienceDraft
    base?: { content: string } | null
    runs: ExperienceRun[]
  }
}

export interface ExperienceSuggestion {
  id: string
  skillName: string
  summary: string
  rationale?: string
}

export interface ExperienceView {
  revision: number | string
  tasks: ExperienceTask[]
  runs: ExperienceRun[]
  suggestions: ExperienceSuggestion[]
  drafts: ExperienceDraft[]
}

export interface ExperienceEvidenceStep {
  index: number
  text: string
}

export interface ExperienceEvidence {
  summary?: string
  steps: ExperienceEvidenceStep[]
}

export const isTaskActive = (task: ExperienceTask): boolean =>
  ['starting', 'running', 'stopping'].includes(task.phase)

export const isPendingRun = (run: ExperienceRun): boolean => run.status === 'running' && !run.awaitingRecovery

export const hasExperienceActivity = (value: ExperienceView | null): boolean =>
  !!(value?.tasks?.some(isTaskActive) || value?.runs?.some(isPendingRun))

const phaseLabels: Record<string, string> = {
  starting: '准备中',
  running: '处理中',
  stopping: '正在停止',
  completed: '已完成',
  failed: '失败',
  killed: '已停止'
}

export function ExperienceStatusAndSuggestions({
  view,
  working,
  busy,
  dirty,
  disabled,
  evidence,
  onCancelTask,
  onStartDraft,
  onInspectSuggestion,
  onDismissSuggestion,
  onReadDraft
}: {
  view: ExperienceView | null
  working: boolean
  busy: boolean
  dirty: boolean
  disabled: boolean
  evidence: ExperienceEvidence | null
  onCancelTask: (requestId: string) => void
  onStartDraft: (suggestionId: string) => void
  onInspectSuggestion: (suggestion: ExperienceSuggestion) => void
  onDismissSuggestion: (suggestionId: string, revision: number | string) => void
  onReadDraft: (draftId: string) => void
}): unknown {
  const visibleTasks = working ? view?.tasks?.filter(isTaskActive) : view?.tasks?.slice(0, 1)
  return (
    <>
      {visibleTasks?.map((task) => (
        <div key={task.requestId} role="status">
          {phaseLabels[task.phase] ?? task.phase} · {task.progress}
          {task.error && <p role="alert">{task.error}</p>}
          {isTaskActive(task) && (
            <button
              style={controlStyle}
              disabled={busy || task.phase === 'stopping'}
              onClick={() => onCancelTask(task.requestId)}
            >
              停止
            </button>
          )}
        </div>
      ))}
      {working && !view?.tasks?.some(isTaskActive) && (
        <p role="status">本项目有回测正在处理，结果会自动刷新。</p>
      )}
      {view && !working && !view.suggestions.length && !view.drafts.length && (
        <p className="px-muted">还没有待处理建议。完成一项工作后，点击“整理本次经历”。</p>
      )}
      {view?.suggestions
        .filter((s) => !view.drafts.some((d) => d.suggestionId === s.id))
        .map((suggestion) => (
          <div key={suggestion.id} style={cardStyle}>
            <strong>{suggestion.skillName}</strong>
            <p>{suggestion.summary}</p>
            <div className="px-actions">
              <button style={controlStyle} disabled={disabled} onClick={() => onStartDraft(suggestion.id)}>
                生成草稿
              </button>
              <button
                style={controlStyle}
                disabled={busy || dirty}
                onClick={() => onInspectSuggestion(suggestion)}
              >
                查看依据
              </button>
              <button
                style={controlStyle}
                disabled={disabled}
                onClick={() => onDismissSuggestion(suggestion.id, view.revision)}
              >
                忽略
              </button>
            </div>
          </div>
        ))}
      {evidence && (
        <details open>
          <summary>建议依据</summary>
          <p>{evidence.summary}</p>
          {evidence.steps.map((step, index) => (
            <pre key={index} style={{ whiteSpace: 'pre-wrap' }}>
              {step.text}
            </pre>
          ))}
        </details>
      )}
      {view?.drafts.map((item) => (
        <button
          key={item.id}
          style={{ ...controlStyle, margin: '6px 6px 6px 0' }}
          disabled={busy || dirty}
          onClick={() => onReadDraft(item.id)}
        >
          {item.skillName} · 审阅草稿
        </button>
      ))}
    </>
  )
}

export function ExperienceDraftDetail({
  selected,
  body,
  share,
  dirty,
  busy,
  working,
  disabled,
  hasDraft,
  onBodyChange,
  onShareChange,
  onSave,
  onBacktest,
  onUndo,
  onAdopt,
  onDiscard
}: {
  selected: ExperienceDraftDetailData
  body: string
  share: string
  dirty: boolean
  busy: boolean
  working: boolean
  disabled: boolean
  hasDraft: boolean
  onBodyChange: (value: string) => void
  onShareChange: (value: string) => void
  onSave: () => void
  onBacktest: () => void
  onUndo: () => void
  onAdopt: () => void
  onDiscard: () => void
}): unknown {
  return (
    <div style={{ marginTop: 12 }}>
      <strong>{selected.value.draft.skillName}</strong>
      <p>{selected.value.draft.notes}</p>
      {selected.value.base && (
        <details>
          <summary>对照现有 Skill</summary>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{selected.value.base.content}</pre>
        </details>
      )}
      <label>
        待采纳内容
        <textarea
          aria-label="Skill 草稿内容"
          style={{ ...controlStyle, display: 'block', width: '100%', minHeight: 200 }}
          maxLength={16000}
          value={body}
          disabled={busy || working || !hasDraft}
          onChange={(event: ValueChangeEvent) => onBodyChange(event.target.value)}
        />
      </label>
      {dirty && <p className="px-muted">有未保存修改，保留在当前窗口。保存后再回测或采纳。</p>}
      <div className="px-actions">
        <button style={controlStyle} disabled={busy || working || !dirty} onClick={onSave}>
          保存草稿
        </button>
        <button style={controlStyle} disabled={disabled} onClick={onBacktest}>
          模拟回测
        </button>
        <button style={controlStyle} disabled={busy || working || !dirty} onClick={onUndo}>
          撤销本次编辑
        </button>
      </div>
      <p className="px-muted">
        模拟回测对照现行方法与草稿的方案和预期答案，最多两道用例，优先使用非推理档。它不执行真实工具，评分不代表实际任务已通过。
      </p>
      {selected.value.runs.length > 0 && (
        <details open>
          <summary>回测结果</summary>
          {selected.value.runs.map((result) => (
            <div key={result.id} style={cardStyle}>
              <strong>
                {result.target.kind === 'draft' ? '草稿' : '现行方法'} ·{' '}
                {result.awaitingRecovery
                  ? '上次运行未结算'
                  : result.status === 'completed'
                    ? '模拟完成'
                    : result.status === 'running'
                      ? '进行中'
                      : '未完成'}
              </strong>
              {result.awaitingRecovery && (
                <p role="status">
                  这条记录来自上次服务，当前没有对应的经验任务；已有结果保留，不计为回测完成。
                </p>
              )}
              {(!result.matchesCurrentContent || (dirty && result.target.kind === 'draft')) && (
                <p role="status">旧版本结果：内容已变化，需要重新回测。</p>
              )}
              <p>
                {result.progress.done} / {result.progress.total} 用例
                {typeof result.passRate === 'number'
                  ? ` · 方案检查通过率 ${Math.round(result.passRate * 100)}%`
                  : ''}
              </p>
              {result.results.map((entry) => (
                <details key={entry.caseId}>
                  <summary>
                    {entry.title} · {entry.verdict === 'pass' ? '模拟通过' : '未通过'}
                  </summary>
                  <p>{entry.answer}</p>
                  {entry.checks.map((check) => (
                    <p key={check.checkId}>
                      {check.pass ? '通过' : '未通过'}：{check.note}
                    </p>
                  ))}
                </details>
              ))}
              {result.error && <p role="alert">{result.error}</p>}
            </div>
          ))}
        </details>
      )}
      <div style={cardStyle}>
        <label>
          采纳到{' '}
          <select
            aria-label="Skill 共享范围"
            style={controlStyle}
            value={share}
            disabled={disabled || selected.value.draft.action === 'update'}
            onChange={(event: ValueChangeEvent) => onShareChange(event.target.value)}
          >
            <option value="role">仅此角色（角色私有技能）</option>
            <option value="project">本项目所有角色</option>
            <option value="global">全部角色与项目</option>
          </select>
        </label>
        <p className="px-muted">
          {share === 'role'
            ? '采纳会写入当前角色的私有 SKILL.md（仅本人私人会话可见，不暴露给其他角色或公共群聊）。请先审阅内容；候选与原始经历仍保留在此角色下。'
            : '采纳会写入上述共享范围的 SKILL.md，并可供模型调用。请先审阅内容；候选与原始经历仍保留在此角色下。'}
        </p>
        {selected.value.draft.action === 'update' && (
          <p className="px-muted">更新已有 Skill 时保留原文件与共享范围。</p>
        )}
        <div className="px-actions">
          <button style={controlStyle} disabled={disabled} onClick={onAdopt}>
            {share === 'role' ? '采纳为角色私有 Skill' : '采纳为共享 Skill'}
          </button>
          <button style={controlStyle} disabled={disabled} onClick={onDiscard}>
            放弃草稿
          </button>
        </div>
      </div>
    </div>
  )
}
