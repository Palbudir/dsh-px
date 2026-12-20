import { useEffect, useMemo, useRef, useState } from 'react'
import { requestJson } from '../../../shared/client-http'
import { cardStyle, controlStyle } from '../../../shared/ui'
import { createDraftRegistry } from '../../../shared/draft-store'
import {
  ExperienceDraftDetail,
  ExperienceStatusAndSuggestions,
  hasExperienceActivity,
  type ExperienceDraftDetailData,
  type ExperienceEvidence,
  type ExperienceEvidenceStep,
  type ExperienceSuggestion,
  type ExperienceView
} from './experience-draft-detail'

interface SuggestionDetailResponse {
  value: {
    suggestion: {
      evidence: Array<{ trajectoryId: string; steps: number[] }>
    }
  }
}

interface TrajectoryDetailResponse {
  value: {
    steps: ExperienceEvidenceStep[]
  }
}

const drafts = createDraftRegistry(64)
const startedNotice = '已开始后台处理，可以继续对话。'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultShareForBaseKey(baseKey?: string): string {
  if (baseKey?.startsWith('custom:')) {
    return 'role'
  }
  if (baseKey?.startsWith('user-dsh:')) {
    return 'global'
  }
  return 'project'
}

/** A short review flow, backed by native Skills records and native background Jobs. */
export function ExperiencePanel({
  sessionId,
  roleId,
  project,
  onAdopted
}: {
  sessionId: string
  roleId: string
  project: string | null
  onAdopted: () => Promise<void>
}): unknown {
  const draft = useMemo(() => {
    let storage
    try {
      storage = sessionStorage
    } catch {
      /* Storage may be unavailable in restricted contexts. */
    }
    return drafts.acquire(
      'px-experience-form:' + sessionId + ':' + roleId,
      { selected: null as ExperienceDraftDetailData | null, body: '' },
      storage,
      (value) =>
        typeof value.body === 'string' &&
        value.body.length <= 16000 &&
        (!value.selected || typeof value.selected.value?.draft?.content === 'string')
    )
  }, [sessionId, roleId])
  const saved = draft?.getSnapshot()
  const [view, setView] = useState<ExperienceView | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [generation, setGeneration] = useState(0)
  const [selected, setSelected] = useState<ExperienceDraftDetailData | null>(saved?.selected ?? null)
  const [body, setBody] = useState(saved?.body ?? '')
  const [share, setShare] = useState(defaultShareForBaseKey(saved?.selected?.value?.draft?.baseKey))
  const [evidence, setEvidence] = useState<ExperienceEvidence | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  const actionEpoch = useRef(0)
  const editEpoch = useRef(0)
  const latest = useRef({ selected, body, busy })
  latest.current = { selected, body, busy }
  const url = `/dsh-px-memory?sessionId=${encodeURIComponent(sessionId)}`
  const call = <T,>(input: unknown, signal?: AbortSignal) =>
    requestJson<T>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'experience', input }),
      signal
    })
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [url])
  useEffect(() => {
    if (!project) {
      return
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let first = true
    const refresh = async () => {
      const epoch = actionEpoch.current
      let again = false
      let pendingView: ExperienceView | undefined
      try {
        const next = await call<ExperienceView>({ action: 'view' }, controller.signal)
        if (controller.signal.aborted || epoch !== actionEpoch.current) {
          return
        }
        pendingView = next
        again = hasExperienceActivity(next)
        const snapshot = latest.current
        const edited = editEpoch.current
        const shouldRefresh =
          first ||
          snapshot.selected?.revision !== next.revision ||
          snapshot.selected?.value.runs.some((runItem) =>
            next.runs.some(
              (current) =>
                current.id === runItem.id &&
                (current.status !== runItem.status || current.awaitingRecovery !== runItem.awaitingRecovery)
            )
          )
        first = false
        // A clean detail follows native progress. Never overwrite typing, a newer selection,
        // or another action that started while this read was in flight.
        if (
          snapshot.selected &&
          !snapshot.busy &&
          snapshot.body === snapshot.selected.value.draft.content &&
          shouldRefresh
        ) {
          const detail = await call<ExperienceDraftDetailData>(
            { action: 'read', kind: 'draft', id: snapshot.selected.value.draft.id },
            controller.signal
          )
          if (
            controller.signal.aborted ||
            epoch !== actionEpoch.current ||
            edited !== editEpoch.current ||
            latest.current.selected !== snapshot.selected ||
            latest.current.body !== snapshot.body ||
            latest.current.busy
          ) {
            return
          }
          if (detail.value.draft.status !== 'ready') {
            setSelected(null)
            setBody('')
            setNotice('此草稿已被处理，列表已刷新。')
          } else {
            setSelected(detail)
            setBody(detail.value.draft.content)
            if (detail.value.draft.content !== snapshot.body) {
              setNotice('草稿已有新版本，请重新审阅内容。')
            }
          }
        }
      } catch (err: unknown) {
        if (!controller.signal.aborted && epoch === actionEpoch.current) {
          setError(errorMessage(err))
        }
      } finally {
        if (!controller.signal.aborted && epoch === actionEpoch.current) {
          // Publish terminal task status together with refreshed detail, so an old
          // revision cannot briefly become actionable between these two reads.
          if (pendingView) {
            setView(pendingView)
          }
          if (again) {
            timer = setTimeout(() => void refresh(), 1000)
          }
        }
      }
    }
    void refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [url, project, generation])
  const dirty = !!selected && body !== selected.value.draft.content
  useEffect(() => {
    if (dirty && selected) {
      draft?.set({
        selected: { revision: selected.revision, value: { draft: selected.value.draft, runs: [] } },
        body
      })
    } else {
      draft?.clear()
    }
  }, [draft, dirty, selected, body])
  const working = hasExperienceActivity(view)
  const disabled = busy || working || dirty || !view
  const run = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted) {
      return
    }
    actionEpoch.current++
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action(signal)
    } catch (err: unknown) {
      if (!signal.aborted) {
        setError(errorMessage(err))
      }
    } finally {
      if (!signal.aborted) {
        actionEpoch.current++
        setBusy(false)
        setGeneration((value) => value + 1)
      }
    }
  }
  const start = (action: string, id?: string) =>
    void run(async (signal) => {
      const requestId = crypto.randomUUID()
      const admitted = await call<{ jobId?: string }>({ action, id, requestId }, signal)
      if (signal.aborted) {
        return
      }
      actionEpoch.current++
      setView(
        (current) =>
          current && {
            ...current,
            tasks: [
              {
                requestId,
                jobId: admitted.jobId,
                phase: 'starting',
                startedAt: Date.now(),
                progress:
                  action === 'review'
                    ? '整理工作经历'
                    : action === 'draft'
                      ? '生成 Skill 草稿'
                      : '模拟回测 Skill 草稿'
              },
              ...current.tasks.filter((task) => task.requestId !== requestId)
            ]
          }
      )
      setSelected(null)
      setEvidence(null)
      setNotice(startedNotice)
    })
  const readDraft = (id: string) =>
    void run(async (signal) => {
      const next = await call<ExperienceDraftDetailData>({ action: 'read', kind: 'draft', id }, signal)
      if (signal.aborted) {
        return
      }
      setSelected(next)
      setBody(next.value.draft.content)
      setShare(defaultShareForBaseKey(next.value.draft.baseKey))
      setEvidence(null)
    })
  const inspectSuggestion = (suggestion: ExperienceSuggestion) =>
    void run(async (signal) => {
      const detail = await call<SuggestionDetailResponse>(
        { action: 'read', kind: 'suggestion', id: suggestion.id },
        signal
      )
      const references = await Promise.all(
        detail.value.suggestion.evidence.slice(0, 3).map(async (ref) => {
          const result = await call<TrajectoryDetailResponse>(
            { action: 'read', kind: 'trajectory', id: ref.trajectoryId },
            signal
          )
          return result.value.steps.filter((step) => ref.steps.includes(step.index))
        })
      )
      if (!signal.aborted) {
        setEvidence({ summary: suggestion.rationale, steps: references.flat() })
      }
    })
  if (!project) {
    return <p className="px-muted">选择项目后，可将工作经历整理为 Skill。</p>
  }
  return (
    <section style={cardStyle} aria-label="从经历改进 Skills">
      <div className="px-actions">
        <strong>从经历改进 Skills</strong>
        <button style={controlStyle} disabled={disabled} onClick={() => start('review')}>
          整理本次经历
        </button>
        <button
          style={controlStyle}
          disabled={busy || dirty}
          onClick={() => {
            actionEpoch.current++
            setError('')
            setGeneration((value) => value + 1)
          }}
        >
          刷新
        </button>
      </div>
      <p className="px-muted">
        从已结束的轮次提炼方法，候选仅此角色在本项目可见。使用来源模型的较低推理档（若支持）；由你采纳后才写入共享
        Skill。
      </p>
      {error && <p role="alert">{error}</p>}
      {notice && (notice !== startedNotice || working) && <p role="status">{notice}</p>}
      <ExperienceStatusAndSuggestions
        view={view}
        working={working}
        busy={busy}
        dirty={dirty}
        disabled={disabled}
        evidence={evidence}
        onCancelTask={(requestId) =>
          void run(async (signal) => {
            await call({ action: 'cancel', requestId }, signal)
          })
        }
        onStartDraft={(suggestionId) => start('draft', suggestionId)}
        onInspectSuggestion={inspectSuggestion}
        onDismissSuggestion={(suggestionId, revision) =>
          void run(async (signal) => {
            await call({ action: 'dismiss', id: suggestionId, revision }, signal)
          })
        }
        onReadDraft={readDraft}
      />
      {selected && (
        <ExperienceDraftDetail
          selected={selected}
          body={body}
          share={share}
          dirty={dirty}
          busy={busy}
          working={working}
          disabled={disabled}
          hasDraft={!!draft}
          onBodyChange={(value) => {
            editEpoch.current++
            setBody(value)
          }}
          onShareChange={setShare}
          onSave={() =>
            void run(async (signal) => {
              await call(
                {
                  action: 'edit',
                  id: selected.value.draft.id,
                  revision: selected.revision,
                  content: body
                },
                signal
              )
              const next = await call<ExperienceDraftDetailData>(
                { action: 'read', kind: 'draft', id: selected.value.draft.id },
                signal
              )
              if (!signal.aborted) {
                setSelected(next)
                setBody(next.value.draft.content)
              }
            })
          }
          onBacktest={() => start('backtest', selected.value.draft.id)}
          onUndo={() => {
            editEpoch.current++
            setBody(selected.value.draft.content)
          }}
          onAdopt={() =>
            void run(async (signal) => {
              const result = await call<{ discovery?: string }>(
                { action: 'adopt', id: selected.value.draft.id, revision: selected.revision, share },
                signal
              )
              if (signal.aborted) {
                return
              }
              setSelected(null)
              setNotice(
                result.discovery === 'ready'
                  ? share === 'role'
                    ? '已采纳为角色私有 Skill，原生 Skills 已发现新内容。'
                    : '已采纳，原生 Skills 已发现新内容。'
                  : share === 'role'
                    ? '已写入角色私有 Skill，原生列表尚未确认更新，请稍后刷新。'
                    : '已写入共享 Skill，原生列表尚未确认更新，请稍后刷新。'
              )
              await onAdopted()
            })
          }
          onDiscard={() =>
            void run(async (signal) => {
              await call(
                { action: 'discard', id: selected.value.draft.id, revision: selected.revision },
                signal
              )
              if (!signal.aborted) {
                setSelected(null)
              }
            })
          }
        />
      )}
    </section>
  )
}
