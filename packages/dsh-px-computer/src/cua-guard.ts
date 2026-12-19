/**
 * PX Hard Safety Guard layered on top of official `@deepseek-ai/dsh-cua` (`cua` + `cua_run_code`).
 * Enforces desktop switch, pause state, personal-session audience boundaries, hard process/window/key
 * deny lists, sensitive launch confirmations, and post-execute handle tracking across direct and nested calls.
 */
import type {
  PostToolDecision,
  PreToolDecision,
  ToolExecution,
  ToolExecutionResult,
  ToolGuard,
  ToolGuardDenial
} from '@deepseek-ai/dsh-tools'
import { getHostService } from '../../shared/host-contracts'
import { audienceOf, type SessionChannel } from '../../shared/subject-context'
import {
  AnswerRefusal,
  CLOSED_MESSAGE,
  type AskOrRefuse,
  type ComputerHostContext,
  type ComputerInjectedHost
} from './computer-tool-runtime'
import {
  asRecord,
  blockDecision,
  CuaHandleTracker,
  evaluateCandidateDenial,
  extractKeyInputs,
  filterDiscoveredApps,
  inspectWindowRows,
  nonEmptyString,
  selectorTarget
} from './cua-guard-tracker'
import { deniedKeys, launchDecision, launchFolders } from './policy'
import type { Agent, SessionStates, ToolRun } from './runtime'
import type { SettingsStore } from './settings'

export { CuaHandleTracker, type TrackedCuaHandle } from './cua-guard-tracker'

const CUA_TOOLS = new Set(['cua', 'cua_run_code'])

const LAUNCH_REASON_EN: Record<string, string> = {
  安装软件: 'install software',
  运行新下载的程序: 'run a newly downloaded program',
  运行不在常用程序目录中的程序: 'run a program outside the usual install folders'
}

interface MemoryChannelInspector {
  inspect?: (sessionId: string) => {
    binding?: {
      roleId?: string
      channel?: SessionChannel
    }
  }
}

interface AudiencePolicyService {
  check?: (exec: unknown, binding: { channel: SessionChannel }) => string | undefined
}

interface RoleResourcesService {
  tool?: (agent: unknown, toolName: string) => string | undefined
}

export interface CuaGuardDeps {
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  observedAgents: Map<string, Agent>
  askOrRefuse: AskOrRefuse
  env?: NodeJS.ProcessEnv
}

export interface CuaGuardController {
  readonly guard: ToolGuard
  readonly preExecute: (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
  readonly postExecute: (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>
  ) => Promise<PostToolDecision>
  forgetSession(sessionId: string): void
  counts(): { tracked: number; blocked: number }
  dispose(): void
}

function agentOf(exec: Readonly<ToolExecution>): Agent | undefined {
  const candidate = exec.agent as unknown as Agent | undefined
  return candidate && typeof candidate.session?.id === 'string' ? candidate : undefined
}

export function installCuaGuard(host: ComputerInjectedHost, deps: CuaGuardDeps): CuaGuardController {
  const { ctx, settings, states, observedAgents, askOrRefuse } = deps
  const env = deps.env ?? process.env
  const tracker = new CuaHandleTracker()

  const recordLog = (
    sessionId: string | undefined,
    tool: string,
    target: string,
    outcome: 'denied' | 'rejected',
    message: string
  ): void => {
    if (!sessionId) {
      return
    }
    states.record(sessionId, {
      at: Date.now(),
      tool,
      target,
      detail: '',
      outcome,
      message: message.slice(0, 300)
    })
  }

  const checkSessionAudience = (
    exec: Readonly<ToolExecution>,
    sessionId: string | undefined
  ): string | undefined => {
    if (sessionId) {
      const memory = getHostService<MemoryChannelInspector>(ctx, 'pxMemoryChannels')
      const binding = memory?.inspect?.(sessionId)?.binding
      if (binding?.channel) {
        try {
          const audience = audienceOf({ channel: binding.channel })
          const nonPersonal =
            audience.kind !== 'personal' ||
            binding.channel.provider === 'role-mail' ||
            binding.channel.provider === 'vm-space' ||
            binding.channel.task !== undefined
          if (nonPersonal) {
            const policies = ctx.get?.('pxAudiencePolicies') as AudiencePolicyService | undefined
            const fromPolicy = policies?.check?.(exec, { channel: binding.channel })
            return fromPolicy || '非个人或外部公共渠道会话无权操作宿主机桌面应用'
          }
        } catch {
          return '会话渠道边界无效，已拒绝桌面应用操作'
        }
      }
    }
    const resources = ctx.get?.('pxRoleResources') as RoleResourcesService | undefined
    if (exec.agent && typeof resources?.tool === 'function') {
      const denied = resources.tool(exec.agent, exec.name)
      if (denied) {
        return denied
      }
    }
    return undefined
  }

  const checkHardGuard = (exec: Readonly<ToolExecution>): ToolGuardDenial | undefined => {
    if (!CUA_TOOLS.has(exec.name)) {
      return undefined
    }
    const agent = agentOf(exec)
    const sessionId = agent?.session.id
    if (agent && sessionId) {
      observedAgents.set(sessionId, agent)
    }
    if (!settings.read().desktop) {
      return {
        reason: CLOSED_MESSAGE.desktop,
        info: { name: 'ComputerUseRefusal', code: 'PX_CUA_DISABLED' }
      }
    }
    if (sessionId && states.isPaused(sessionId)) {
      return {
        reason: '用户已在「电脑操作」面板暂停本会话的电脑操作，请等待用户恢复后再继续。',
        info: { name: 'ComputerUseRefusal', code: 'PX_CUA_PAUSED' }
      }
    }
    const audienceDenied = checkSessionAudience(exec, sessionId)
    if (audienceDenied) {
      return {
        reason: audienceDenied,
        info: { name: 'ComputerUseRefusal', code: 'PX_CUA_AUDIENCE_DENIED' }
      }
    }
    if (exec.name !== 'cua') {
      return undefined
    }

    const args = asRecord(exec.arguments)
    const method = typeof args?.method === 'string' ? args.method : ''
    const params = asRecord(args?.params) ?? {}

    const handle = nonEmptyString(params.appHandle)
    if (handle) {
      const tracked = tracker.get(sessionId, handle)
      if (tracked?.deniedReason) {
        return {
          reason: `不能读取或操作受保护的应用或窗口：${tracked.deniedReason}。`,
          info: { name: 'ComputerUseRefusal', code: 'PX_CUA_DENIED_HANDLE', reason: tracked.deniedReason }
        }
      }
    }

    const target = selectorTarget(method, params)
    if (target) {
      const denied = evaluateCandidateDenial([target], target, launchFolders(env))
      if (denied) {
        return {
          reason: `不能选择或查询受保护的程序：${denied}。`,
          info: { name: 'ComputerUseRefusal', code: 'PX_CUA_DENIED_TARGET', reason: denied }
        }
      }
    }

    const keys = extractKeyInputs(params)
    if (keys.length > 0) {
      const keyDenied = deniedKeys(keys)
      if (keyDenied) {
        return {
          reason: keyDenied,
          info: { name: 'ComputerUseRefusal', code: 'PX_CUA_DENIED_KEY', reason: keyDenied }
        }
      }
    }

    return undefined
  }

  const guard: ToolGuard = (exec) => checkHardGuard(exec)

  const preExecute = async (
    exec: ToolExecution,
    next: () => Promise<PreToolDecision>
  ): Promise<PreToolDecision> => {
    if (!CUA_TOOLS.has(exec.name)) {
      return next()
    }
    const agent = agentOf(exec)
    const sessionId = agent?.session.id
    const denied = checkHardGuard(exec)
    if (denied) {
      recordLog(sessionId, exec.name, exec.name, 'denied', denied.reason)
      return { kind: 'deny', reason: denied.reason, ...(denied.info ? { info: denied.info } : {}) }
    }
    if (exec.name === 'cua') {
      const args = asRecord(exec.arguments)
      const method = typeof args?.method === 'string' ? args.method : ''
      const params = asRecord(args?.params) ?? {}
      const target = selectorTarget(method, params)
      if (target) {
        const decision = launchDecision({ name: target, path: target }, launchFolders(env))
        if (decision.kind === 'confirm') {
          if (exec.signal.aborted) {
            return { kind: 'cancel' }
          }
          const run: ToolRun = { callId: exec.callId, name: exec.name, agent, signal: exec.signal }
          try {
            await askOrRefuse(
              run,
              exec.signal,
              `选择或启动「${target}」`,
              `即将${decision.reason}：${target}。允许吗？`,
              `About to ${LAUNCH_REASON_EN[decision.reason] ?? 'run a program'}: ${target}. Allow?`,
              `computer use: cua ${method} ${target}`,
              false
            )
          } catch (error) {
            if (exec.signal.aborted) {
              return { kind: 'cancel' }
            }
            const reason = error instanceof Error ? error.message : String(error)
            recordLog(
              sessionId,
              exec.name,
              target,
              error instanceof AnswerRefusal ? 'rejected' : 'denied',
              reason
            )
            return {
              kind: 'deny',
              reason,
              info: { name: 'ComputerUseRefusal', code: 'PX_CUA_CONFIRM_DENIED' }
            }
          }
        }
      }
    }
    return next()
  }

  const postExecute = async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>
  ): Promise<PostToolDecision> => {
    if (exec.name !== 'cua' || result.isError) {
      return next()
    }
    const sessionId = agentOf(exec)?.session.id
    const args = asRecord(exec.arguments)
    const method = typeof args?.method === 'string' ? args.method : ''
    const params = asRecord(args?.params) ?? {}
    const folders = launchFolders(env)

    if (method === 'getApp') {
      const value = asRecord(result.value)
      const handle = nonEmptyString(value?.appHandle)
      const name = nonEmptyString(value?.name) ?? nonEmptyString(value?.displayName)
      const bundleId = nonEmptyString(value?.bundleId)
      const executablePath = nonEmptyString(value?.executablePath) ?? nonEmptyString(value?.path)
      const selector = nonEmptyString(params.selector)
      const reason = evaluateCandidateDenial([name, bundleId, executablePath, selector], name, folders)
      if (handle) {
        tracker.record(sessionId, handle, {
          appName: executablePath ?? name ?? bundleId ?? selector ?? '',
          title: name,
          deniedReason: reason
        })
      }
      if (reason) {
        recordLog(sessionId, exec.name, name ?? selector ?? 'getApp', 'denied', reason)
        return blockDecision(reason, 'PX_CUA_DENIED_APP')
      }
      return next()
    }

    if (method === 'listWindows') {
      const handle = nonEmptyString(params.appHandle)
      const rows = Array.isArray(result.value) ? result.value : []
      const reason = inspectWindowRows(tracker, sessionId, handle, rows, folders)
      if (reason) {
        recordLog(sessionId, exec.name, handle ?? 'listWindows', 'denied', reason)
        return blockDecision(reason, 'PX_CUA_DENIED_WINDOW')
      }
      return next()
    }

    if (method === 'getState') {
      const value = asRecord(result.value)
      const handle = nonEmptyString(value?.appHandle) ?? nonEmptyString(params.appHandle)
      const rows: unknown[] = Array.isArray(value?.windows) ? [...value.windows] : []
      if (value && (nonEmptyString(value.appName) || nonEmptyString(value.title))) {
        rows.push({ appName: value.appName, title: value.title })
      }
      const reason = inspectWindowRows(tracker, sessionId, handle, rows, folders)
      if (reason) {
        recordLog(sessionId, exec.name, handle ?? 'getState', 'denied', reason)
        return blockDecision(reason, 'PX_CUA_DENIED_WINDOW')
      }
      return next()
    }

    if ((method === 'listApps' || method === 'findApps') && Array.isArray(result.value)) {
      const { allowed, deniedReasons } = filterDiscoveredApps(tracker, sessionId, result.value, folders)
      if (deniedReasons.length > 0) {
        if (method === 'findApps' && allowed.length === 0) {
          recordLog(
            sessionId,
            exec.name,
            nonEmptyString(params.query) ?? 'findApps',
            'denied',
            deniedReasons[0]
          )
          return blockDecision(deniedReasons[0], 'PX_CUA_DENIED_APP')
        }
        const downstream = await next()
        if (downstream.kind === 'block') {
          return downstream
        }
        return {
          kind: 'accept',
          value: allowed,
          ...(downstream.additionalContexts ? { additionalContexts: downstream.additionalContexts } : {})
        }
      }
    }

    return next()
  }

  const disposers: Array<() => void> = []
  if (typeof host.tools?.guard === 'function') {
    disposers.push(host.tools.guard(guard))
  }
  const registerEvent = host.on ? host.on.bind(host) : ctx.on.bind(ctx)
  const offPre = registerEvent(
    'tools/pre-execute',
    (...args: unknown[]) => preExecute(args[0] as ToolExecution, args[1] as () => Promise<PreToolDecision>),
    { prepend: true }
  )
  if (typeof offPre === 'function') {
    disposers.push(offPre as () => void)
  }
  const offPost = registerEvent(
    'tools/post-execute',
    (...args: unknown[]) =>
      postExecute(
        args[0] as ToolExecution,
        args[1] as Readonly<ToolExecutionResult>,
        args[2] as () => Promise<PostToolDecision>
      ),
    { prepend: true }
  )
  if (typeof offPost === 'function') {
    disposers.push(offPost as () => void)
  }

  return {
    guard,
    preExecute,
    postExecute,
    forgetSession: (sessionId) => tracker.forgetSession(sessionId),
    counts: () => tracker.counts(),
    dispose: () => {
      for (const off of disposers.splice(0)) {
        off()
      }
      tracker.clear()
    }
  }
}
