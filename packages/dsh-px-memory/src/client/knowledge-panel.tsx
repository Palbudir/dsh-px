import { useEffect, useState, useMemo, useRef } from 'react'
import { requestJson } from '../../../shared/client-http'
import { controlStyle } from '../../../shared/ui'
import type { SkillPageRequest } from './workspace-navigation'
import {
  KNOWLEDGE_SCOPES,
  KnowledgeDetailCard,
  KnowledgeEditorCard,
  KnowledgeScopeBrowser,
  acquireKnowledgeDraft,
  createInitialKnowledgeDraft,
  type KnowledgeCatalog,
  type KnowledgeDocument
} from './knowledge-editor-card'
import {
  SkillsTabPanel,
  buildSaveSkillInput,
  saveSkillNotice,
  skillPatchFromDetail,
  type SkillDetail,
  type SkillFormState,
  type SkillsListResponse
} from './skills-tab-panel'

const newest = (rows: KnowledgeDocument[]): KnowledgeDocument[] =>
  [...rows].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function KnowledgePanel({
  sessionId,
  personaId,
  project,
  skillRequest
}: {
  sessionId: string
  personaId: string
  project: string | null
  skillRequest?: SkillPageRequest
}): unknown {
  const draft = useMemo(() => acquireKnowledgeDraft(sessionId, personaId, project), [sessionId, personaId])
  const saved = draft?.getSnapshot() ?? createInitialKnowledgeDraft(project)
  const [scope, setScope] = useState(saved.scope)
  const [catalog, setCatalog] = useState<KnowledgeCatalog | null>(null)
  const [selected, setSelected] = useState<KnowledgeDocument | null>(saved.selected)
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<KnowledgeDocument[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(saved.editing)
  const [key, setKey] = useState(saved.key)
  const [body, setBody] = useState(saved.body)
  const [paths, setPaths] = useState(saved.paths)
  const [editRevision, setEditRevision] = useState(saved.revision)
  const [destination, setDestination] = useState('project')
  const [tab, setTab] = useState(saved.editing ? saved.tab : skillRequest ? 'skills' : saved.tab)
  const [skillState, setSkillState] = useState<SkillFormState>({
    directories: saved.skillDirectories,
    list: [],
    current: saved.skill,
    name: saved.skillName,
    description: saved.skillDescription,
    enabled: saved.skillEnabled,
    scope: saved.skillScope
  })
  const patchSkill = (patch: Partial<SkillFormState>) =>
    setSkillState((previous) => ({ ...previous, ...patch }))
  useEffect(() => {
    if (!draft) {
      return
    }
    if (!editing) {
      draft.clear()
      return
    }
    draft.set({
      editing,
      scope,
      tab,
      key,
      body,
      paths,
      revision: editRevision,
      selected: selected ? { ...selected, body: undefined } : null,
      skill: skillState.current
        ? { ...skillState.current, skill: { ...skillState.current.skill, content: undefined } }
        : null,
      skillName: skillState.name,
      skillDescription: skillState.description,
      skillEnabled: skillState.enabled,
      skillScope: skillState.scope,
      skillDirectories: skillState.directories
    })
  }, [draft, editing, scope, tab, key, body, paths, editRevision, selected, skillState])
  const url = `/dsh-px-memory?sessionId=${encodeURIComponent(sessionId)}`
  const call = <T,>(type: string, input: unknown, signal?: AbortSignal) =>
    requestJson<T>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, input }),
      signal
    })
  useEffect(() => {
    if (tab !== 'knowledge') {
      return
    }
    const ac = new AbortController()
    setCatalog(null)
    setRows([])
    if (!draft?.getSnapshot().editing) {
      setSelected(null)
      setEditing(false)
    }
    setError('')
    void call<KnowledgeCatalog>('knowledge', { action: 'catalog', scope }, ac.signal)
      .then((v) => {
        if (!ac.signal.aborted) {
          setCatalog(v)
          setRows(newest(v.documents))
        }
      })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) {
          setError(errorMessage(err))
        }
      })
    return () => ac.abort()
  }, [url, scope, tab])
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const refresh = async () => {
    const next = await call<KnowledgeCatalog>('knowledge', { action: 'catalog', scope })
    setCatalog(next)
    setRows(newest(next.documents))
    setSelected(null)
  }
  const loadSkillsList = async () => {
    const value = await call<SkillsListResponse>('skills', { action: 'list' })
    patchSkill({ list: value.skills, directories: value.directories })
  }
  const read = async (id: string, historical = false) => {
    const next = await call<{ document: KnowledgeDocument; revision: string }>('knowledge', {
      action: 'read',
      scope,
      id,
      historical
    })
    setSelected(next.document)
    setCatalog((old) => (old ? { ...old, revision: next.revision } : old))
    setEditing(false)
  }
  const edit = (item: KnowledgeDocument | null) => {
    if (!draft) {
      setError('当前窗口草稿过多，请先保存或取消其他草稿。')
      return
    }
    setSelected(item)
    setKey(item?.key ?? '')
    setBody(item?.body ?? '')
    setPaths(item?.sources?.map((s) => s.path).join('\n') ?? '')
    setEditRevision(catalog?.revision ?? '')
    setEditing(true)
  }
  const readSkill = async (name: string) => {
    const v = await call<SkillDetail>('skills', { action: 'read', name })
    patchSkill(skillPatchFromDetail(v))
    setBody(v.skill.content ?? '')
    setEditing(false)
  }
  const cancelEditing = () =>
    run(async () => {
      // Restored drafts deliberately omit the original body. Discard the draft
      // immediately, then read current native data instead of displaying that metadata as content.
      const documentId = selected?.id
      const name = skillState.current?.skill.name
      draft?.clear()
      setEditing(false)
      setBody('')
      setSelected(null)
      patchSkill({ current: null })
      setNotice('')
      if (tab === 'skills') {
        await loadSkillsList()
        if (name) {
          await readSkill(name)
        }
      } else {
        await refresh()
        if (documentId) {
          await read(documentId)
        }
      }
    })
  const handledSkill = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!skillRequest || skillRequest.serial === handledSkill.current || editing || busy) {
      return
    }
    handledSkill.current = skillRequest.serial
    void run(async () => {
      setTab('skills')
      await loadSkillsList()
      await readSkill(skillRequest.name)
    })
  }, [skillRequest?.serial, editing, busy])
  return (
    <section>
      <div className="px-actions">
        <button style={controlStyle} disabled={busy || editing} onClick={() => setTab('knowledge')}>
          知识
        </button>
        <button
          style={controlStyle}
          disabled={busy || editing}
          onClick={() =>
            void run(async () => {
              setTab('skills')
              await loadSkillsList()
            })
          }
        >
          Skills
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {editing && skillRequest && skillRequest.serial !== handledSkill.current && (
        <p role="status">已有未保存的知识或技能草稿。保存或取消后，再打开技能 {skillRequest.name}。</p>
      )}
      {editing && (
        <p role="status" className="px-muted">
          编辑草稿保留在当前窗口。返回或切换会话不会自动提交；保存仍检查原版本，避免覆盖后来修改。
        </p>
      )}
      {tab === 'knowledge' ? (
        <>
          <KnowledgeScopeBrowser
            scope={scope}
            project={project}
            query={query}
            busy={busy}
            editing={editing}
            catalog={catalog}
            error={error}
            rows={rows}
            onScopeChange={(value) => {
              setScope(value)
              setQuery('')
            }}
            onQueryChange={setQuery}
            onSearch={() =>
              void run(async () => {
                if (!query.trim()) {
                  await refresh()
                  return
                }
                const v = await call<{ results: KnowledgeDocument[]; revision: string }>('knowledge', {
                  action: 'search',
                  scope,
                  query
                })
                setRows(v.results)
                setCatalog((old) => (old ? { ...old, revision: v.revision } : old))
                setSelected(null)
              })
            }
            onShowAll={() => void run(refresh)}
            onCreate={() => edit(null)}
            onRead={(id) => void run(() => read(id))}
          />
          {selected && !editing && (
            <KnowledgeDetailCard
              selected={selected}
              scope={scope}
              project={project}
              destination={destination}
              busy={busy}
              onReadHistorical={() => void run(() => read(selected.id, true))}
              onEdit={() => edit(selected)}
              onArchive={() =>
                void run(async () => {
                  if (!confirm('归档后不会作为当前知识返回。继续吗？')) {
                    return
                  }
                  await call('knowledge', {
                    action: 'archive',
                    scope,
                    id: selected.id,
                    revision: catalog?.revision,
                    documentRevision: selected.revision
                  })
                  await refresh()
                })
              }
              onSubmitFeedback={(kind, reason) =>
                run(async () => {
                  const result = await call<{ document: KnowledgeDocument; duplicate?: boolean }>(
                    'knowledge',
                    {
                      action: 'feedback',
                      scope,
                      id: selected.id,
                      documentRevision: selected.revision,
                      kind,
                      reason
                    }
                  )
                  setSelected(result.document)
                  setNotice(result.duplicate ? '此修订已经记录过同类反馈，未重复加权。' : '反馈已记录。')
                })
              }
              onDestinationChange={setDestination}
              onShare={() =>
                void run(async () => {
                  const label = KNOWLEDGE_SCOPES.find((s) => s[0] === destination)?.[1]
                  if (!confirm(`将这份知识快照分享到“${label}”？来源以后改变时，此副本会失效。`)) {
                    return
                  }
                  const target = await call<KnowledgeCatalog>('knowledge', {
                    action: 'catalog',
                    scope: destination
                  })
                  await call('knowledge', {
                    action: 'share',
                    scope,
                    id: selected.id,
                    targetScope: destination,
                    revision: target.revision,
                    documentRevision: selected.revision
                  })
                  setScope(destination)
                })
              }
            />
          )}
          {editing && (
            <KnowledgeEditorCard
              docKey={key}
              body={body}
              paths={paths}
              busy={busy}
              isExisting={!!selected}
              onKeyChange={setKey}
              onBodyChange={setBody}
              onPathsChange={setPaths}
              onSave={() =>
                void run(async () => {
                  await call('knowledge', {
                    action: 'write',
                    scope,
                    key,
                    body,
                    revision: editRevision,
                    sourcePaths: paths
                      .split('\n')
                      .map((s) => s.trim())
                      .filter(Boolean)
                  })
                  setEditing(false)
                  await refresh()
                })
              }
              onCancel={() => void cancelEditing()}
            />
          )}
        </>
      ) : (
        <SkillsTabPanel
          sessionId={sessionId}
          personaId={personaId}
          project={project}
          busy={busy}
          editing={editing}
          hasDraft={!!draft}
          body={body}
          state={skillState}
          onPatch={patchSkill}
          onBodyChange={setBody}
          onAdopted={loadSkillsList}
          onNewSkill={() => {
            patchSkill({ current: null, name: '', description: '', enabled: false })
            setBody('')
            setEditing(true)
          }}
          onRefreshSkills={() => void run(loadSkillsList)}
          onSelectSkill={(name) => void run(() => readSkill(name))}
          onStartEditSkill={() => setEditing(true)}
          onSaveSkill={() =>
            void run(async () => {
              const savedSkill = await call<{ discovery?: string }>(
                'skills',
                buildSaveSkillInput(skillState, body)
              )
              setNotice(saveSkillNotice(savedSkill.discovery))
              setEditing(false)
              patchSkill({ current: null })
              await loadSkillsList()
            })
          }
          onCancelEditing={() => void cancelEditing()}
        />
      )}
    </section>
  )
}
