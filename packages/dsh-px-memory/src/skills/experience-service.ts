import { ExperienceBank, type ExperienceCaller } from './experience'
import { ExperienceJobs } from './experience-jobs'
import { experienceWindow, experienceSessionModel, type ExperienceParentAgent } from './experience-context'
import { runExperienceTask } from './experience-task'
import { MemoryError, isInternalSession, type MemoryStore } from '../role/store'
import type { HistoryEvent } from '../history/history'
import { awaitSkillDiscovery } from './native-resources'
import { skillDraftContent } from './experience-format'
import { inspectMemorySession } from '../role/session-context'
import { getHostService, inspectHostSession } from '../../../shared/host-contracts'
import {
  BACKTEST_JUDGE_PROMPT_PREFIX,
  BACKTEST_SIMULATION_PROMPT_PREFIX,
  REVIEW_PROMPT_PREFIX,
  buildBacktestCaseResult,
  buildBacktestExecutionSchema,
  buildBacktestJudgeSchema,
  buildCatalogSummary,
  buildDraftPrompt,
  buildDraftSchema,
  buildDraftSourceData,
  buildReviewRecordPayload,
  buildReviewSchema,
  formatDraftViewWithRuns,
  formatExperienceView,
  hashExperienceKey,
  selectBacktestCases,
  validateReviewTaskOutput,
  type AdoptedSkillResult,
  type BacktestExecutionOutput,
  type BacktestJudgeOutput,
  type DraftTaskOutput,
  type ExperienceRequestInput,
  type ReviewTaskOutput,
  type TargetContentSnapshot
} from './experience-schemas'
import type {
  SuggestionView,
  DraftView,
  EvidencePack,
  BacktestRun,
  CatalogView,
  SkillDraft,
  SkillSuggestion
} from 'dsh-mnemon-source-skills/contracts'

export * from './experience-schemas'

interface ExperienceHost {
  sessionController?: {
    inspect?: (id: string) => Promise<{ meta: { cwd?: string }; events: readonly HistoryEvent[] }>
  }
  on: (event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }) => () => void
  get?: (name: string) => unknown
  [key: string]: unknown
}

/** Bounded product workflow over the native Skills source, native Jobs and restricted native children. */
export class ExperienceService {
  private readonly startedAt = Date.now()
  readonly bank: ExperienceBank
  readonly jobs: ExperienceJobs
  constructor(
    private host: unknown,
    private store: MemoryStore,
    root: string,
    home: string,
    agentsHome?: string
  ) {
    this.bank = new ExperienceBank(root, home, store, agentsHome)
    this.jobs = new ExperienceJobs(host, store, this.bank)
  }
  async request(caller: ExperienceCaller, input: unknown): Promise<Record<string, unknown>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new MemoryError('经验操作无效')
    }
    const req = input as ExperienceRequestInput
    if (req.action === 'view') {
      const [overview, suggestions, drafts, runs] = await Promise.all([
        this.bank.read(caller, 'overview'),
        this.bank.read(caller, 'suggestions', { status: ['pending', 'drafting', 'review'] }),
        this.bank.read(caller, 'drafts'),
        this.bank.read(caller, 'runs')
      ])
      return formatExperienceView({
        revision: runs.revision,
        overview: overview.value,
        suggestions: suggestions.value as SkillSuggestion[],
        drafts: drafts.value as SkillDraft[],
        runs: runs.value as BacktestRun[],
        tasks: this.jobs.list(caller),
        startedAt: this.startedAt
      })
    }
    if (req.action === 'status') {
      return this.jobs.status(caller, req.requestId as string)
    }
    if (req.action === 'cancel') {
      await this.jobs.cancel(caller, req.requestId as string)
      return { stopped: true }
    }
    if (
      req.action === 'read' &&
      typeof req.kind === 'string' &&
      ['draft', 'suggestion', 'trajectory'].includes(req.kind)
    ) {
      const result = await this.bank.read(caller, req.kind, { id: req.id })
      if (req.kind !== 'draft') {
        return result
      }
      return { ...result, value: formatDraftViewWithRuns(result.value as DraftView, this.startedAt) }
    }
    if (req.action === 'adopt') {
      const result = await this.bank.adopt(
        caller,
        req.id as string,
        req.revision as string,
        req.share as 'role' | 'project' | 'global'
      )
      // Adoption has succeeded even if the native provider has not discovered the file yet.
      let discovery = 'pending'
      try {
        const roleSkills = getHostService<{ invalidate?: () => void }>(this.host, 'pxRoleSkills')
        roleSkills?.invalidate?.()
        const postDraft = (await this.bank.read(caller, 'draft', { id: req.id })).value as DraftView
        const adopted = result.value as AdoptedSkillResult
        discovery = await awaitSkillDiscovery(this.host, caller, {
          ...adopted.skill,
          content: postDraft.draft.content
        })
      } catch {}
      return { ...result, discovery }
    }
    if (req.action === 'discard') {
      return this.bank.write(caller, 'draft-discard', { id: req.id }, req.revision as string)
    }
    if (req.action === 'dismiss') {
      return this.bank.write(caller, 'suggestion-dismiss', { id: req.id }, req.revision as string)
    }
    if (req.action === 'edit') {
      return this.bank.write(
        caller,
        'draft-update',
        { id: req.id, content: req.content },
        req.revision as string
      )
    }
    if (req.action === 'review') {
      return this.review(caller, req.requestId as string)
    }
    if (req.action === 'draft') {
      return this.draft(caller, req.requestId as string, req.id as string)
    }
    if (req.action === 'backtest') {
      return this.backtest(caller, req.requestId as string, req.id as string)
    }
    throw new MemoryError('不支持的经验操作')
  }
  private assertSourceSessionAllowed(id: string): void {
    const internal = isInternalSession(id)
    if (internal || this.store.read().bindings[id]?.purpose) {
      throw new MemoryError('内部整理记录不作为新的工作经历提炼', 409)
    }
  }
  private assertSourceOwner(caller: ExperienceCaller, id: string, cwd: string): void {
    const current = this.bank.identity(caller)
    const original = this.bank.identity({ ...caller, sessionId: id, project: cwd, roleId: undefined })
    if (current.roleId !== original.roleId || current.project !== original.project) {
      throw new MemoryError('来源不属于当前角色与项目', 403)
    }
  }
  private async source(caller: ExperienceCaller, id = caller.sessionId) {
    this.assertSourceSessionAllowed(id)
    const inspected = await inspectHostSession<HistoryEvent>(this.host, id)
    const cwd = inspected.meta.cwd ?? ''
    this.assertSourceOwner(caller, id, cwd)
    return experienceWindow(inspected.events, id, cwd)
  }
  private scopedHost(parent: ExperienceParentAgent) {
    const host = this.host as ExperienceHost
    return {
      on: host.on.bind(host),
      get: (name: string) => getHostService(parent.ctx, name) ?? getHostService(host, name)
    }
  }
  private async sourceModel(caller: ExperienceCaller, id = caller.sessionId) {
    this.assertSourceSessionAllowed(id)
    const { meta } = await inspectMemorySession(this.host, this.store, id)
    this.assertSourceOwner(caller, id, meta.cwd ?? '')
    return experienceSessionModel(this.host, id)
  }
  private async overviewRevision(caller: ExperienceCaller): Promise<string> {
    return (await this.bank.read(caller, 'overview')).revision
  }
  private prepareJob(caller: ExperienceCaller, requestId: string, parts: unknown[]) {
    const fingerprint = hashExperienceKey(parts)
    return { fingerprint, prior: this.jobs.reuse(caller, requestId, fingerprint) }
  }
  private async review(caller: ExperienceCaller, requestId: string) {
    const { fingerprint, prior } = this.prepareJob(caller, requestId, ['review', caller.sessionId])
    if (prior) {
      return prior
    }
    const window = await this.source(caller)
    const before = await this.bank.read(caller, 'catalog')
    const catalog = buildCatalogSummary(before.value as CatalogView)
    const schema = buildReviewSchema(window.trajectory.steps.map((s) => s.index))
    return this.jobs.start(
      caller,
      requestId,
      fingerprint,
      window.model,
      '整理工作经历',
      async (parent, source, signal, progress) => {
        progress('正在从已结束的轮次提取可复用方法')
        const started = Date.now()
        const result = await runExperienceTask(
          this.scopedHost(parent),
          parent,
          REVIEW_PROMPT_PREFIX + JSON.stringify({ trajectory: window.trajectory, catalog }),
          schema,
          signal
        )
        const value = result.value as ReviewTaskOutput
        validateReviewTaskOutput(value)
        progress('正在保存建议与原始依据')
        return this.bank.appendReview(
          source,
          buildReviewRecordPayload({
            sessionId: caller.sessionId,
            startedAtMs: started,
            trajectory: window.trajectory,
            value
          })
        )
      }
    )
  }
  private async draft(caller: ExperienceCaller, requestId: string, suggestionId: string) {
    const { fingerprint, prior } = this.prepareJob(caller, requestId, ['draft', suggestionId])
    if (prior) {
      return prior
    }
    const detail = (await this.bank.read(caller, 'suggestion', { id: suggestionId })).value as SuggestionView
    if (!detail.hashCurrent) {
      throw new MemoryError('建议依赖的 Skill 已变化，请重新整理或核对后再生成草稿', 409)
    }
    const suggestion = detail.suggestion
    const pack = await this.bank.read(caller, 'evidence-pack', { skill: suggestion.skillName, suggestionId })
    const model = await this.sourceModel(caller, suggestion.sourceSessionId)
    const schema = buildDraftSchema()
    return this.jobs.start(
      caller,
      requestId,
      fingerprint,
      model,
      '生成 Skill 草稿',
      async (parent, pinned, signal, progress) => {
        progress('正在编写带适用条件的 Skill 草稿')
        const value = pack.value as EvidencePack
        const data = buildDraftSourceData(suggestion, value)
        const result = await runExperienceTask(
          this.scopedHost(parent),
          parent,
          buildDraftPrompt(suggestion.skillName, data),
          schema,
          signal
        )
        progress('正在保存草稿，尚未安装')
        const generated = result.value as DraftTaskOutput
        const content = await skillDraftContent(suggestion.skillName, generated, value.skill?.frontmatter)
        return this.bank.write(
          pinned,
          'draft-record',
          {
            content,
            notes: generated.notes,
            changes: generated.changes,
            guidance: generated.guidance,
            skillName: suggestion.skillName,
            suggestionId,
            targetRoot: 'project-dsh'
          },
          pack.revision
        )
      }
    )
  }
  private async backtest(caller: ExperienceCaller, requestId: string, draftId: string) {
    const { fingerprint, prior } = this.prepareJob(caller, requestId, ['backtest', draftId])
    if (prior) {
      return prior
    }
    const draft = ((await this.bank.read(caller, 'draft', { id: draftId })).value as DraftView).draft
    if (draft.status !== 'ready') {
      throw new MemoryError('此草稿已结束，请读取当前 Skill 后再操作', 409)
    }
    if (!draft.suggestionId) {
      throw new MemoryError('此草稿缺少来源建议，不能自动回测', 409)
    }
    const suggestion = (
      (await this.bank.read(caller, 'suggestion', { id: draft.suggestionId })).value as SuggestionView
    ).suggestion
    const pack = (
      await this.bank.read(caller, 'evidence-pack', {
        skill: draft.skillName,
        suggestionId: draft.suggestionId
      })
    ).value as EvidencePack
    const cases = selectBacktestCases(draft, pack)
    const model = await this.sourceModel(caller, suggestion.sourceSessionId)
    const snapshots = await Promise.all([
      this.bank.read(caller, 'target-content', {
        skillName: draft.skillName,
        target: { kind: pack.skill ? 'current' : 'none' }
      }),
      this.bank.read(caller, 'target-content', {
        skillName: draft.skillName,
        target: { kind: 'draft', draftId }
      })
    ])
    if ((snapshots[1].value as TargetContentSnapshot).content !== draft.content) {
      throw new MemoryError('草稿刚被修改，请刷新后再回测', 409)
    }
    return this.jobs.start(
      caller,
      requestId,
      fingerprint,
      model,
      '模拟回测 Skill 草稿',
      async (parent, pinned, signal, progress) => {
        const ids: string[] = []
        for (const snapshot of snapshots) {
          const actual = snapshot.value as TargetContentSnapshot
          const target = actual.target
          const run = (
            await this.bank.write(
              pinned,
              'run-start',
              { skillName: draft.skillName, target, caseIds: cases.map((c) => c.id) },
              await this.overviewRevision(pinned)
            )
          ).value as BacktestRun
          ids.push(run.id)
          try {
            // Link on admission, so failures and interrupted runs remain visible after host restart.
            await this.bank.write(
              pinned,
              'run-link',
              { draftId, runId: run.id },
              await this.overviewRevision(pinned)
            )
            for (const entry of cases) {
              signal.throwIfAborted()
              progress(`${target.kind === 'draft' ? '草稿' : '现行方法'}：模拟 ${entry.title}`)
              const execution = await runExperienceTask(
                this.scopedHost(parent),
                parent,
                BACKTEST_SIMULATION_PROMPT_PREFIX + JSON.stringify({ skill: actual, case: entry }),
                buildBacktestExecutionSchema(),
                signal,
                { fast: true }
              )
              const judge = await runExperienceTask(
                this.scopedHost(parent),
                parent,
                BACKTEST_JUDGE_PROMPT_PREFIX + JSON.stringify({ case: entry, response: execution.value }),
                buildBacktestJudgeSchema(entry.checks.map((c) => c.id)),
                signal,
                { fast: true }
              )
              const caseResult = buildBacktestCaseResult(
                entry,
                execution.value as BacktestExecutionOutput,
                (judge.value as BacktestJudgeOutput).checks
              )
              await this.bank.write(
                pinned,
                'run-progress',
                { id: run.id, result: caseResult },
                await this.overviewRevision(pinned)
              )
            }
            await this.bank.write(
              pinned,
              'run-finish',
              { id: run.id, status: 'completed' },
              await this.overviewRevision(pinned)
            )
          } catch (error) {
            const cleanup = { ...pinned, signal: undefined }
            try {
              await this.bank.write(
                cleanup,
                'run-finish',
                {
                  id: run.id,
                  status: signal.aborted ? 'interrupted' : 'failed',
                  error: error instanceof Error ? error.message : '回测未完成'
                },
                await this.overviewRevision(cleanup)
              )
            } catch {}
            throw error
          }
        }
        return { runIds: ids, simulationOnly: true }
      }
    )
  }
  async dispose() {
    await this.jobs.dispose()
    await this.bank.dispose()
  }
}
