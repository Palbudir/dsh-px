import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  SkillCandidate,
  SkillDefinition,
  SkillProvider,
  SkillProviderControl
} from '@deepseek-ai/dsh-skill'
import { AudiencePolicies } from '../packages/shared/audience-policy'
import { findRepoRoot } from './types'

export interface RigHistoryEvent {
  seq: number
  time?: number
  type: string
  ignorable?: boolean | undefined
  surfaceOp?: unknown
  data?: unknown
}

interface BuiltPluginModule {
  apply: (ctx: unknown, config?: Record<string, unknown>) => Promise<void> | void
}

async function loadBuiltPlugin(packageName: string): Promise<BuiltPluginModule> {
  const root = findRepoRoot(dirname(fileURLToPath(import.meta.url)))
  const built = join(root, 'packages', packageName, 'lib', 'index.js')
  if (!existsSync(built)) {
    throw new Error(`${packageName} plugin artifact not built; run npm run build:plugins first`)
  }
  return (await import(pathToFileURL(built).href)) as BuiltPluginModule
}

export interface RigToolSpec {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  output?: unknown
  pxSubjectPolicyVersion?: number
  execute: (args: unknown, exec: RigToolExec) => Promise<unknown> | unknown
}

export interface RigToolExec {
  name: string
  arguments?: unknown
  agent?: RigAgent
  signal: AbortSignal
}

export interface RigSession {
  id: string
  header: { id: string; cwd?: string; parentSession?: string; origin?: string }
  inheritedEventCount?: number
  events: RigHistoryEvent[]
  snapshotEvents: (offset?: number) => RigHistoryEvent[]
}

export interface RigAgent {
  id: string
  session: RigSession
  ctx: {
    get: (name: string) => unknown
    tools?: {
      restrict: (policy: { allow?: readonly string[]; deny?: readonly string[] }) => () => void
      guard: (fn: (exec: RigToolExec) => string | undefined | void) => () => void
    }
    inject: (
      deps: string[],
      cb: (scoped: unknown) => unknown
    ) => {
      dispose: () => Promise<void> | void
      await: () => Promise<void>
    }
    on: (
      event: string,
      listener: (...args: unknown[]) => unknown,
      options?: { prepend?: boolean }
    ) => () => void
    effect: (fn: () => unknown, label?: string) => () => Promise<void>
  }
}

interface RouteEntry {
  kind: string
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
}

interface PromptEntry {
  name: string
  order: number
  complete?: boolean
  interpolate?: boolean
  text: string | ((ctx: { agent?: RigAgent }) => string)
}

interface AgentSkillSlot {
  provider: SkillProvider
  control: SkillProviderControl
  controller: AbortController
  invalidations: number
}

interface PendingInject {
  deps: string[]
  callback: (host: unknown) => unknown
  disposed: boolean
  ran: boolean
  resolve: () => void
  cleanup: Array<() => Promise<void> | void>
}

export interface AssembledPrompt {
  sections: Array<{ name: string; order: number; text: string }>
  contexts: Array<{ name: string; order: number; text: string }>
  tools: Array<{ name: string; description?: string }>
  text: string
}

export interface RigHttpResponse {
  status: number
  headers: Record<string, string>
  text: string
  json: unknown
}

const FIXTURE_TOKEN = 'fixture-dev-harness-token-0001'

function isGenerator(value: unknown): value is Generator<unknown, void, unknown> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { next?: unknown }).next === 'function' &&
    typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'
  )
}

function asCleanup(value: unknown): (() => Promise<void> | void) | undefined {
  if (typeof value === 'function') {
    return value as () => Promise<void> | void
  }
  if (value && typeof value === 'object' && typeof (value as { dispose?: unknown }).dispose === 'function') {
    return () => (value as { dispose: () => Promise<void> | void }).dispose()
  }
  return undefined
}

export class DevHostRig {
  readonly home: string
  private readonly previousDshHome: string | undefined
  private readonly services = new Map<string, unknown>()
  private readonly cleanups: Array<{ label: string; fn: () => Promise<void> | void }> = []
  private readonly pendingInjects: PendingInject[] = []
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  private readonly routes = new Map<string, RouteEntry>()
  private readonly toolMap = new Map<string, RigToolSpec>()
  private readonly toolGuards: Array<(exec: RigToolExec) => string | undefined> = []
  private readonly promptSections: PromptEntry[] = []
  private readonly promptContexts: PromptEntry[] = []
  private readonly sessionsMap = new Map<string, RigSession>()
  private readonly agentsMap = new Map<string, RigAgent>()
  private readonly agentSkills = new Map<string, AgentSkillSlot[]>()
  private readonly agentRestrictions = new Map<
    string,
    Array<{ allow?: readonly string[]; deny?: readonly string[] }>
  >()
  private readonly agentGuards = new Map<string, Array<(exec: RigToolExec) => string | undefined | void>>()
  private readonly turnNumbers = new Map<string, number>()
  private readonly configEntry = {
    entry: {
      options: {
        id: 'dsh-px-channel-settings',
        disabled: false,
        config: {} as Record<string, unknown>
      }
    }
  }
  readonly warnings: string[] = []
  readonly ctx: unknown
  private disposed = false

  constructor(home: string) {
    this.home = home
    mkdirSync(home, { recursive: true })
    this.previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    this.ctx = this.createProxy()
    this.installBuiltInServices()
  }

  private createProxy(): unknown {
    const core: Record<string, unknown> = {
      root: undefined,
      logger: {
        warn: (...args: unknown[]) => this.warnings.push(args.map(String).join(' ')),
        info: () => {},
        error: (...args: unknown[]) => this.warnings.push(args.map(String).join(' '))
      },
      get: (name: string) => this.services.get(name),
      provide: (name: string, service: unknown) => {
        this.services.set(name, service)
        this.flushPendingInjects()
        return () => {
          if (this.services.get(name) === service) {
            this.services.delete(name)
          }
        }
      },
      inject: (deps: string[], callback: (host: unknown) => unknown) => this.registerInject(deps, callback),
      effect: (fn: () => unknown, label = 'effect') => this.registerEffect(fn, label),
      on: (event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }) =>
        this.registerListener(event, listener, options),
      emit: (event: string, ...args: unknown[]) => this.emit(event, ...args)
    }
    const proxy = new Proxy(core, {
      get: (target, prop, receiver) => {
        if (prop === 'root') {
          return proxy
        }
        if (typeof prop === 'string' && prop in target) {
          return Reflect.get(target, prop, receiver)
        }
        if (typeof prop === 'string' && this.services.has(prop)) {
          return this.services.get(prop)
        }
        return undefined
      }
    })
    return proxy
  }

  private registerEffect(fn: () => unknown, label: string): () => Promise<void> {
    const localCleanups: Array<() => Promise<void> | void> = []
    const result = fn()
    if (isGenerator(result)) {
      for (const yielded of result) {
        const cleanup = asCleanup(yielded)
        if (cleanup) {
          localCleanups.push(cleanup)
        }
      }
    } else {
      const cleanup = asCleanup(result)
      if (cleanup) {
        localCleanups.push(cleanup)
      }
    }
    let done = false
    const disposeLocal = async (): Promise<void> => {
      if (done) {
        return
      }
      done = true
      for (let i = localCleanups.length - 1; i >= 0; i--) {
        await localCleanups[i]()
      }
    }
    this.cleanups.push({ label, fn: disposeLocal })
    return disposeLocal
  }

  private registerInject(
    deps: string[],
    callback: (host: unknown) => unknown
  ): { dispose: () => Promise<void>; await: () => Promise<void> } {
    let resolveReady!: () => void
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const entry: PendingInject = {
      deps,
      callback,
      disposed: false,
      ran: false,
      resolve: resolveReady,
      cleanup: []
    }
    this.pendingInjects.push(entry)
    this.tryRunInject(entry)
    const dispose = async (): Promise<void> => {
      if (entry.disposed) {
        return
      }
      entry.disposed = true
      entry.resolve()
      for (let i = entry.cleanup.length - 1; i >= 0; i--) {
        await entry.cleanup[i]()
      }
    }
    this.cleanups.push({ label: `inject:${deps.join(',')}`, fn: dispose })
    return { dispose, await: () => ready }
  }

  private tryRunInject(entry: PendingInject): void {
    if (entry.disposed || entry.ran) {
      return
    }
    if (!entry.deps.every((dep) => this.services.has(dep))) {
      return
    }
    entry.ran = true
    const result = entry.callback(this.ctx)
    const cleanup = asCleanup(result)
    if (cleanup) {
      entry.cleanup.push(cleanup)
    }
    entry.resolve()
  }

  private flushPendingInjects(): void {
    for (const entry of [...this.pendingInjects]) {
      this.tryRunInject(entry)
    }
  }

  private registerListener(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: { prepend?: boolean }
  ): () => void {
    const list = this.listeners.get(event) ?? []
    if (options?.prepend) {
      list.unshift(listener)
    } else {
      list.push(listener)
    }
    this.listeners.set(event, list)
    return () => {
      const current = this.listeners.get(event)
      if (!current) {
        return
      }
      const index = current.indexOf(listener)
      if (index >= 0) {
        current.splice(index, 1)
      }
    }
  }

  private installBuiltInServices(): void {
    this.services.set('connection', {
      token: FIXTURE_TOKEN,
      admit: (request: { headers?: Record<string, string | string[] | undefined> }) =>
        request?.headers?.authorization === `Bearer ${FIXTURE_TOKEN}`
          ? { peer: { id: 'fixture', token: FIXTURE_TOKEN } }
          : { rejection: 401 },
      requestRejection: (request: { headers?: Record<string, string | string[] | undefined> }) =>
        request?.headers?.authorization === `Bearer ${FIXTURE_TOKEN}` ? undefined : 401
    })
    this.services.set('pxAudiencePolicies', new AudiencePolicies())
    this.services.set('configEditor', {
      configuration: () => [this.configEntry],
      edit: async (
        entry: { options: { config?: Record<string, unknown> } },
        updater: (fresh: Record<string, unknown>) => Record<string, unknown>
      ) => {
        entry.options.config = updater(entry.options.config ?? {})
      }
    })
    this.services.set('webServer', {
      register: (route: RouteEntry) => {
        this.routes.set(route.path, route)
        return () => {
          if (this.routes.get(route.path) === route) {
            this.routes.delete(route.path)
          }
        }
      }
    })
    this.services.set('tools', {
      register: (spec: RigToolSpec) => {
        this.toolMap.set(spec.name, spec)
        return () => {
          if (this.toolMap.get(spec.name) === spec) {
            this.toolMap.delete(spec.name)
          }
        }
      },
      get: (name: string) => this.toolMap.get(name),
      list: () => [...this.toolMap.values()],
      schemas: () =>
        [...this.toolMap.values()].map((tool) => ({ name: tool.name, description: tool.description })),
      guard: (fn: (exec: RigToolExec) => string | undefined) => {
        this.toolGuards.push(fn)
        return () => {
          const index = this.toolGuards.indexOf(fn)
          if (index >= 0) {
            this.toolGuards.splice(index, 1)
          }
        }
      },
      presentAs: () => () => {}
    })
    this.services.set('systemPrompt', {
      section: (entry: PromptEntry) => {
        this.promptSections.push(entry)
        return () => {
          const index = this.promptSections.indexOf(entry)
          if (index >= 0) {
            this.promptSections.splice(index, 1)
          }
        }
      },
      context: (entry: PromptEntry) => {
        this.promptContexts.push(entry)
        return () => {
          const index = this.promptContexts.indexOf(entry)
          if (index >= 0) {
            this.promptContexts.splice(index, 1)
          }
        }
      },
      getSectionOrder: () => 900
    })
    this.services.set('skills', {
      registerProvider: () => () => {}
    })
    this.services.set('sessions', {
      get: (id: string) => this.sessionsMap.get(id)
    })
    this.services.set('agents', {
      get: (id: string) => this.agentsMap.get(id),
      list: () => [...this.agentsMap.values()],
      isOwnedBy: () => false
    })
    this.services.set('sessionPersistence', {
      stat: async (id: string) => {
        const session = this.sessionsMap.get(id)
        return session ? { revision: String(session.events.length) } : undefined
      },
      open: async (id: string, _mode: 'read', options?: { signal?: AbortSignal }) => {
        const session = this.sessionsMap.get(id)
        if (!session) {
          const error = new Error(`Session not found: ${id}`) as NodeJS.ErrnoException
          error.code = 'ENOENT'
          throw error
        }
        return {
          header: session.header,
          inheritedEventCount: session.inheritedEventCount ?? 0,
          read: async (offset = 0, length = 256) => {
            options?.signal?.throwIfAborted()
            return { events: session.events.slice(offset, offset + length) }
          },
          close: async () => {}
        }
      }
    })
    this.services.set('sessionController', {
      inspect: async (id: string) => {
        const session = this.sessionsMap.get(id)
        if (!session) {
          throw new Error(`Session not found: ${id}`)
        }
        return { meta: session.header, events: session.events }
      },
      prompt: async () => ({ accepted: true })
    })
    this.services.set('sessionProjections', {
      stateOf: (session: { id: string }, key: string) => {
        if (key === 'turnBoundary') {
          return { lastTurn: this.turnNumbers.get(session.id) ?? 0 }
        }
        return undefined
      }
    })
    this.services.set('agentDefaultModel', { current: () => 'deepseek-chat' })
    this.services.set('agentPresets', {
      register: async () => async () => {}
    })
    this.services.set('jobs', {
      attachController: () => () => {},
      list: () => [],
      get: () => undefined
    })
    this.services.set('workspaceRegistry', { list: () => [] })
  }

  async mountCorePlugins(
    options: { includePublicChannel?: boolean; includeComputer?: boolean } = {}
  ): Promise<void> {
    const [memoryPlugin, workspacePlugin, taskflowPlugin, channelsPlugin] = await Promise.all([
      loadBuiltPlugin('dsh-px-memory'),
      loadBuiltPlugin('dsh-px-workspace'),
      loadBuiltPlugin('dsh-px-taskflow'),
      loadBuiltPlugin('dsh-px-channels')
    ])
    await memoryPlugin.apply(this.ctx)
    await workspacePlugin.apply(this.ctx)
    await taskflowPlugin.apply(this.ctx)
    if (options.includeComputer) {
      const computerPlugin = await loadBuiltPlugin('dsh-px-computer')
      await computerPlugin.apply(this.ctx)
    }
    await channelsPlugin.apply(this.ctx, {})
    if (options.includePublicChannel) {
      await channelsPlugin.apply(this.ctx, { publicChannel: true })
    }
    this.flushPendingInjects()
  }

  getService<T = unknown>(name: string): T | undefined {
    return this.services.get(name) as T | undefined
  }

  listTools(): RigToolSpec[] {
    return [...this.toolMap.values()]
  }

  createSession(
    id: string,
    options: { cwd?: string; parentSession?: string; origin?: string } = {}
  ): RigAgent {
    const events: RigHistoryEvent[] = []
    const session: RigSession = {
      id,
      header: {
        id,
        cwd: options.cwd ?? this.home,
        parentSession: options.parentSession,
        origin: options.origin
      },
      events,
      snapshotEvents: (offset = 0) => events.slice(offset)
    }
    this.sessionsMap.set(id, session)
    const slots: AgentSkillSlot[] = []
    this.agentSkills.set(id, slots)
    const restrictions: Array<{ allow?: readonly string[]; deny?: readonly string[] }> = []
    const localGuards: Array<(exec: RigToolExec) => string | undefined | void> = []
    this.agentRestrictions.set(id, restrictions)
    this.agentGuards.set(id, localGuards)

    const agentTools = {
      restrict: (policy: { allow?: readonly string[]; deny?: readonly string[] }) => {
        restrictions.push(policy)
        return () => {
          const idx = restrictions.indexOf(policy)
          if (idx >= 0) {
            restrictions.splice(idx, 1)
          }
        }
      },
      guard: (fn: (exec: RigToolExec) => string | undefined | void) => {
        localGuards.push(fn)
        return () => {
          const idx = localGuards.indexOf(fn)
          if (idx >= 0) {
            localGuards.splice(idx, 1)
          }
        }
      }
    }

    const agent: RigAgent = {
      id,
      session,
      ctx: {
        get: (name: string) => (name === 'tools' ? agentTools : this.services.get(name)),
        tools: agentTools,
        inject: (_deps, callback) => {
          let disposed = false
          const scoped = {
            skills: {
              registerProvider: (factory: (control: SkillProviderControl) => SkillProvider) => {
                const controller = new AbortController()
                const slot: AgentSkillSlot = {
                  provider: undefined as unknown as SkillProvider,
                  controller,
                  invalidations: 0,
                  control: {
                    signal: controller.signal,
                    invalidate: () => {
                      slot.invalidations++
                    }
                  }
                }
                slot.provider = factory(slot.control)
                slots.push(slot)
                return () => {
                  controller.abort()
                  const idx = slots.indexOf(slot)
                  if (idx >= 0) {
                    slots.splice(idx, 1)
                  }
                }
              }
            }
          }
          const result = callback(scoped)
          const cleanup = asCleanup(result)
          const dispose = async (): Promise<void> => {
            if (disposed) {
              return
            }
            disposed = true
            if (cleanup) {
              await cleanup()
            }
          }
          return { dispose, await: async () => {} }
        },
        on: (event, listener, opts) => this.registerListener(event, listener, opts),
        effect: (fn, label = `agent:${id}`) => this.registerEffect(fn, label)
      }
    }
    this.agentsMap.set(id, agent)
    this.turnNumbers.set(id, 0)
    this.emit('agent/created', { agent })
    return agent
  }

  appendEvent(sessionId: string, event: Omit<RigHistoryEvent, 'seq'>): RigHistoryEvent {
    const session = this.sessionsMap.get(sessionId)
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    const full: RigHistoryEvent = {
      ...event,
      seq: session.events.length,
      time: event.time ?? Date.now()
    }
    session.events.push(full)
    if (
      full.type === 'turn/start' &&
      typeof (full.data as { turn?: unknown } | undefined)?.turn === 'number'
    ) {
      this.turnNumbers.set(sessionId, (full.data as { turn: number }).turn)
    }
    this.emit('session/event', session, full)
    return full
  }

  startTurn(agent: RigAgent, userText: string, source: unknown = { kind: 'user' }): RigHistoryEvent {
    const nextTurn = (this.turnNumbers.get(agent.id) ?? 0) + 1
    this.appendEvent(agent.id, { type: 'turn/start', data: { turn: nextTurn } })
    this.emit('agent/inbox/claimed', {
      agent,
      message: { content: [{ type: 'text', text: userText }], source },
      turn: nextTurn
    })
    return this.appendEvent(agent.id, {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: userText }],
        source
      }
    })
  }

  finishTurn(agent: RigAgent, assistantText?: string, reasonKind = 'completed'): void {
    if (assistantText) {
      this.appendEvent(agent.id, {
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: assistantText }] }
      })
    }
    this.appendEvent(agent.id, { type: 'turn/end', data: { reason: { kind: reasonKind } } })
    this.emit('agent/turn-stopping', { agent, signal: new AbortController().signal })
  }

  disposeSession(sessionId: string): void {
    const agent = this.agentsMap.get(sessionId)
    if (!agent) {
      return
    }
    this.emit('agent/disposed', { agent })
    for (const slot of this.agentSkills.get(sessionId) ?? []) {
      slot.controller.abort()
    }
    this.agentSkills.delete(sessionId)
    this.agentRestrictions.delete(sessionId)
    this.agentGuards.delete(sessionId)
    this.agentsMap.delete(sessionId)
    this.turnNumbers.delete(sessionId)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args)
    }
  }

  async assemblePrompt(agent: RigAgent): Promise<AssembledPrompt> {
    const chain = [...(this.listeners.get('system-prompt/assemble') ?? [])]
    const buildBase = async (): Promise<AssembledPrompt> => {
      const sections = [...this.promptSections]
        .sort((a, b) => a.order - b.order)
        .map((entry) => ({
          name: entry.name,
          order: entry.order,
          text: typeof entry.text === 'function' ? entry.text({ agent }) : entry.text
        }))
        .filter((item) => item.text.length > 0)
      const contexts = [...this.promptContexts]
        .sort((a, b) => a.order - b.order)
        .map((entry) => ({
          name: entry.name,
          order: entry.order,
          text: typeof entry.text === 'function' ? entry.text({ agent }) : entry.text
        }))
        .filter((item) => item.text.length > 0)
      const tools = [...this.toolMap.values()]
        .filter((t) => this.isToolAllowedForAgent(agent.id, t.name))
        .map((t) => ({ name: t.name, description: t.description }))
      return {
        sections,
        contexts,
        tools,
        text: [...sections.map((s) => s.text), ...contexts.map((c) => c.text)].join('\n\n')
      }
    }
    let index = 0
    const dispatch = async (): Promise<AssembledPrompt> => {
      if (index >= chain.length) {
        return buildBase()
      }
      const fn = chain[index++]
      const out = (await fn({}, { agent }, dispatch)) as AssembledPrompt
      return {
        ...out,
        text: [...out.sections.map((s) => s.text), ...out.contexts.map((c) => c.text)].join('\n\n')
      }
    }
    return dispatch()
  }

  private isToolAllowedForAgent(agentId: string, toolName: string): boolean {
    for (const policy of this.agentRestrictions.get(agentId) ?? []) {
      if (policy.allow && !policy.allow.includes(toolName)) {
        return false
      }
      if (policy.deny?.includes(toolName)) {
        return false
      }
    }
    return true
  }

  provideCustomService(name: string, service: unknown): void {
    this.services.set(name, service)
    this.flushPendingInjects()
  }

  registerCustomTool(spec: RigToolSpec): () => void {
    this.toolMap.set(spec.name, spec)
    return () => {
      if (this.toolMap.get(spec.name) === spec) {
        this.toolMap.delete(spec.name)
      }
    }
  }

  checkToolGuards(name: string, args: unknown, agent: RigAgent): string | undefined {
    const exec: RigToolExec = {
      name,
      arguments: args,
      agent,
      signal: new AbortController().signal
    }
    for (const guard of [...(this.agentGuards.get(agent.id) ?? []), ...this.toolGuards]) {
      const denial = guard(exec) as unknown
      if (typeof denial === 'string' && denial) {
        return denial
      }
      if (denial && typeof denial === 'object') {
        const reason = (denial as { reason?: unknown; message?: unknown }).reason
        return typeof reason === 'string' && reason ? reason : JSON.stringify(denial)
      }
    }
    if (!this.isToolAllowedForAgent(agent.id, name)) {
      return `工具 ${name} 在当前会话不可用`
    }
    return undefined
  }

  async executeTool(
    name: string,
    args: unknown,
    agent: RigAgent
  ): Promise<{ blocked: boolean; denial?: string; result?: unknown }> {
    const denial = this.checkToolGuards(name, args, agent)
    if (denial) {
      return { blocked: true, denial }
    }
    const spec = this.toolMap.get(name)
    if (!spec) {
      throw new Error(`Tool not registered: ${name}`)
    }
    const callId = `call-${agent.session.events.length + 1}`
    const exec: RigToolExec = {
      name,
      arguments: args,
      agent,
      signal: new AbortController().signal
    }
    const preListeners = [...(this.listeners.get('tools/pre-execute') ?? [])]
    if (preListeners.length > 0) {
      let preBlocked: string | undefined
      const preCtx = {
        tool: spec,
        name,
        input: args,
        arguments: args,
        agent,
        session: agent.session,
        callId,
        signal: exec.signal
      }
      let idx = 0
      const runPre = async (): Promise<unknown> => {
        if (idx >= preListeners.length) {
          return undefined
        }
        const fn = preListeners[idx++]
        return fn(preCtx, runPre)
      }
      try {
        const preRes = await runPre()
        if (preRes && typeof preRes === 'object') {
          const obj = preRes as { kind?: unknown; deny?: unknown; reason?: unknown; error?: unknown }
          if (obj.kind === 'deny' || obj.kind === 'cancel' || obj.kind === 'block') {
            preBlocked = String(obj.reason ?? obj.error ?? obj.kind)
          } else if (obj.deny) {
            preBlocked = String(obj.deny)
          }
        }
      } catch (error: unknown) {
        preBlocked = error instanceof Error ? error.message : String(error)
      }
      if (preBlocked) {
        return { blocked: true, denial: preBlocked }
      }
    }
    this.appendEvent(agent.id, {
      type: 'tool/call',
      data: { callId, name, arguments: args }
    })
    const result = await spec.execute(args, exec)
    const serialized = typeof result === 'string' ? result : JSON.stringify(result ?? null)
    this.appendEvent(agent.id, {
      type: 'tool/result',
      data: {
        callId,
        name,
        content: [{ type: 'text', text: serialized }],
        message: {
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: serialized }]
        }
      }
    })
    for (const post of [...(this.listeners.get('tools/post-execute') ?? [])]) {
      try {
        await post({ tool: spec, name, input: args, arguments: args, result, agent, callId })
      } catch {
        /* post-execute observer isolation */
      }
    }
    return { blocked: false, result }
  }

  async listSkills(agent: RigAgent): Promise<SkillCandidate[]> {
    const slots = this.agentSkills.get(agent.id) ?? []
    const out: SkillCandidate[] = []
    for (const slot of slots) {
      const res = await slot.provider.list({ signal: new AbortController().signal })
      const items = 'candidates' in res ? res.candidates : res
      out.push(...items)
    }
    return out
  }

  async readSkill(agent: RigAgent, candidate: SkillCandidate): Promise<SkillDefinition | undefined> {
    const slots = this.agentSkills.get(agent.id) ?? []
    for (const slot of slots) {
      const def = await slot.provider.get(candidate, { signal: new AbortController().signal })
      if (def) {
        return def
      }
    }
    return undefined
  }

  async request(method: 'GET' | 'POST', pathWithQuery: string, body?: unknown): Promise<RigHttpResponse> {
    const parsedUrl = new URL(pathWithQuery, 'http://127.0.0.1')
    const route = this.routes.get(parsedUrl.pathname)
    if (!route) {
      return { status: 404, headers: {}, text: 'Not Found', json: undefined }
    }
    const payload = body === undefined ? '' : JSON.stringify(body)
    const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as IncomingMessage
    ;(stream as unknown as Record<string, unknown>).method = method
    ;(stream as unknown as Record<string, unknown>).url = pathWithQuery
    ;(stream as unknown as Record<string, unknown>).socket = { remoteAddress: '127.0.0.1' }
    ;(stream as unknown as Record<string, unknown>).headers = {
      host: '127.0.0.1',
      authorization: `Bearer ${FIXTURE_TOKEN}`,
      'x-dsh-px-request': '1',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    }
    let status = 200
    const headers: Record<string, string> = {}
    const chunks: Buffer[] = []
    const res = {
      writeHead: (code: number, hdrs?: Record<string, string>) => {
        status = code
        if (hdrs) {
          Object.assign(headers, hdrs)
        }
        return res
      },
      setHeader: (k: string, v: string) => {
        headers[k.toLowerCase()] = v
      },
      end: (chunk?: string | Buffer) => {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
        }
      }
    } as unknown as ServerResponse
    await route.handler(stream, res)
    const text = Buffer.concat(chunks).toString('utf8')
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    return { status, headers, text, json }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return
    }
    this.disposed = true
    for (const id of [...this.agentsMap.keys()]) {
      this.disposeSession(id)
    }
    for (let i = this.cleanups.length - 1; i >= 0; i--) {
      await this.cleanups[i].fn()
    }
    this.cleanups.length = 0
    this.listeners.clear()
    this.routes.clear()
    this.toolMap.clear()
    this.toolGuards.length = 0
    this.promptSections.length = 0
    this.promptContexts.length = 0
    this.sessionsMap.clear()
    this.services.clear()
    if (this.previousDshHome === undefined) {
      delete process.env.DSH_HOME
    } else {
      process.env.DSH_HOME = this.previousDshHome
    }
  }
}
