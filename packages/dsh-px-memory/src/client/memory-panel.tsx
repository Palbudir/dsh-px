import { useEffect, useMemo, useRef, useState } from 'react'
import { controlStyle } from '../../../shared/ui'
import { requestJson } from '../../../shared/client-http'
import type { RoleExpression } from '../../../shared/role-expression'
import type { MemoryEntry } from '../role/store'
import { HistoryPanel } from './history-panel'
import { KnowledgePanel } from './knowledge-panel'
import { ChannelNotesPanel } from './channel-notes-panel'
import { SegmentPanel } from './segment-panel'
import type { SkillPageRequest } from './workspace-navigation'
import { RoleConfigSection, acquireRoleDraft, type MemoryView } from './role-config-section'
import { MemoryAdvancedSection, RoleMemoriesSection } from './role-memories-section'
import { notifyRoleCatalogChanged } from './role-navigation-client'

export interface MemoryPanelProps {
  sessionId: string
  visible: boolean
  openKnowledge: () => void
  openSession: (id: string) => void
  prepareCreatedSession: (id: string) => Promise<void>
  openSettings: () => void
  openTasks: () => void
  skillRequest?: SkillPageRequest
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function MemoryPanel({
  sessionId,
  visible,
  openKnowledge,
  openSession,
  prepareCreatedSession,
  openSettings,
  openTasks,
  skillRequest
}: MemoryPanelProps): unknown {
  const draft = useMemo(() => acquireRoleDraft(sessionId), [sessionId])
  const saved = draft?.getSnapshot()
  const restoring = useRef(!!saved && saved.revision >= 0)
  const [draftRevision, setDraftRevision] = useState<number | undefined>(
    saved && saved.revision >= 0 ? saved.revision : undefined
  )
  const [draftRole, setDraftRole] = useState(saved?.roleId ?? '')
  const [conflict, setConflict] = useState(false)
  const [view, setView] = useState<MemoryView | null>(null)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState(saved?.name ?? '')
  const [instructions, setInstructions] = useState(saved?.instructions ?? '')
  const [expression, setExpression] = useState<RoleExpression | null>(saved?.expression ?? null)
  const [enabled, setEnabled] = useState(saved?.enabled ?? true)
  const [newName, setNewName] = useState(saved?.newName ?? '')
  const [note, setNote] = useState(saved?.note ?? '')
  const [editing, setEditing] = useState<string | undefined>(saved?.editing || undefined)
  const [scope, setScope] = useState(saved?.scope ?? 'project')
  const [tab, setTab] = useState('role')
  const configDirty = !!(
    view &&
    (name !== view.template.name ||
      instructions !== view.template.instructions ||
      JSON.stringify(expression) !== JSON.stringify(view.template.expression ?? null) ||
      enabled !== view.template.memoryEnabled)
  )
  const dirty = !!note || !!newName || configDirty || (restoring.current && !!saved?.configDirty)
  const handledSkill = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!skillRequest || handledSkill.current === skillRequest.serial || dirty) {
      return
    }
    handledSkill.current = skillRequest.serial
    setTab('knowledge')
  }, [skillRequest?.serial, dirty])
  const identityChanged = !!(view && draftRole && draftRole !== view.role.id)
  const beginEdit = () => {
    if (draftRevision === undefined && view) {
      setDraftRevision(view.revision)
      setDraftRole(view.role.id)
    }
  }
  const discardDraft = () => {
    restoring.current = false
    draft?.clear()
    setDraftRevision(undefined)
    setDraftRole('')
    setConflict(false)
    setNote('')
    setNewName('')
    setEditing(undefined)
    setName('')
    setInstructions('')
    setExpression(null)
    setView(null)
    setError('')
  }
  useEffect(() => {
    if (!draft || !view) {
      return
    }
    if (dirty) {
      draft.set({
        revision: draftRevision ?? view.revision,
        roleId: draftRole || view.role.id,
        configDirty,
        name,
        instructions,
        expression,
        enabled,
        newName,
        note,
        editing: editing ?? '',
        scope
      })
    } else {
      draft.clear()
      setDraftRevision(undefined)
      setDraftRole('')
    }
  }, [
    draft,
    dirty,
    view,
    name,
    instructions,
    expression,
    enabled,
    newName,
    note,
    editing,
    scope,
    draftRevision,
    draftRole,
    configDirty
  ])
  const url = `/dsh-px-memory?sessionId=${encodeURIComponent(sessionId)}`
  const accept = (data: MemoryView): void => {
    setView(data)
    setName(data.template.name)
    setInstructions(data.template.instructions)
    setExpression(data.template.expression ?? null)
    setEnabled(data.template.memoryEnabled)
    if (!data.project) {
      setScope('role')
    }
  }
  useEffect(() => {
    if (!visible || busy || (view && dirty)) {
      return
    }
    const ac = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const data = await requestJson<MemoryView>(url, { signal: ac.signal })
        if (!ac.signal.aborted) {
          setLoadError('')
          if (restoring.current) {
            restoring.current = false
            setView(data)
            if (!saved?.configDirty) {
              setName(data.template.name)
              setInstructions(data.template.instructions)
              setExpression(data.template.expression ?? null)
              setEnabled(data.template.memoryEnabled)
            }
            if (saved?.roleId !== data.role.id) {
              setConflict(true)
              setError('此会话的角色已改变。旧角色草稿未提交，请放弃草稿后查看当前角色。')
            } else if (saved?.revision !== data.revision) {
              setConflict(true)
              setError('这份草稿的原版本已变化，不能直接覆盖。请先保留需要的文字，再放弃草稿并读取最新内容。')
            }
          } else {
            accept(data)
          }
        }
      } catch (e: unknown) {
        if (!ac.signal.aborted) {
          setLoadError(errorMessage(e))
        }
      }
      if (!ac.signal.aborted) {
        timer = setTimeout(() => void refresh(), 5000)
      }
    }
    void refresh()
    return () => {
      ac.abort()
      clearTimeout(timer)
    }
  }, [url, visible, busy, dirty, !!view])
  const act = async (action?: object): Promise<boolean> => {
    if (action && identityChanged) {
      setConflict(true)
      setError('角色已改变，旧草稿未提交。请放弃草稿后重新读取。')
      return false
    }
    setBusy(true)
    setError('')
    try {
      const data = await requestJson<MemoryView>(
        url,
        action
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...action, revision: draftRevision ?? view?.revision })
            }
          : {}
      )
      if (!action && dirty && data.role.id !== view?.role.id) {
        setError('另一个窗口切换了角色；请取消当前编辑后刷新，草稿未被覆盖。')
        return false
      }
      if (
        configDirty &&
        (!action || ['save', 'forget', 'memory-feedback'].includes((action as { type: string }).type))
      ) {
        setView(data)
      } else {
        accept(data)
      }
      setDraftRevision(undefined)
      setDraftRole('')
      setConflict(false)
      if (
        action &&
        ['create', 'select', 'configure', 'archive-role'].includes((action as { type: string }).type)
      ) {
        notifyRoleCatalogChanged()
      }
      return true
    } catch (e: unknown) {
      if ((e as { status?: number }).status === 409) {
        setConflict(true)
      }
      setError(errorMessage(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const edit = (entry: MemoryEntry): void => {
    beginEdit()
    setEditing(entry.id)
    setNote(entry.text)
    setScope(entry.project ? 'project' : 'role')
  }
  return (
    <div
      className="px-ui px-memory-panel"
      style={{ padding: 20, flex: 1, minHeight: 0, overflow: 'auto', overflowWrap: 'anywhere', fontSize: 14 }}
    >
      <div style={{ maxWidth: 960, margin: '0 auto' }}>
        <div className="px-actions" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: '0 0 8px' }}>角色与记忆</h2>
          <button onClick={() => setTab('advanced')} aria-pressed={tab === 'advanced'}>
            高级设置
          </button>
        </div>
        {view && (
          <p className="px-muted">
            当前角色：<strong>{view.role.name}</strong> · 项目：
            {view.project ? view.project.split(/[\\/]/).filter(Boolean).pop() : '未关联项目'}
            {view.binding.locked ? ' · 会话角色已固定' : ''}
          </p>
        )}
        <div className="px-actions" role="group" aria-label="记忆页面">
          {[
            ['role', view?.binding.channel?.access === 'public' ? '角色配置' : '角色记忆'],
            ...(view?.binding.channel?.access === 'public' ? [['conversation-memory', '本聊天记忆']] : []),
            ['history', '经历与历史'],
            ['knowledge', '知识与 Skills']
          ].map(([id, label]) => (
            <button
              key={id}
              aria-pressed={tab === id}
              className={tab === id ? 'px-primary' : ''}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {dirty && (
          <p role="status" style={{ opacity: 0.7 }}>
            草稿尚未保存，已暂停自动刷新。切换页面会保留草稿；保存时仍会核对原版本。
          </p>
        )}
        {!draft && <p role="alert">当前窗口草稿已满。本页新编辑暂不能跨页保留，请先保存其他草稿。</p>}
        {tab === 'role' && (
          <button style={controlStyle} disabled={busy || dirty} onClick={() => void act()}>
            刷新记录
          </button>
        )}
        {error && <p role="alert">{error} </p>}
        {loadError && <p role="alert">{loadError}</p>}
        {dirty && skillRequest && handledSkill.current !== skillRequest.serial && (
          <p role="status">先保存或取消当前角色编辑，再打开技能 {skillRequest.name}。草稿仍保留。</p>
        )}
        {conflict && (
          <button disabled={busy} onClick={discardDraft}>
            放弃草稿并读取最新
          </button>
        )}
        {!view && !error && <p>正在读取…</p>}
        {view && !identityChanged && (
          <>
            {tab === 'conversation-memory' && (
              <ChannelNotesPanel key={sessionId + ':' + view.role.id} url={url} />
            )}
            <div hidden={tab !== 'history'}>
              <SegmentPanel key={sessionId + ':segments'} url={url} visible={visible && tab === 'history'} />
              <HistoryPanel
                key={view.role.id}
                url={url}
                visible={visible && tab === 'history'}
                openSession={openSession}
              />
            </div>
            {tab === 'knowledge' && (
              <KnowledgePanel
                key={sessionId + view.role.id}
                sessionId={sessionId}
                roleId={view.role.id}
                project={view.project}
                skillRequest={skillRequest}
              />
            )}
            <MemoryAdvancedSection
              hidden={tab !== 'advanced'}
              disabled={dirty || busy}
              openKnowledge={openKnowledge}
              openSettings={openSettings}
              openTasks={openTasks}
              onError={setError}
            />
            <section hidden={tab !== 'role'}>
              <RoleConfigSection
                sessionId={sessionId}
                url={url}
                visible={visible}
                view={view}
                busy={busy}
                dirty={dirty}
                name={name}
                instructions={instructions}
                expression={expression}
                enabled={enabled}
                newName={newName}
                note={note}
                onNameChange={(value) => {
                  beginEdit()
                  setName(value)
                }}
                onInstructionsChange={(value) => {
                  beginEdit()
                  setInstructions(value)
                }}
                onExpressionChange={(value) => {
                  beginEdit()
                  setExpression(value)
                }}
                onEnabledChange={(checked) => {
                  beginEdit()
                  setEnabled(checked)
                }}
                onNewNameChange={(value) => {
                  if (value) {
                    beginEdit()
                  }
                  setNewName(value)
                }}
                onBusyChange={setBusy}
                onError={setError}
                onAct={act}
                onCancelDirty={() => {
                  accept(view)
                  setNewName('')
                  setNote('')
                  setEditing(undefined)
                }}
                openSession={openSession}
                prepareCreatedSession={prepareCreatedSession}
              />
              <RoleMemoriesSection
                url={url}
                view={view}
                busy={busy}
                dirty={dirty}
                note={note}
                editing={editing}
                scope={scope}
                onOpenConversationMemory={() => setTab('conversation-memory')}
                onEditEntry={edit}
                onNoteChange={(value) => {
                  beginEdit()
                  setNote(value)
                }}
                onScopeChange={setScope}
                onSaveNote={() =>
                  void act({ type: 'save', id: editing, text: note, scope }).then((ok) => {
                    if (ok) {
                      setNote('')
                      setEditing(undefined)
                    }
                  })
                }
                onCancelNote={() => {
                  setNote('')
                  setEditing(undefined)
                }}
                onClearEditingEntry={() => {
                  setEditing(undefined)
                  setNote('')
                }}
                onBusyChange={setBusy}
                onError={setError}
                onAct={act}
              />
            </section>
          </>
        )}
      </div>
    </div>
  )
}
