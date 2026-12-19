/**
 * Shared host-context types, tool-wrapper runtime (pause/audit/projection), and settings lifecycle.
 */
import type { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/types'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import { getHostService } from '../../shared/host-contracts'
import type { HostAuthentication } from '../../shared/request-trust'
import { accessPolicy } from './authorization'
import type { BrowserSessions } from './browser'
import type { InputInstances } from './instances'
import {
  askUser,
  ComputerUseRefusal,
  imageContent,
  refusalText,
  summarize,
  TOOL_OUTPUT_SCHEMA,
  type Agent,
  type Capability,
  type ContentBlock,
  type Image,
  type SessionStates,
  type ToolRun,
  type ToolValue
} from './runtime'
import type { ComputerSettings, SettingsStore } from './settings'
import { enforceToolBounds, nativeToolParameters } from './tool-schema'

/** A refusal caused by a user's answer; logged separately from policy denials. */
export class AnswerRefusal extends ComputerUseRefusal {}

export const CLOSED_MESSAGE: Record<Capability, string> = {
  desktop: '桌面应用操作已在「电脑操作」面板关闭，本次调用已中止。',
  browser: '浏览器操作已在「电脑操作」面板关闭，本次调用已中止。',
  confirm: '电脑操作已在「电脑操作」面板关闭，本次调用已中止。',
  vm: '角色专属虚拟空间已在「电脑操作」面板关闭，本次调用已中止。',
  instance: '独立应用输入桥已在「电脑操作」面板关闭，本次调用已中止。'
}

export interface ComputerToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface RegisteredComputerTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (_args: unknown, value: ToolValue) => Array<{ type: 'text'; text: string }>
  }
  execute: (raw: unknown, run: ToolRun) => Promise<ToolValue>
  projectContent: (exec: object, result: { isError?: boolean }) => unknown
}

export type ToolBuilder = (
  capability: Capability,
  definition: ComputerToolDefinition,
  target: (args: Record<string, unknown>) => string,
  detail: readonly string[],
  body: (
    args: Record<string, unknown>,
    run: ToolRun,
    session: { agent: Agent; id: string },
    signal: AbortSignal
  ) => Promise<{ text: string; images: Image[]; target?: string; receipt?: string }>
) => RegisteredComputerTool

export type AskOrRefuse = (
  run: ToolRun,
  signal: AbortSignal,
  subject: string,
  zh: string,
  en: string,
  reason: string,
  ordinary?: boolean
) => Promise<void>

export interface ComputerInjectedHost {
  tools?: {
    register: (definition: RegisteredComputerTool | Record<string, unknown>) => () => void
    guard?: (guard: ToolGuard) => () => void
  }
  browserUse?: {
    readonly providerName?: BrowserUseProviderName | string
    register: (name: BrowserUseProviderName) => () => Promise<void>
  }
  systemPrompt?: {
    section: (definition: {
      name: string
      order: number
      interpolate: boolean
      text: () => string
    }) => () => void
  }
  connection?: HostAuthentication
  webServer?: {
    register: (route: {
      kind: 'exact'
      path: string
      handler: (req: unknown, res: unknown) => Promise<void>
    }) => () => void
  }
  on?: (event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }) => unknown
  effect: (register: () => () => unknown, label: string) => unknown
}

export interface ComputerHostContext {
  get?: (name: string) => unknown
  provide?: (name: string, service: unknown) => unknown
  approval?: unknown
  sessionTitle?: { get?: (session: Agent['session']) => { title?: string } | undefined }
  pxMemoryChannels?: {
    inspect?: (sessionId: string) => { role?: { id?: string; name?: string } } | undefined
  }
  logger?: { warn?: (...args: unknown[]) => void }
  inject: (services: string[], callback: (host: ComputerInjectedHost) => unknown) => unknown
  on: (event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }) => unknown
  effect: (register: () => () => unknown, label: string) => unknown
}

export interface ToolRuntimeDeps {
  pluginName: string
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  observedAgents: Map<string, Agent>
  available: (capability: Capability, current: ComputerSettings) => boolean
}

export function createToolRuntime(deps: ToolRuntimeDeps): {
  askOrRefuse: AskOrRefuse
  tool: ToolBuilder
} {
  const { pluginName, ctx, settings, states, observedAgents, available } = deps
  const projections = new WeakMap<object, ContentBlock[]>()
  const approval = (): unknown => getHostService(ctx, 'approval')

  const sessionOf = (run: ToolRun): { agent: Agent; id: string } => {
    if (!run.agent) {
      throw new ComputerUseRefusal('电脑操作只能在会话中使用')
    }
    observedAgents.set(run.agent.session.id, run.agent)
    return { agent: run.agent, id: run.agent.session.id }
  }

  const askOrRefuse: AskOrRefuse = async (run, signal, subject, zh, en, reason, ordinary = false) => {
    signal.throwIfAborted()
    const policy = accessPolicy(ctx, run.agent)
    if (ordinary && policy === 'full') {
      return
    }
    if (policy === 'never' || policy === 'full') {
      throw new AnswerRefusal(
        ordinary
          ? `${subject}尚未授权，且本会话关闭了确认提示。请用户在「电脑操作 → 应用与网站授权」中允许该应用或网站；需要确认时请切换到可询问的会话权限后重试。未执行，不要反复申请。`
          : `${subject}需要单独确认，但本会话关闭了确认提示。请用户切换到可询问的会话权限后重新申请，或亲自完成这一步。未执行，不要反复申请。`
      )
    }
    const outcome = await askUser(approval(), run, signal, {
      toolName: run.name ?? pluginName,
      reason,
      zh,
      en
    })
    signal.throwIfAborted()
    if (outcome !== 'allowed-once') {
      throw new AnswerRefusal(refusalText(outcome, subject))
    }
  }

  const tool: ToolBuilder = (capability, definition, target, detail, body) => ({
    ...definition,
    parameters: nativeToolParameters(definition.parameters),
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: (_args: unknown, value: ToolValue) => [{ type: 'text', text: value.text }]
    },
    execute: async (raw: unknown, run: ToolRun): Promise<ToolValue> => {
      const args = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      const session = sessionOf(run)
      let label = target(args)
      try {
        if (!available(capability, settings.read())) {
          throw new ComputerUseRefusal(CLOSED_MESSAGE[capability])
        }
        enforceToolBounds(definition.parameters, args)
        const result = await states.track(session.id, capability, run.signal, (signal) =>
          body(args, run, session, signal)
        )
        label = result.target ?? label
        if (result.images.length > 0) {
          const images = await imageContent(ctx, result.images, run.signal)
          projections.set(run, [{ type: 'text', text: result.text }, ...images])
        }
        states.record(session.id, {
          at: Date.now(),
          tool: definition.name,
          target: label,
          detail: summarize(args, detail),
          outcome: 'ok',
          message: result.receipt
        })
        return { text: result.text }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        states.record(session.id, {
          at: Date.now(),
          tool: definition.name,
          target: label,
          detail: summarize(args, detail),
          outcome:
            error instanceof AnswerRefusal
              ? 'rejected'
              : error instanceof ComputerUseRefusal
                ? 'denied'
                : 'error',
          message: message.slice(0, 300)
        })
        throw error
      }
    },
    projectContent: (exec: object, result: { isError?: boolean }) => {
      const blocks = projections.get(exec)
      projections.delete(exec)
      return blocks && !result.isError ? blocks : undefined
    }
  })

  return { askOrRefuse, tool }
}

/** Stop in-flight calls and revoke grants when capability settings change. */
export function bindSettingsLifecycle(deps: {
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  browsers: BrowserSessions
  instances: InputInstances
  observedAgents: Map<string, Agent>
  enabled: (current: ComputerSettings) => boolean
}): void {
  const { ctx, settings, states, browsers, instances, observedAgents, enabled } = deps
  let previous = settings.read()
  settings.subscribe((current) => {
    const before = previous
    previous = current
    if (current.browser !== before.browser || current.headless !== before.headless) {
      const msg =
        current.browser === 'off'
          ? CLOSED_MESSAGE.browser
          : '浏览器模式已在「电脑操作」面板更改，本次调用已中止；如仍需要，请重新发起。'
      states.stop('browser', new ComputerUseRefusal(msg))
      void browsers.closeAll().catch(() => undefined)
    }
    if (current.browser !== before.browser) {
      states.revokeAll((key) => key.startsWith('site|'))
    }
    if (before.desktop && !current.desktop) {
      states.stop('desktop', new ComputerUseRefusal(CLOSED_MESSAGE.desktop))
      states.revokeAll((key) => !key.startsWith('site|'))
      const cuaPrograms = ctx.get?.('cuaPrograms') as
        { release?: (agent: Agent) => Promise<void> } | undefined
      if (typeof cuaPrograms?.release === 'function') {
        for (const agent of observedAgents.values()) {
          void cuaPrograms.release(agent).catch(() => undefined)
        }
      }
    }
    if (before.independentInstances && !current.independentInstances) {
      instances.forget()
      states.stop('instance', new ComputerUseRefusal(CLOSED_MESSAGE.instance))
    }
    if (before.roleVm && !current.roleVm) {
      states.stop('vm', new ComputerUseRefusal(CLOSED_MESSAGE.vm))
    }
    if (!enabled(current)) {
      states.stop('confirm', new ComputerUseRefusal(CLOSED_MESSAGE.confirm))
    }
  })
}

/** Release browser, input-bridge and CUA guard resources when a session closes. */
export function bindSessionLifecycle(deps: {
  ctx: ComputerHostContext
  browsers: BrowserSessions
  instances: InputInstances
  states: SessionStates
  observedAgents: Map<string, Agent>
  onSessionClosed?: (sessionId: string) => void
}): void {
  const { ctx, browsers, instances, states, observedAgents, onSessionClosed } = deps
  ctx.on('agent/created', (payload: unknown) => {
    const agent = (
      payload as {
        agent?: Agent & { ctx?: { effect?: (fn: () => () => Promise<void>, label: string) => void } }
      }
    )?.agent
    agent?.ctx?.effect?.(
      () => async () => {
        const id = agent.session.id
        await browsers.close(id).catch(() => undefined)
        instances.forget(id)
        onSessionClosed?.(id)
        states.forget(id)
        observedAgents.delete(id)
      },
      'computer: session'
    )
  })
}
