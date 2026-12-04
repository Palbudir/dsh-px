import { useEffect, useRef, useState } from 'react'
import { requestJson } from '../../../shared/client-http'
import type { PersonaHubView as HubView } from '../persona/persona-hub'
import { PersonaResourcesPanel } from './persona-resources-panel'
import { savedPersona, rememberPersona } from './persona-navigation-client'

type ValueChangeEvent = { target: { value: string } }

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

/** Switching this directory never rebinds native sessions or changes another window's selection. */
export function PersonaHubPanel({
  openSession,
  titles,
  currentSessionId,
  prepareCreatedSession,
  nativeNavigation = false
}: {
  openSession: (id: string) => void
  titles: Record<string, { displayTitle?: string } | undefined>
  currentSessionId?: string
  prepareCreatedSession: (id: string) => Promise<void>
  nativeNavigation?: boolean
}) {
  const [personaId, setPersonaId] = useState<string | undefined>(savedPersona)
  const [workspaceId, setWorkspaceId] = useState('')
  const [view, setView] = useState<HubView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [newName, setNewName] = useState('')
  const [refresh, setRefresh] = useState(0)
  const request = useRef<{ key: string; id: string } | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    const ac = new AbortController()
    setError('')
    setView(null)
    const query = new URLSearchParams()
    if (personaId) {
      query.set('personaId', personaId)
    }
    if (currentSessionId) {
      query.set('currentSessionId', currentSessionId)
    }
    void requestJson<HubView>('/dsh-px-personas?' + query, {
      signal: ac.signal
    })
      .then((data) => {
        if (ac.signal.aborted) {
          return
        }
        setView(data)
        setWorkspaceId((current) =>
          data.workspaces.some((w) => w.id === current) ? current : (data.workspaces[0]?.id ?? '')
        )
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) {
          return
        }
        if (personaId && errorStatus(err) === 404) {
          rememberPersona()
          setPersonaId(undefined)
        } else {
          setError(errorMessage(err))
        }
      })
    return () => ac.abort()
  }, [personaId, refresh, currentSessionId])
  const choosePersona = (value: string) => {
    rememberPersona(value)
    setPersonaId(value)
  }
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (err: unknown) {
      if (alive.current) {
        setError(errorMessage(err))
      }
    } finally {
      if (alive.current) {
        setBusy(false)
      }
    }
  }
  const post = <T,>(input: unknown) =>
    requestJson<T>('/dsh-px-personas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    })
  const selectedId = view?.selectedPersonaId ?? personaId ?? 'default'
  const selected = view?.personas.find((p) => p.id === selectedId)
  return (
    <section className="px-ui" style={{ padding: 20, overflow: 'auto', minHeight: 0 }}>
      <h2>人格与会话</h2>
      <p className="px-muted">
        每个人格使用自己的会话、记忆和私有技能。已开始的会话保留原身份，正在运行的工作继续。
      </p>
      {error && <p role="alert">{error}</p>}
      {!view && !error && <p role="status">正在读取人格目录…</p>}
      {view && (
        <>
          <div className="px-actions">
            <label>
              {view.nativeNavigation && nativeNavigation ? '本窗口人格' : '查看人格'}{' '}
              <select
                aria-label={view.nativeNavigation && nativeNavigation ? '本窗口人格' : '查看人格'}
                value={selectedId}
                disabled={busy}
                onChange={(event: ValueChangeEvent) => choosePersona(event.target.value)}
              >
                {view.personas.map((persona) => (
                  <option key={persona.id} value={persona.id}>
                    {persona.name}
                    {persona.archived ? '（已归档）' : ''} · {persona.sessionCount} 个会话
                  </option>
                ))}
              </select>
            </label>
            <button disabled={busy} onClick={() => setRefresh((v) => v + 1)}>
              刷新目录
            </button>
          </div>
          <p className="px-muted">
            {view.nativeNavigation && nativeNavigation
              ? `本窗口“新建会话”使用${selected?.name ?? '所选人格'}，可复用该人格的空白会话。打开已有会话不会改变其身份。`
              : '当前宿主未接入原生新建，请使用下面的“用此人格新建会话”。'}
          </p>
          <details style={{ marginTop: 16 }}>
            <summary>创建人格</summary>
            <label>
              人格名称{' '}
              <input
                aria-label="新建人格名称"
                maxLength={60}
                value={newName}
                disabled={busy}
                onChange={(event: ValueChangeEvent) => setNewName(event.target.value)}
              />
            </label>
            <button
              disabled={busy || !newName.trim()}
              onClick={() =>
                void run(async () => {
                  const created = await post<{ id: string }>({ type: 'create-persona', name: newName })
                  if (alive.current) {
                    setNewName('')
                    choosePersona(created.id)
                  }
                })
              }
            >
              创建独立人格
            </button>
          </details>
          <div className="px-actions" style={{ marginTop: 16 }}>
            <label>
              工作区{' '}
              <select
                aria-label="人格新会话工作区"
                value={workspaceId}
                disabled={busy}
                onChange={(event: ValueChangeEvent) => setWorkspaceId(event.target.value)}
              >
                {!view.workspaces.length && <option value="">先在原生侧栏添加工作区</option>}
                {view.workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.title}
                  </option>
                ))}
              </select>
            </label>
            <button
              disabled={busy || !workspaceId || !!selected?.archived}
              onClick={() =>
                void run(async () => {
                  const key = JSON.stringify([selectedId, workspaceId])
                  if (request.current?.key !== key) {
                    request.current = { key, id: crypto.randomUUID() }
                  }
                  const requestId = request.current.id
                  const created = await post<{ createdSessionId: string }>({
                    type: 'create-session',
                    personaId: selectedId,
                    workspaceId,
                    requestId
                  }).catch((err: unknown) => {
                    if (errorStatus(err) === 409 && request.current?.id === requestId) {
                      request.current = null
                    }
                    throw err
                  })
                  await prepareCreatedSession(created.createdSessionId)
                  if (alive.current) {
                    openSession(created.createdSessionId)
                    request.current = null
                  }
                })
              }
            >
              用此人格新建会话
            </button>
          </div>
          <h3>{selected?.name}的会话</h3>
          {!selected?.archived && (
            <details style={{ marginBottom: 16 }}>
              <summary>可用资源</summary>
              <PersonaResourcesPanel key={selectedId} personaId={selectedId} />
            </details>
          )}
          {!view.sessions.length && <p>这个人格还没有已保存的普通会话。</p>}
          {view.sessions.map((row) => (
            <div key={row.id} className="px-card" style={{ marginTop: 8 }}>
              <button disabled={busy} onClick={() => openSession(row.id)}>
                {titles[row.id]?.displayTitle ?? `${row.channel ? row.channel + ' · ' : ''}${row.id}`}
              </button>
              <div className="px-muted">
                {row.running ? '运行中' : row.live ? '会话已加载' : '已保存'} · {row.cwd ?? '无项目目录'}
              </div>
            </div>
          ))}
          {view.nextOffset !== null && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const more = await requestJson<HubView>(
                    `/dsh-px-personas?personaId=${encodeURIComponent(selectedId)}&offset=${view.nextOffset}`
                  )
                  if (alive.current) {
                    setView((old) =>
                      old?.selectedPersonaId === more.selectedPersonaId
                        ? {
                            ...more,
                            sessions: [
                              ...old.sessions,
                              ...more.sessions.filter(
                                (row) => !old.sessions.some((existing) => existing.id === row.id)
                              )
                            ]
                          }
                        : old
                    )
                  }
                })
              }
            >
              继续读取会话（已显示 {view.sessions.length} / {view.total}）
            </button>
          )}
        </>
      )}
      {error && !view && (
        <button
          onClick={() => {
            choosePersona('default')
            setRefresh((v) => v + 1)
          }}
        >
          返回默认人格并重试
        </button>
      )}
    </section>
  )
}
