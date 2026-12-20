import { useEffect, useRef, useState } from 'react'
import { requestJson } from '../../../shared/client-http'
import {
  scheduleReportTargetKey,
  type ScheduleReportTarget,
  type ScheduleRolesHttpView,
  type ScheduleRoleTaskView
} from '../../../shared/schedule-role-contract'

type ValueChangeEvent = { target: { value: string } }

interface RoleSummaryOption {
  id: string
  name: string
  archived?: boolean
}

const TARGET_KIND_LABEL: Record<string, string> = {
  session: '已有会话',
  new_once: '固定新会话',
  new: '每次新建会话'
}

const STATUS_LABEL: Record<string, string> = {
  active: '启用中',
  paused: '已暂停',
  ended: '已结束'
}

export function RoleSchedulesCard({ roles }: { roles: readonly RoleSummaryOption[] }) {
  const [view, setView] = useState<ScheduleRolesHttpView | null>(null)
  const [error, setError] = useState('')
  const [savingId, setSavingId] = useState<string | null>(null)
  const lifetimeRef = useRef<AbortController | null>(null)

  const reload = async (signal?: AbortSignal) => {
    const activeSignal = signal ?? lifetimeRef.current?.signal
    if (activeSignal?.aborted) {
      return
    }
    setError('')
    try {
      const data = await requestJson<ScheduleRolesHttpView>('/dsh-px-schedule-roles', {
        signal: activeSignal
      })
      if (activeSignal?.aborted) {
        return
      }
      setView(data)
    } catch (err: unknown) {
      if (activeSignal?.aborted) {
        return
      }
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    const ac = new AbortController()
    lifetimeRef.current = ac
    void reload(ac.signal)
    return () => {
      ac.abort()
      if (lifetimeRef.current === ac) {
        lifetimeRef.current = null
      }
    }
  }, [])

  const save = async (task: ScheduleRoleTaskView, nextRoleId: string, nextTarget: ScheduleReportTarget) => {
    const signal = lifetimeRef.current?.signal
    if (signal?.aborted) {
      return
    }
    setSavingId(task.id)
    setError('')
    try {
      const updated = await requestJson<ScheduleRolesHttpView>('/dsh-px-schedule-roles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scheduleId: task.id,
          roleId: nextRoleId,
          reportTarget: nextTarget
        }),
        signal
      })
      if (signal?.aborted) {
        return
      }
      setView(updated)
    } catch (err: unknown) {
      if (signal?.aborted) {
        return
      }
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!signal?.aborted) {
        setSavingId(null)
      }
    }
  }

  const activeRoles = roles.filter((r) => !r.archived)

  return (
    <details style={{ marginTop: 18 }}>
      <summary>角色定时与主动汇报（自动化任务绑定）</summary>
      <p className="px-muted" style={{ marginTop: 8 }}>
        为原生“自动化任务”指定执行角色；当任务触发新建会话时自动继承该角色记忆与技能，并可按需将结果汇报至该角色已授权的私聊渠道或虚拟空间交换区。
      </p>
      <div className="px-actions" style={{ marginBottom: 8 }}>
        <button type="button" disabled={!!savingId} onClick={() => void reload()}>
          刷新自动化任务
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!view && !error && <p className="px-muted">正在读取自动化任务…</p>}
      {view && !view.available && (
        <p className="px-muted">当前宿主未启用原生自动化任务服务（dsh-schedule）。</p>
      )}
      {view && view.available && !view.tasks.length && (
        <p className="px-muted">
          暂无原生自动化任务。可在左侧“自动化任务”或对话中创建后在此配置角色与主动汇报。
        </p>
      )}
      {view &&
        view.available &&
        view.tasks.map((task) => {
          const targets = view.targetsByRole[task.roleId] ?? []
          const currentTargetKey = scheduleReportTargetKey(task.reportTarget)
          const hasMatchingRole = activeRoles.some((r) => r.id === task.roleId)
          const archivedRole = !hasMatchingRole ? roles.find((r) => r.id === task.roleId) : undefined
          const hasMatchingTarget =
            currentTargetKey === 'none' || targets.some((t) => t.targetKey === currentTargetKey)
          const busy = savingId === task.id
          const canRebindRole = task.targetKind !== 'session'
          return (
            <div key={task.id} className="px-card" style={{ marginTop: 8 }}>
              <div style={{ fontWeight: 600 }}>
                {task.title}{' '}
                <span className="px-muted" style={{ fontWeight: 400, fontSize: 12 }}>
                  ({STATUS_LABEL[task.status] ?? task.status} ·{' '}
                  {TARGET_KIND_LABEL[task.targetKind] ?? task.targetKind})
                </span>
              </div>
              <div className="px-actions" style={{ marginTop: 8 }}>
                <label>
                  执行角色{' '}
                  <select
                    aria-label={`自动化任务 ${task.title} 执行角色`}
                    value={task.roleId}
                    disabled={busy || !canRebindRole}
                    title={canRebindRole ? '选择新建定时会话使用的角色' : '已有会话目标遵循原会话固定角色'}
                    onChange={(event: ValueChangeEvent) => {
                      const nextRole = event.target.value
                      void save(task, nextRole, { kind: 'none' })
                    }}
                  >
                    {!hasMatchingRole && (
                      <option value={task.roleId} disabled>
                        {archivedRole ? `${archivedRole.name}（已归档）` : `${task.roleId}（不可用）`}
                      </option>
                    )}
                    {activeRoles.map((role) => (
                      <option key={role.id} value={role.id}>
                        {role.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  完成后主动汇报{' '}
                  <select
                    aria-label={`自动化任务 ${task.title} 主动汇报渠道`}
                    value={currentTargetKey}
                    disabled={busy}
                    onChange={(event: ValueChangeEvent) => {
                      const key = event.target.value
                      const matched = targets.find((t) => t.targetKey === key)
                      void save(task, task.roleId, matched ? matched.target : { kind: 'none' })
                    }}
                  >
                    <option value="none">仅保存在本地会话（默认）</option>
                    {!hasMatchingTarget && (
                      <option value={currentTargetKey} disabled>
                        当前汇报目标已失效（请重新选择）
                      </option>
                    )}
                    {targets.map((item) => (
                      <option key={item.targetKey} value={item.targetKey}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {task.lastReportStatus && (
                <div className="px-muted" style={{ fontSize: 12, marginTop: 6 }}>
                  最近汇报：{task.lastReportStatus.ok ? '已送达' : '未送达'} · {task.lastReportStatus.detail}
                </div>
              )}
            </div>
          )
        })}
    </details>
  )
}
