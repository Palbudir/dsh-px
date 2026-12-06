import {
  roleChannelAllowed,
  roleToolAllowed,
  parseRoleResources,
  type RoleResources
} from './role-resources-schema'
import { MemoryError, validId, type MemoryStore } from './store'
import type { TurnIdentity, AgentIdentity } from './identity'
import { getHostService } from '../../../shared/host-contracts'

interface SystemPromptAssembly {
  tools: Array<{ name: string }>
  [key: string]: unknown
}

interface ResourceToolsHost {
  tools: {
    guard: (handler: (exec: { agent?: AgentIdentity; name: string }) => string | undefined) => unknown
  }
  effect: (factory: () => Generator<unknown, void, unknown>, label?: string) => unknown
  on: (
    event: string,
    listener: (
      eventPayload: unknown,
      context: { agent?: AgentIdentity },
      next: () => Promise<SystemPromptAssembly>
    ) => Promise<SystemPromptAssembly>,
    options?: { prepend?: boolean }
  ) => unknown
}

interface ResourceInstallContext {
  provide: (name: string, service: unknown) => unknown
  inject: (services: string[], callback: (host: ResourceToolsHost) => unknown) => { dispose: () => void }
}

interface ToolSchemaLike {
  name: string
  description?: string
}

interface ToolCatalogService {
  schemas?: (agent?: unknown) => Iterable<ToolSchemaLike>
}

interface AgentListService {
  list?: () => Iterable<unknown>
}

/** The latest policy can restrict an existing turn; new grants take effect only in its next turn. */
export class RoleResourceAccess {
  private captured = new WeakMap<
    AgentIdentity,
    { identity: object; policies: Array<RoleResources | undefined> }
  >()

  constructor(
    private readonly store: MemoryStore,
    private readonly identity: TurnIdentity,
    private readonly parentAgent: (id: string) => AgentIdentity | undefined = () => undefined,
    private readonly nativeChild: (child: AgentIdentity, parent: AgentIdentity) => boolean = () => false
  ) {}

  private policies(agent: AgentIdentity, visited = new Set<string>()): Array<RoleResources | undefined> {
    if (visited.size >= 32 || visited.has(agent.session.id)) {
      throw new MemoryError('角色资源继承链无效', 403)
    }
    visited.add(agent.session.id)
    const identity = this.identity.current(agent)
    const saved = this.captured.get(agent)
    if (saved?.identity === identity) {
      return saved.policies
    }
    const parentId = agent.session.header.parentSession
    const parent = parentId && this.parentAgent(parentId)
    const policies = [identity.resources, ...(parent ? this.policies(parent, visited) : [])]
    this.captured.set(agent, { identity, policies })
    return policies
  }

  private current(roleId: string) {
    const role = this.store.read().roles.find((p) => p.id === roleId)
    if (!role || role.archived) {
      throw new MemoryError('角色不存在或已归档', 403)
    }
    return role
  }

  tool(agent: AgentIdentity, name: string): string | undefined {
    if (this.isResultSubmission(agent, name)) {
      return
    }
    return this.checker(agent)(name)
  }

  private isResultSubmission(agent: AgentIdentity, name: string): boolean {
    if (name !== 'structured_output') {
      return false
    }
    const parentId = agent.session.header.parentSession
    const parent = parentId && this.parentAgent(parentId)
    // Native result submission is protocol machinery, never a new external action grant.
    return !!parent && this.nativeChild(agent, parent)
  }

  private checker(agent: AgentIdentity): (name: string) => string | undefined {
    try {
      const captured = this.identity.current(agent)
      const current = this.current(captured.id)
      const policies = [...this.policies(agent), current.resources]
      const channel = this.store.read().bindings[agent.session.id]?.channel
      if (
        channel &&
        policies.some((policy) => !roleChannelAllowed(policy, channel.provider, channel.accountId))
      ) {
        return () => '本会话角色已失去此渠道账号的使用权限'
      }
      return (name) =>
        policies.some((policy) => !roleToolAllowed(policy, name))
          ? `角色“${current.name}”未获准执行工具 ${name}；请由用户在“角色与会话 → 可用资源”中调整。当前轮不会获得中途新增的工具授权。`
          : undefined
    } catch (error) {
      return () => (error instanceof Error ? error.message : '角色资源规则暂不可用')
    }
  }

  filter<T extends { name: string }>(agent: AgentIdentity, tools: T[]): T[] {
    const check = this.checker(agent)
    return tools.filter((tool) => this.isResultSubmission(agent, tool.name) || !check(tool.name))
  }

  channel(roleId: string, provider: string, accountId: string): boolean {
    try {
      return roleChannelAllowed(this.current(roleId).resources, provider, accountId)
    } catch {
      return false
    }
  }

  snapshot(roleId: string) {
    const role = this.current(roleId)
    return { roleId, policy: role.resources ?? null }
  }

  save(roleId: string, revision: unknown, input: unknown): void {
    validId(roleId)
    const state = this.store.read()
    const role = state.roles.find((p) => p.id === roleId)
    if (!role || role.archived) {
      throw new MemoryError('角色不存在或已归档', 403)
    }
    if (revision !== (role.resources?.revision ?? 0)) {
      throw new MemoryError('资源规则已变化，请刷新后重试；没有覆盖旧修改', 409)
    }
    let policy: RoleResources | undefined
    try {
      policy = parseRoleResources({ ...(input as object), revision: Number(revision) + 1 })
    } catch (error) {
      throw new MemoryError(error instanceof Error ? error.message : '资源规则无效')
    }
    this.store.change(state.revision, (next) => {
      next.roles.find((p) => p.id === roleId)!.resources = policy
    })
  }
}

/** Monotonic native guard covers scoped tools, direct dispatch and PTC subcalls. */
export function installRoleResourceAccess(ctx: unknown, access: RoleResourceAccess): () => void {
  const pluginCtx = ctx as ResourceInstallContext
  const provided = pluginCtx.provide('pxRoleResources', {
    version: 1,
    allowsChannel: (roleId: string, provider: string, accountId: string) =>
      access.channel(roleId, provider, accountId),
    inspect: (roleId: string) => access.snapshot(roleId),
    save: (roleId: string, revision: unknown, input: unknown) => access.save(roleId, revision, input)
  })
  const injection = pluginCtx.inject(['tools'], (host) =>
    host.effect(function* () {
      yield host.tools.guard((exec) => (exec.agent ? access.tool(exec.agent, exec.name) : undefined))
      // Filtering is guidance only; the guard is the authoritative execution boundary.
      yield host.on(
        'system-prompt/assemble',
        async (_event, context, next) => {
          const assembly = await next()
          if (!context.agent) {
            return assembly
          }
          return {
            ...assembly,
            tools: access.filter(context.agent, assembly.tools)
          }
        },
        { prepend: true }
      )
    }, 'memory: role resource guard')
  )
  return () => {
    if (typeof provided === 'function') {
      provided()
    }
    return injection.dispose()
  }
}

export function resourceToolCatalog(ctx: unknown): Array<{ name: string; description: string }> {
  const tools = getHostService<ToolCatalogService>(ctx, 'tools')
  const agents = getHostService<AgentListService>(ctx, 'agents')
  if (!tools?.schemas) {
    return []
  }
  const seen = new Map<string, string>()
  for (const agent of [undefined, ...(agents?.list?.() ?? [])]) {
    for (const schema of tools.schemas(agent)) {
      seen.set(schema.name, (schema.description ?? '').slice(0, 240))
    }
  }
  return [...seen]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, description]) => ({ name, description }))
}
