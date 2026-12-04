import { cardStyle, controlStyle } from '../../../shared/ui'
import { ExperiencePanel } from './experience-panel'

type ValueChangeEvent = { target: { value: string } }
type CheckedChangeEvent = { target: { checked: boolean } }

export interface SkillDirectories {
  project?: string | null
  global?: string
  persona?: string
  [key: string]: string | null | undefined
}

export interface SkillListItem {
  name: string
  source: string
  invocation?: { modelInvocable?: boolean }
}

export interface SkillDetail {
  managed?: boolean
  version?: string | number
  directories: SkillDirectories
  skill: {
    name: string
    description: string
    content?: string
    path?: string
    provider?: string
    source?: string
    invocation?: { modelInvocable?: boolean }
  }
}

export interface SkillFormState {
  directories: SkillDirectories | null
  list: SkillListItem[]
  current: SkillDetail | null
  name: string
  description: string
  enabled: boolean
  scope: string
}

export interface SkillsListResponse {
  skills: SkillListItem[]
  directories: SkillDirectories
}

export function skillPatchFromDetail(v: SkillDetail): Partial<SkillFormState> {
  return {
    current: v,
    directories: v.directories,
    name: v.skill.name,
    description: v.skill.description,
    enabled: v.skill.invocation?.modelInvocable === true,
    scope:
      v.skill.source === 'persona-private' ? 'persona' : v.skill.source === 'user-dsh' ? 'global' : 'project'
  }
}

export function buildSaveSkillInput(state: SkillFormState, body: string) {
  return {
    action: 'save',
    scope: state.scope,
    name: state.name,
    description: state.description,
    body,
    enabled: state.enabled,
    version: state.current?.version,
    expectedRoot: state.directories?.[state.scope]
  }
}

export function saveSkillNotice(discovery?: string): string {
  return discovery === 'ready'
    ? '技能已保存，原生列表已更新。'
    : '技能已保存；原生目录仍在刷新，可稍后点击“刷新技能列表”。'
}

const SOURCE_LABELS: Record<string, string> = {
  'persona-private': '仅此人格',
  'project-dsh': '本项目',
  'user-dsh': '本机公共',
  bundled: '随包提供'
}

export function SkillsTabPanel({
  sessionId,
  personaId,
  project,
  busy,
  editing,
  hasDraft,
  body,
  state,
  onPatch,
  onBodyChange,
  onAdopted,
  onNewSkill,
  onRefreshSkills,
  onSelectSkill,
  onStartEditSkill,
  onSaveSkill,
  onCancelEditing
}: {
  sessionId: string
  personaId: string
  project: string | null
  busy: boolean
  editing: boolean
  hasDraft: boolean
  body: string
  state: SkillFormState
  onPatch: (patch: Partial<SkillFormState>) => void
  onBodyChange: (value: string) => void
  onAdopted: () => Promise<void>
  onNewSkill: () => void
  onRefreshSkills: () => void
  onSelectSkill: (name: string) => void
  onStartEditSkill: () => void
  onSaveSkill: () => void
  onCancelEditing: () => void
}): unknown {
  const { directories, list, current, scope, name, description, enabled } = state
  return (
    <>
      <ExperiencePanel
        key={sessionId + ':' + personaId}
        sessionId={sessionId}
        personaId={personaId}
        project={project}
        onAdopted={onAdopted}
      />
      <p className="px-muted">
        列表与加载使用 DSH 原生
        Skills。人格私有技能只在本人的会话中发现，同名时优先；项目技能优先于本机公共技能。只有本页创建的技能可在此编辑。
      </p>
      <button disabled={busy || editing || !hasDraft} onClick={onNewSkill}>
        新建技能
      </button>
      <button disabled={busy || editing} onClick={onRefreshSkills}>
        刷新技能列表
      </button>
      {directories && (
        <details className="px-muted">
          <summary>技能存储位置</summary>
          <p>
            项目技能目录：{directories.project ?? '未选择项目'}；全局技能目录：
            {directories.global}
            {directories.persona && <>；人格私有目录：{directories.persona}</>}
          </p>
        </details>
      )}
      {!editing &&
        list.map((item) => (
          <button
            key={item.name}
            style={{ ...controlStyle, width: '100%', textAlign: 'left', marginTop: 6 }}
            disabled={busy}
            onClick={() => onSelectSkill(item.name)}
          >
            {item.name} · {SOURCE_LABELS[item.source] ?? item.source}
            {!item.invocation?.modelInvocable ? ' · 不自动调用' : ''}
          </button>
        ))}
      {current && !editing && (
        <div style={cardStyle}>
          <strong>{current.skill.name}</strong>
          <p>{current.skill.description}</p>
          <p className="px-muted">{current.skill.path ?? current.skill.provider}</p>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{current.skill.content}</pre>
          {current.managed ? (
            <button disabled={busy} onClick={onStartEditSkill}>
              编辑 / 启停
            </button>
          ) : (
            <p className="px-muted">由原生或第三方来源管理，请在原文件中修改。</p>
          )}
        </div>
      )}
      {editing && (
        <div style={cardStyle}>
          <select
            aria-label="技能范围"
            disabled={busy || !!current}
            value={scope}
            onChange={(e: ValueChangeEvent) => onPatch({ scope: e.target.value })}
          >
            <option value="project" disabled={!project}>
              本项目
            </option>
            <option value="global">本机公共</option>
            <option value="persona" disabled={!directories?.persona}>
              仅此人格
            </option>
          </select>
          <input
            aria-label="技能名称"
            style={controlStyle}
            disabled={busy || !!current}
            value={name}
            onChange={(e: ValueChangeEvent) => onPatch({ name: e.target.value })}
            placeholder="例如 review-changes"
          />
          <input
            aria-label="技能说明"
            style={{ ...controlStyle, width: '100%' }}
            disabled={busy}
            value={description}
            onChange={(e: ValueChangeEvent) => onPatch({ description: e.target.value })}
            placeholder="何时使用这项技能"
          />
          <textarea
            aria-label="技能正文"
            style={{ ...controlStyle, width: '100%', minHeight: 180 }}
            disabled={busy}
            value={body}
            onChange={(e: ValueChangeEvent) => onBodyChange(e.target.value)}
          />
          <label>
            <input
              type="checkbox"
              disabled={busy}
              checked={enabled}
              onChange={(e: CheckedChangeEvent) => onPatch({ enabled: e.target.checked })}
            />
            允许原生 Agent 发现和调用
          </label>
          {scope === 'persona' && (
            <p className="px-muted">
              点击保存只授权写入此人格的这一个技能文件，不改变会话访问模式或模型的文件权限。
            </p>
          )}
          <div className="px-actions">
            <button disabled={busy || !name || !description || !body} onClick={onSaveSkill}>
              保存技能
            </button>
            <button disabled={busy} onClick={onCancelEditing}>
              取消编辑
            </button>
          </div>
        </div>
      )}
    </>
  )
}
