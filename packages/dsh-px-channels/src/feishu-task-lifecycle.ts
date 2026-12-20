import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionChannel } from '../../shared/subject-context'
import { inspectHostSession, isHostSessionNotFoundError } from '../../shared/host-contracts'
import type { ChannelInbox, PendingChannelMessage } from './core/channel-inbox'
import type { NativeChannelAdmission } from './core/channel-admission'
import { nativeModelSelection } from './core/native-model-selection'
import { stopNativeTaskActors } from './core/native-task-stop'
import { installChannelTaskAudience } from './channel-task-audience'
import { ChannelError, type ChannelAccount, type ChannelProvider } from './channel-settings'
import { providerDisplayName, type OfficialImService } from './core/official-im'
import { resolveOfficialImFormattedBlocks } from './core/official-im-media'

type AgentContext = Parameters<typeof import('@deepseek-ai/dsh-agent').installModelSelection>[0] & {
  effect(fn: () => unknown, label: string): void
}
export const taskHash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
export interface TaskHostContext {
  get?: (key: string) => unknown
  [key: string]: unknown
}
export const getTaskService = <T>(ctx: TaskHostContext, key: string): T =>
  (ctx.get ? ctx.get(key) : ctx[key]) as T
export const taskServiceOf =
  (ctx: TaskHostContext) =>
  <T>(key: string): T =>
    (ctx.get ? ctx.get(key) : ctx[key]) as T

export type TaskReceipt = NonNullable<ReturnType<ChannelInbox['receipt']>>
export interface TaskRequest {
  id: string
  receipt: TaskReceipt
  text: string
}
export type DeliverTaskReplyFn = (
  inbox: ChannelInbox,
  origin: { id: string; receipt: TaskReceipt },
  sessionId: string,
  key: string,
  text: string,
  signal: AbortSignal
) => Promise<unknown>
export interface TaskBindingRow {
  sessionId: string
  roleId: string
  channel: SessionChannel
}
export interface TaskMemoryService {
  inspect(sessionId?: string): { binding?: { roleId: string; channel?: SessionChannel } } | undefined
  bind(sessionId: string, roleId: string, channel: SessionChannel, parentId?: string): void
  channelBindings(accountId: string, provider: string): TaskBindingRow[]
}
export interface TaskAgentHandle {
  agent: Agent
  dispose(): Promise<void>
}
export interface TaskSessionsService extends Pick<SessionStore, 'flush'> {
  get(id: string): Parameters<SessionStore['flush']>[0] | undefined
}
export interface TaskAgentsService {
  get(id: string): Agent | undefined
  list(): Agent[]
  isOwnedBy?(sessionId: string, candidate: Agent): boolean
  withoutInitiator<T>(fn: () => Promise<T>): Promise<T>
  resume(options: Record<string, unknown>): Promise<TaskAgentHandle>
  create(options: Record<string, unknown>): Promise<TaskAgentHandle>
}
export interface TaskLifecycleDeps {
  host: TaskHostContext
  account: ChannelAccount
  inbox: ChannelInbox
  handles: Map<string, TaskAgentHandle>
  actors: Map<string, Agent>
  opening: Map<string, Promise<Agent>>
  creation: Map<string, AbortController>
  stoppingRoots: Set<string>
  outputControllers: Map<string, AbortController>
  prepared: Map<string, PendingChannelMessage>
  stopping: Map<string, number>
  sends: Map<string, Promise<void>>
  errors: Map<string, string>
  stop: AbortController
  isReceptionPaused: () => boolean
  memory: () => TaskMemoryService
  authorized: (
    row: Pick<PendingChannelMessage, 'recipient'> & { event: { actorId: string; conversationId: string } }
  ) => boolean
  rootSource: (id: string) => { id: string; receipt: TaskReceipt } | undefined
  owns: (agent: unknown, ignorePause?: boolean) => boolean
  created: (agent: Agent) => void
  recoverOutputs: (sessionId: string, throughSeq?: number) => Promise<void>
}

export function matchesTaskInput(
  memory: TaskMemoryService,
  provider: ChannelProvider,
  accountId: string,
  agent: Agent,
  row: PendingChannelMessage
): boolean {
  const binding = memory.inspect(agent.id)?.binding
  const channel = binding?.channel
  return (
    agent.id === row.recipient.executionSessionId &&
    binding?.roleId === row.recipient.roleId &&
    channel?.provider === provider &&
    channel.accountId === accountId &&
    channel.conversationId === row.event.conversationId &&
    channel.task?.rootSessionId === agent.id &&
    channel.task.requesterId === row.event.actorId
  )
}

export async function prepareTaskInput(
  deps: TaskLifecycleDeps,
  row: PendingChannelMessage,
  signal: AbortSignal
): Promise<NativeChannelAdmission> {
  if (deps.isReceptionPaused() || !deps.authorized(row)) {
    throw new ChannelError('任务授权已撤销或接收已停止', 403)
  }
  const id = row.recipient.executionSessionId
  if (!id) {
    throw new ChannelError('任务缺少原生接收会话')
  }
  let pending = deps.opening.get(id)
  if (!pending) {
    const controller = new AbortController()
    deps.creation.set(id, controller)
    pending = openTaskSession(
      deps,
      row,
      AbortSignal.any([signal, deps.stop.signal, controller.signal])
    ).finally(() => {
      deps.opening.delete(id)
      deps.creation.delete(id)
    })
    deps.opening.set(id, pending)
  }
  const agent = await pending
  return {
    agent,
    steer: !!deps.rootSource(id) && deps.rootSource(id)!.id !== row.id,
    sessions: taskServiceOf(deps.host)<Pick<SessionStore, 'flush'>>('sessions'),
    resolveContent: (item, sig) =>
      resolveOfficialImFormattedBlocks(
        taskServiceOf(deps.host)<OfficialImService | undefined>('im'),
        item.event.reply,
        item.event.text,
        sig
      ),
    validate: () =>
      !deps.isReceptionPaused() &&
      deps.authorized(row) &&
      deps.owns(agent) &&
      matchesTaskInput(deps.memory(), deps.account.provider, deps.account.accountId, agent, row)
  }
}

export async function openTaskSession(
  deps: TaskLifecycleDeps,
  row: PendingChannelMessage,
  signal: AbortSignal
): Promise<Agent> {
  const svc = taskServiceOf(deps.host)
  const id = row.recipient.executionSessionId!
  const agents = svc<TaskAgentsService>('agents')
  const memory = deps.memory()
  deps.prepared.set(id, row)
  if (deps.inbox.outputScan(id).paused) {
    await deps.recoverOutputs(id)
    signal.throwIfAborted()
    deps.inbox.resumeOutputs(id)
    deps.outputControllers.set(id, new AbortController())
  }
  if (!deps.outputControllers.has(id)) {
    deps.outputControllers.set(id, new AbortController())
  }
  const live = agents.get(id)
  if (live) {
    if (
      !deps.owns(live) ||
      !matchesTaskInput(memory, deps.account.provider, deps.account.accountId, live, row)
    ) {
      throw new ChannelError('已有任务会话归属不同', 409)
    }
    deps.created(live)
    return live
  }
  const chatWorkspace = join(
    deps.account.workspace,
    deps.account.provider,
    taskHash([deps.account.accountId, deps.account.fingerprint, row.event.conversationId])
  )
  const cwd = join(chatWorkspace, 'tasks', id)
  const channel: SessionChannel = {
    provider: deps.account.provider,
    accountId: deps.account.accountId,
    conversationId: row.event.conversationId,
    access: 'public',
    publicInstructions: deps.account.publicInstructions,
    workspace: chatWorkspace,
    task: { requesterId: row.event.actorId, rootSessionId: id }
  }
  let existing: { meta: { cwd?: string } } | undefined
  try {
    existing = await inspectHostSession(deps.host, id, signal)
  } catch (error: unknown) {
    if (!isHostSessionNotFoundError(error)) {
      throw error
    }
  }
  if (existing && resolve(existing.meta.cwd ?? '') !== resolve(cwd)) {
    throw new ChannelError('原任务工作区归属不同', 409)
  }
  memory.bind(id, row.recipient.roleId, channel)
  mkdirSync(cwd, { recursive: true })
  const presets = svc<{ defaultId: string; mount(ctx: AgentContext, id: string): Promise<void> }>(
    'agentPresets'
  )
  const route = svc<{ currentSelection(): ModelSelection | undefined }>(
    'agentDefaultModel'
  ).currentSelection()
  if (!route?.provider || !route?.model) {
    throw new ChannelError('请先选择原生默认模型', 409)
  }
  const effectiveRoute = nativeModelSelection(deps.host, id, route).current ?? route
  const setup = async (ctx: AgentContext, agent: Agent) => {
    const projections = svc<{ stateOf(session: unknown, name: string): unknown }>('sessionProjections')
    const recorded = existing ? projections.stateOf(agent.session, 'agentPreset') : presets.defaultId
    if (typeof recorded !== 'string' || !recorded) {
      throw new ChannelError('原任务的预设无法确认，未替换成默认预设', 409)
    }
    await presets.mount(ctx, recorded)
    const { installModelSelection } = await import('@deepseek-ai/dsh-agent')
    ctx.effect(() => installModelSelection(ctx), 'channels: task model selection')
    installChannelTaskAudience(ctx, agent)
    return {
      commit: () => {
        signal.throwIfAborted()
        if (!deps.authorized(row)) {
          throw new ChannelError('任务授权已变化', 403)
        }
      }
    }
  }
  const handle = await agents.withoutInitiator(() =>
    existing
      ? agents.resume({ resumeSessionId: id, agentOptions: effectiveRoute, signal, setup })
      : agents.create({
          sessionId: id,
          meta: { cwd, agentPreset: presets.defaultId },
          agentOptions: effectiveRoute,
          signal,
          setup
        })
  )
  deps.handles.set(id, handle)
  signal.throwIfAborted()
  memory.bind(id, row.recipient.roleId, channel)
  deps.created(handle.agent)
  // Native ordinary sessions can own a cwd without a Workspace row. Keep file isolation
  // without creating a sidebar workspace for every task; native title generation remains available.
  return handle.agent
}

export async function stopFeishuTask(deps: TaskLifecycleDeps, taskId: string): Promise<void> {
  if (!deps.rootSource(taskId) && !deps.prepared.has(taskId)) {
    throw new ChannelError('任务不存在', 404)
  }
  deps.stoppingRoots.add(taskId)
  if (!deps.outputControllers.has(taskId)) {
    deps.outputControllers.set(taskId, new AbortController())
  }
  deps.outputControllers.get(taskId)!.abort(Error('任务交付已停止'))
  deps.inbox.pauseOutputs(taskId)
  deps.inbox.cancelTarget(taskId)
  deps.inbox.cancelQueuedReplies(taskId)
  deps.creation.get(taskId)?.abort(Error('任务已停止'))
  try {
    await deps.opening.get(taskId)?.catch(() => undefined)
    const svc = taskServiceOf(deps.host)
    const agents = svc<TaskAgentsService>('agents')
    // Restore native state for cancellation only. The task pre-step fence blocks any restored wake.
    if (deps.rootSource(taskId) && !agents.get(taskId)) {
      const controller = svc<{
        resolveAgent(id: string): Promise<{ error?: { message: string }; agent: Agent }>
      }>('sessionController')
      const restored = await controller.resolveAgent(taskId)
      if (restored.error) {
        throw new ChannelError('无法载入原任务以确认停止：' + restored.error.message, 409)
      }
      deps.created(restored.agent)
    }
    const actors = [...deps.actors.values()].filter(
      (agent) =>
        agents.get(agent.id) === agent &&
        deps.memory().inspect(agent.id)?.binding?.channel?.task?.rootSessionId === taskId
    )
    await stopNativeTaskActors(deps.host, actors, deps.stopping)
    await deps.sends.get(taskId)?.catch(() => undefined)
    const sessions = svc<TaskSessionsService>('sessions')
    const persistence = svc<{ flush(): Promise<void> }>('sessionPersistence')
    for (const agent of actors) {
      if (sessions.get(agent.id) === agent.session) {
        if (!(await sessions.flush(agent.session))) {
          throw new ChannelError('原生停止记录未确认保存', 503)
        }
      } else {
        // Drained continuable teammates may already have detached their live Session.
        // Flush native persistence; do not resurrect a stopped member just to flush it.
        await persistence.flush()
      }
    }
    await deps.recoverOutputs(taskId)
    deps.errors.delete('stop:' + taskId)
  } catch (error) {
    deps.errors.set('stop:' + taskId, error instanceof Error ? error.message : String(error))
    throw error
  } finally {
    deps.stoppingRoots.delete(taskId)
  }
}

export async function prepareFeishuTaskStep(
  deps: TaskLifecycleDeps,
  agent: Agent,
  messages: Array<{ source?: { kind?: string } }>
): Promise<boolean> {
  const rootId = deps.memory().inspect(agent.id)?.binding?.channel?.task?.rootSessionId
  if (!rootId || deps.stoppingRoots.has(rootId) || !deps.owns(agent, true)) {
    return false
  }
  if (deps.inbox.outputScan(rootId).paused || deps.outputControllers.get(rootId)?.signal.aborted) {
    if (
      agent.id !== rootId ||
      !messages.some((message) => ['user', 'user-rpc'].includes(message.source?.kind ?? ''))
    ) {
      return false
    }
    await deps.recoverOutputs(rootId)
    if (deps.stoppingRoots.has(rootId) || !deps.owns(agent, true)) {
      return false
    }
    deps.inbox.resumeOutputs(rootId)
    deps.outputControllers.set(rootId, new AbortController())
  }
  return deps.owns(agent)
}

export function collectTaskRoutingBusy(deps: TaskLifecycleDeps, conversationId: string): string[] {
  const reasons: string[] = []
  for (const [id] of deps.opening) {
    if (deps.prepared.get(id)?.event.conversationId === conversationId) {
      reasons.push('任务正在创建')
    }
  }
  for (const agent of deps.actors.values()) {
    if (deps.memory().inspect(agent.id)?.binding?.channel?.conversationId !== conversationId) {
      continue
    }
    if (agent.status === 'running') {
      reasons.push('任务或团队成员正在执行')
    }
    if (deps.sends.has(agent.id)) {
      reasons.push('任务结果正在交付')
    }
    try {
      const jobs = taskServiceOf(agent.ctx as unknown as TaskHostContext)<
        { list(id: string): Array<{ owner: string; status: string }> } | undefined
      >('jobs')
      if (
        jobs
          ?.list(agent.id)
          .some((job) => job.owner === agent.id && ['running', 'stopping'].includes(job.status))
      ) {
        reasons.push('后台作业尚未结束')
      }
    } catch {
      reasons.push('后台作业状态尚未确认')
    }
  }
  return [...new Set(reasons)]
}

export function submitFeishuTask(
  deps: TaskLifecycleDeps & { leaseActive: () => boolean; scheduleDispatch: () => void },
  origin: TaskRequest,
  options: { action: 'start' | 'continue'; taskId?: string }
) {
  const row = {
    event: { ...origin.receipt.source, text: origin.text },
    recipient: origin.receipt.recipient
  }
  if (deps.isReceptionPaused() || !deps.leaseActive() || !deps.authorized(row)) {
    throw new ChannelError(
      `此${providerDisplayName(deps.account.provider)}成员没有当前任务权限或渠道已停止接收`,
      403
    )
  }
  const rootId =
    options.action === 'continue' ? options.taskId : 'px-channel-task-' + taskHash([origin.id, row.recipient])
  if (!rootId) {
    throw new ChannelError('继续任务需要任务编号')
  }
  if (deps.stoppingRoots.has(rootId)) {
    throw new ChannelError('此任务正在停止，请稍后再继续', 409)
  }
  if (options.action === 'continue') {
    const first = deps.rootSource(rootId)
    if (
      !first ||
      first.receipt.source.actorId !== row.event.actorId ||
      first.receipt.source.conversationId !== row.event.conversationId ||
      first.receipt.recipient.roleId !== row.recipient.roleId ||
      first.receipt.recipient.routeRevision !== row.recipient.routeRevision
    ) {
      throw new ChannelError('该任务不属于当前成员、聊天或角色', 403)
    }
  }
  const accepted = deps.inbox.accept(row.event, { ...row.recipient, executionSessionId: rootId })
  if (accepted.recipient.executionSessionId !== rootId) {
    throw new ChannelError('这条原始消息已交给另一任务，未重复受理', 409)
  }
  if (!accepted.duplicate && deps.outputControllers.get(rootId)?.signal.aborted) {
    deps.outputControllers.set(rootId, new AbortController())
  }
  deps.scheduleDispatch()
  const receipt = deps.inbox.receipt(accepted.id)!
  return {
    taskId: rootId,
    admission: receipt.phase,
    duplicate: accepted.duplicate,
    note: '原生任务已受理或排队，不表示执行完成；结果交付到任务原始消息。'
  }
}
