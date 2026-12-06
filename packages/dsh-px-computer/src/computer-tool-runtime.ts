/**
 * Shared host-context types, tool-wrapper runtime (pause/audit/projection), and settings lifecycle.
 */
import type { HostAuthentication } from '../../shared/request-trust'
import { accessPolicy } from './authorization'
import type { BrowserSessions } from './browser'
import { driverSession, type DesktopDriver } from './desktop'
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
  vm: '角色专属虚拟空间已在「电脑操作」面板关闭，本次调用已中止。'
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
  tools?: { register: (definition: RegisteredComputerTool | Record<string, unknown>) => () => void }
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

const errorField = (error: unknown, key: 'code' | 'nativeDetail'): unknown =>
  typeof error === 'object' && error !== null && key in error
    ? (error as Record<string, unknown>)[key]
    : undefined

export interface ToolRuntimeDeps {
  pluginName: string
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  observedAgents: Map<string, Agent>
  snapshots: Map<string, Map<string, string>>
  cursors: Set<string>
  available: (capability: Capability, current: ComputerSettings) => boolean
}

export function createToolRuntime(deps: ToolRuntimeDeps): {
  askOrRefuse: AskOrRefuse
  tool: ToolBuilder
} {
  const { pluginName, ctx, settings, states, observedAgents, snapshots, cursors, available } = deps
  const projections = new WeakMap<object, ContentBlock[]>()
  const approval = (): unknown => ctx.get?.('approval') ?? ctx.approval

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
          ? `${subject}尚未授权，且本会话关闭了确认提示。请用户在「电脑操作 → 应用与网站授权」中允许该应用或网站；前台窗口需切换到可询问的会话权限后重试。未执行，不要反复申请。`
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
        const endedCode = String(errorField(error, 'code'))
        if (
          capability === 'desktop' &&
          ['driver_session_ended', 'driver_unexpected_foreground'].includes(endedCode)
        ) {
          states.pause(session.id)
          snapshots.delete(session.id)
          cursors.delete(driverSession(session.id))
          ctx.logger?.warn?.('dsh-px-computer: session ended: %s', errorField(error, 'nativeDetail'))
        }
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
  settings: SettingsStore
  states: SessionStates
  driver: DesktopDriver
  browsers: BrowserSessions
  instances: InputInstances
  enabled: (current: ComputerSettings) => boolean
}): void {
  const { settings, states, driver, browsers, instances, enabled } = deps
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
    const desktopChanged =
      (before.desktop && !current.desktop) ||
      before.desktopForeground !== current.desktopForeground ||
      before.independentInstances !== current.independentInstances
    if (desktopChanged) {
      states.clearForeground()
      driver.foreground.reset()
      instances.forget()
      states.stop(
        'desktop',
        new ComputerUseRefusal(
          current.desktop ? '桌面操作模式已更改，本次调用已停止。' : CLOSED_MESSAGE.desktop
        )
      )
    }
    if (before.desktop && !current.desktop) {
      states.revokeAll((key) => !key.startsWith('site|'))
    }
    if (before.roleVm && !current.roleVm) {
      states.stop('vm', new ComputerUseRefusal(CLOSED_MESSAGE.vm))
    }
    if (!enabled(current)) {
      states.stop('confirm', new ComputerUseRefusal(CLOSED_MESSAGE.confirm))
    }
    if (!current.desktop) {
      void driver.close().catch(() => undefined)
    }
  })
}

/** Release browser, driver and foreground resources when a session closes or a turn ends. */
export function bindSessionLifecycle(deps: {
  ctx: ComputerHostContext
  driver: DesktopDriver
  browsers: BrowserSessions
  instances: InputInstances
  states: SessionStates
  snapshots: Map<string, Map<string, string>>
  cursors: Set<string>
  observedAgents: Map<string, Agent>
}): void {
  const { ctx, driver, browsers, instances, states, snapshots, cursors, observedAgents } = deps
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
        const label = driverSession(id)
        if (cursors.delete(label) && driver.loaded) {
          await driver
            .call('end_session', { session: label }, AbortSignal.timeout(5000), id)
            .catch(() => undefined)
        }
        await driver.releaseSession(id).catch(() => undefined)
        snapshots.delete(id)
        instances.forget(id)
        states.forget(id)
        observedAgents.delete(id)
      },
      'computer: session'
    )
  })
  ctx.on('agent/turn-stopping', (payload: unknown) => {
    const agentId = (payload as { agent?: { id?: string } })?.agent?.id
    if (agentId) {
      driver.foreground.cancelOwner(agentId)
    }
  })
  ctx.on('session/event', (session: unknown, event: unknown) => {
    const id = (session as { id?: string })?.id
    if ((event as { type?: string })?.type === 'turn/end' && id) {
      driver.foreground.cancelOwner(id)
    }
  })
}
