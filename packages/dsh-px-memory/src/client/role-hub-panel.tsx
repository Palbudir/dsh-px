import { useEffect, useRef, useState } from 'react'
import { requestJson } from '../../../shared/client-http'
import type { RoleHubView as HubView } from '../role/role-hub'
import { RoleResourcesPanel } from './role-resources-panel'
import { RoleSchedulesCard } from './role-schedules-card'
import { savedRole, rememberRole, notifyRoleCatalogChanged } from './role-navigation-client'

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
export function RoleHubPanel({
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
  const [roleId, setRoleId] = useState<string | undefined>(savedRole)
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
    if (roleId) {
      query.set('roleId', roleId)
    }
    if (currentSessionId) {
      query.set('currentSessionId', currentSessionId)
    }
    void requestJson<HubView>('/dsh-px-roles?' + query, {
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
        if (roleId && errorStatus(err) === 404) {
          rememberRole()
          setRoleId(undefined)
        } else {
          setError(errorMessage(err))
        }
      })
    return () => ac.abort()
  }, [roleId, refresh, currentSessionId])
  const chooseRole = (value: string) => {
    rememberRole(value)
    setRoleId(value)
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
    requestJson<T>('/dsh-px-roles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    })
  const selectedId = view?.selectedRoleId ?? roleId ?? 'default'
  const selected = view?.roles.find((p) => p.id === selectedId)
  return (
    <section className="px-ui" style={{ padding: 20, overflow: 'auto', minHeight: 0 }}>
      <h2>角色与会话</h2>
      <p className="px-muted">
        每个角色使用自己的会话、记忆和私有技能。已开始的会话保留原身份，正在运行的工作继续。
      </p>
      {error && <p role="alert">{error}</p>}
      {!view && !error && <p role="status">正在读取角色目录…</p>}
      {view && (
        <>
          <div className="px-actions">
            <label>
              {view.nativeNavigation && nativeNavigation ? '本窗口角色' : '查看角色'}{' '}
              <select
                aria-label={view.nativeNavigation && nativeNavigation ? '本窗口角色' : '查看角色'}
                value={selectedId}
                disabled={busy}
                onChange={(event: ValueChangeEvent) => chooseRole(event.target.value)}
              >
                {view.roles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                    {role.archived ? '（已归档）' : ''} · {role.sessionCount} 个会话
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
              ? `本窗口“新建会话”使用${selected?.name ?? '所选角色'}，可复用该角色的空白会话。打开已有会话不会改变其身份。`
              : '当前宿主未接入原生新建，请使用下面的“用此角色新建会话”。'}
          </p>
          <details style={{ marginTop: 16 }}>
            <summary>创建角色</summary>
            <label>
              角色名称{' '}
              <input
                aria-label="新建角色名称"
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
                  const created = await post<{ id: string }>({ type: 'create-role', name: newName })
                  if (alive.current) {
                    setNewName('')
                    notifyRoleCatalogChanged()
                    chooseRole(created.id)
                  }
                })
              }
            >
              创建独立角色
            </button>
          </details>
          <div className="px-actions" style={{ marginTop: 16 }}>
            <label>
              工作区{' '}
              <select
                aria-label="角色新会话工作区"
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
                    roleId: selectedId,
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
              用此角色新建会话
            </button>
          </div>
          <RoleSchedulesCard roles={view.roles} />
          <h3>{selected?.name}的会话</h3>
          {!selected?.archived && (
            <details style={{ marginBottom: 16 }}>
              <summary>可用资源</summary>
              <RoleResourcesPanel key={selectedId} roleId={selectedId} />
            </details>
          )}
          {!view.sessions.length && <p>这个角色还没有已保存的普通会话。</p>}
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
                    `/dsh-px-roles?roleId=${encodeURIComponent(selectedId)}&offset=${view.nextOffset}`
                  )
                  if (alive.current) {
                    setView((old) =>
                      old?.selectedRoleId === more.selectedRoleId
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
            chooseRole('default')
            setRefresh((v) => v + 1)
          }}
        >
          返回默认角色并重试
        </button>
      )}
    </section>
  )
}
