import { cardStyle, controlStyle } from '../../../shared/ui'
import { createDraftRegistry } from '../../../shared/draft-store'
import { MemoryFeedbackPanel, type MemoryFeedbackView } from './memory-feedback-panel'
import type { SkillDetail, SkillDirectories } from './skills-tab-panel'

type ValueChangeEvent = { target: { value: string } }

export interface KnowledgeSourceRef {
  path: string
  state?: string
}

export interface KnowledgeDocument {
  id: string
  key: string
  revision: number
  updatedAt?: string
  status?: string
  current?: boolean
  body?: string
  author?: { kind?: string }
  sources?: KnowledgeSourceRef[]
  feedback?: MemoryFeedbackView | null
}

export interface KnowledgeCatalog {
  revision: string
  documents: KnowledgeDocument[]
}

export interface KnowledgeDraft {
  editing: boolean
  scope: string
  tab: string
  key: string
  body: string
  paths: string
  revision: string
  selected: KnowledgeDocument | null
  skill: SkillDetail | null
  skillDirectories: SkillDirectories | null
  skillName: string
  skillDescription: string
  skillEnabled: boolean
  skillScope: string
}

export const KNOWLEDGE_SCOPES = [
  ['persona', '仅此人格'],
  ['persona-project', '此人格在本项目'],
  ['project', '本项目所有人格'],
  ['global', '全部人格与项目']
] as const

const drafts = createDraftRegistry(64)

export function createInitialKnowledgeDraft(project: string | null): KnowledgeDraft {
  return {
    editing: false,
    scope: project ? 'project' : 'persona',
    tab: 'knowledge',
    key: '',
    body: '',
    paths: '',
    revision: '',
    selected: null,
    skill: null,
    skillDirectories: null,
    skillName: '',
    skillDescription: '',
    skillEnabled: false,
    skillScope: project ? 'project' : 'global'
  }
}

export function acquireKnowledgeDraft(sessionId: string, personaId: string, project: string | null) {
  let storage
  try {
    storage = sessionStorage
  } catch {
    /* Storage may be unavailable in restricted contexts. */
  }
  return drafts.acquire(
    'px-knowledge-form:' + sessionId + ':' + personaId,
    createInitialKnowledgeDraft(project),
    storage,
    (v) =>
      v.body.length <= 64000 &&
      KNOWLEDGE_SCOPES.some((s) => s[0] === v.scope) &&
      ['knowledge', 'skills'].includes(v.tab)
  )
}

export function KnowledgeScopeBrowser({
  scope,
  project,
  query,
  busy,
  editing,
  catalog,
  error,
  rows,
  onScopeChange,
  onQueryChange,
  onSearch,
  onShowAll,
  onCreate,
  onRead
}: {
  scope: string
  project: string | null
  query: string
  busy: boolean
  editing: boolean
  catalog: KnowledgeCatalog | null
  error: string
  rows: KnowledgeDocument[]
  onScopeChange: (value: string) => void
  onQueryChange: (value: string) => void
  onSearch: () => void
  onShowAll: () => void
  onCreate: () => void
  onRead: (id: string) => void
}): unknown {
  return (
    <>
      <p className="px-muted">同一主题只维护一份现行结论。纠正时编辑原条目；临时任务进度放在工作账本。</p>
      <label>
        谁可以使用？
        <select
          aria-label="知识范围"
          style={{ ...controlStyle, width: '100%' }}
          value={scope}
          disabled={busy || editing}
          onChange={(e: ValueChangeEvent) => onScopeChange(e.target.value)}
        >
          {KNOWLEDGE_SCOPES.map(([id, label]) => (
            <option key={id} value={id} disabled={!project && (id === 'project' || id === 'persona-project')}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className="px-muted">
        {scope === 'global'
          ? '所有人格、所有项目可用。'
          : scope === 'project'
            ? '本项目的所有人格可用。'
            : scope === 'persona-project'
              ? '仅当前人格在本项目可用。'
              : '仅当前人格可用，可跨项目。'}
      </p>
      <div className="px-actions">
        <input
          aria-label="搜索知识"
          style={controlStyle}
          value={query}
          disabled={busy || editing}
          onChange={(e: ValueChangeEvent) => onQueryChange(e.target.value)}
          placeholder="搜索现行知识"
        />
        <button style={controlStyle} disabled={busy || editing || !catalog} onClick={onSearch}>
          搜索
        </button>
        <button style={controlStyle} disabled={busy || editing} onClick={onShowAll}>
          全部
        </button>
        <button style={controlStyle} disabled={busy || editing || !catalog} onClick={onCreate}>
          新增
        </button>
      </div>
      {!catalog && !error && <p>正在读取知识范围…</p>}
      {catalog && !rows.length && !editing && (
        <p className="px-muted">暂无匹配知识。新建条目或换个关键词。</p>
      )}
      {!editing &&
        rows.map((row) => (
          <button
            key={row.id}
            style={{
              ...controlStyle,
              width: '100%',
              justifyContent: 'flex-start',
              textAlign: 'left',
              marginTop: 6
            }}
            disabled={busy}
            onClick={() => onRead(row.id)}
          >
            {row.key}{' '}
            <small>
              · v{row.revision}
              {row.updatedAt ? ' · ' + new Date(row.updatedAt).toLocaleDateString() : ''}
              {row.status === 'archived' ? ' · 已归档' : ''}
            </small>
          </button>
        ))}
    </>
  )
}

export function KnowledgeDetailCard({
  selected,
  scope,
  project,
  destination,
  busy,
  onReadHistorical,
  onEdit,
  onArchive,
  onSubmitFeedback,
  onDestinationChange,
  onShare
}: {
  selected: KnowledgeDocument
  scope: string
  project: string | null
  destination: string
  busy: boolean
  onReadHistorical: () => void
  onEdit: () => void
  onArchive: () => void
  onSubmitFeedback: (kind: string, reason: string) => Promise<void>
  onDestinationChange: (value: string) => void
  onShare: () => void
}): unknown {
  return (
    <div style={{ ...cardStyle, marginTop: 12 }}>
      <strong>
        {selected.key} · v{selected.revision}
      </strong>
      <p className="px-muted">
        {selected.author?.kind === 'human'
          ? '用户编写 / 纠正'
          : selected.author?.kind === 'model'
            ? '模型整理'
            : '作者未标注'}
        ；文件引用只核对版本是否变化，不代表正文已被逐条证实。
      </p>
      {!selected.current && (
        <p role="status">
          {selected.feedback?.disputed
            ? '此人格已将该修订标为不正确，纠正前不作为当前结论使用。'
            : '这条知识已过时、已归档或来源无法验证，不作为当前结论使用。'}
        </p>
      )}
      {selected.body !== undefined ? (
        <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{selected.body}</pre>
      ) : (
        <button disabled={busy} onClick={onReadHistorical}>
          查看历史正文
        </button>
      )}
      {selected.sources?.map((s) => (
        <p className="px-muted" key={s.path}>
          {s.path} ·{' '}
          {s.state === 'current'
            ? '版本一致'
            : s.state === 'changed'
              ? '文件已变化'
              : s.state === 'missing'
                ? '文件不存在'
                : '暂不可验证'}
        </p>
      ))}
      <div className="px-actions">
        <button
          disabled={busy || selected.status !== 'active' || selected.body === undefined}
          onClick={onEdit}
        >
          编辑 / 纠正
        </button>
        <button disabled={busy || selected.status !== 'active'} onClick={onArchive}>
          归档
        </button>
      </div>
      <MemoryFeedbackPanel
        key={selected.id + ':' + selected.revision}
        value={selected.feedback}
        busy={busy}
        disabled={selected.status !== 'active'}
        submit={onSubmitFeedback}
      />
      {selected.current && (
        <div className="px-actions">
          <select
            aria-label="分享目标范围"
            value={destination}
            disabled={busy}
            onChange={(e: ValueChangeEvent) => onDestinationChange(e.target.value)}
          >
            {KNOWLEDGE_SCOPES.map(([id, label]) => (
              <option
                key={id}
                value={id}
                disabled={id === scope || (!project && (id === 'project' || id === 'persona-project'))}
              >
                {label}
              </option>
            ))}
          </select>
          <button disabled={busy || destination === scope} onClick={onShare}>
            分享快照
          </button>
        </div>
      )}
    </div>
  )
}

export function KnowledgeEditorCard({
  docKey,
  body,
  paths,
  busy,
  isExisting,
  onKeyChange,
  onBodyChange,
  onPathsChange,
  onSave,
  onCancel
}: {
  docKey: string
  body: string
  paths: string
  busy: boolean
  isExisting: boolean
  onKeyChange: (value: string) => void
  onBodyChange: (value: string) => void
  onPathsChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
}): unknown {
  return (
    <div style={{ ...cardStyle, marginTop: 12 }}>
      <label>
        主题
        <input
          aria-label="知识主题"
          style={{ ...controlStyle, width: '100%' }}
          value={docKey}
          disabled={busy || isExisting}
          onChange={(e: ValueChangeEvent) => onKeyChange(e.target.value)}
          maxLength={160}
        />
      </label>
      <label>
        现行正文
        <textarea
          aria-label="知识正文"
          style={{ ...controlStyle, width: '100%', minHeight: 180 }}
          value={body}
          disabled={busy}
          onChange={(e: ValueChangeEvent) => onBodyChange(e.target.value)}
        />
      </label>
      <label>
        来源文件（可选，每行一个）
        <textarea
          aria-label="知识来源文件"
          style={{ ...controlStyle, width: '100%' }}
          value={paths}
          disabled={busy}
          onChange={(e: ValueChangeEvent) => onPathsChange(e.target.value)}
        />
      </label>
      <p className="px-muted">保存时记录文件版本。来源改变后需重新核对并更新本条目。</p>
      <div className="px-actions">
        <button disabled={busy || !docKey.trim() || !body.trim()} onClick={onSave}>
          保存现行版本
        </button>
        <button disabled={busy} onClick={onCancel}>
          取消编辑
        </button>
      </div>
    </div>
  )
}
