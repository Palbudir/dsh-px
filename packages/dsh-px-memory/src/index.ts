import { join } from 'node:path'
import type { AudiencePolicies } from '../../shared/audience-policy'
import {
  getHostService,
  isAgentOwnedBy,
  type HostAgentHandle,
  type HostAgentsService,
  type HostContextLike,
  type HostSessionEvent,
  type HostSessionHandle,
  type HostToolsService
} from '../../shared/host-contracts'
import { MemoryError, MemoryStore, publicSession, type SessionBinding } from './role/store'
import { TurnIdentity, hasStarted } from './role/identity'
import { continuationRequests } from './role/continuation'
import { registerRoleHub } from './role/role-hub'
import { RoleNavigation } from './role/role-navigation'
import { RoleResourceAccess, installRoleResourceAccess } from './role/role-resources'
import { HistoryIndex } from './history/history'
import { nativeHistoryGuard } from './history/native-history-policy'
import { KnowledgeBank, type KnowledgeCaller } from './knowledge/knowledge'
import { HotMemory } from './memory/hot-memory'
import { SegmentRuntime } from './segments/segment-runtime'
import { registerSegmentBoundary } from './segments/segment-context'
import { installRoleSkillProviders } from './skills/role-skills'
import { observeFile } from './skills/native-resources'
import {
  buildChannelNotes,
  registerMemoryChannelsAndKnowledge,
  registerNativeHistorySubjects
} from './host/memory-services'
import { registerMemoryContextAndTools } from './host/memory-tools'
import { registerMemoryHttp } from './host/memory-http'
import { registerScheduleRoleRuntime } from './host/schedule-role-runtime'

export const name = 'dsh-px-memory'
export const inject: string[] = []

interface SessionProjectionsLike {
  stateOf?: (session: HostSessionHandle, key: string) => { lastTurn?: number } | undefined
}

interface JobsControllerHost {
  jobs?: { attachController: (kind: string) => () => void }
}

export function apply(ctxInput: unknown): void {
  const ctx = ctxInput as HostContextLike
  const root = process.env.DSH_HOME
  if (!root) {
    throw new Error('DSH_HOME 未设置，无法保存角色与记忆')
  }
  const store = new MemoryStore(join(root, 'storages', name, 'memory.json'))
  let handoffHistory: HistoryIndex | undefined
  registerNativeHistorySubjects(ctx, store, () => handoffHistory)

  ctx.effect(() => {
    const navigation = new RoleNavigation(store, join(root, 'storages', name, 'navigation.sqlite'))
    const off = registerRoleHub(ctx, store, navigation)
    return () => {
      off()
      navigation.close()
    }
  }, 'memory: role workspace API')

  const channelBindings = new WeakMap<object, SessionBinding | null>()
  const bindingFor = (agent: HostAgentHandle | undefined): SessionBinding | undefined => {
    if (!agent) {
      return undefined
    }
    if (!channelBindings.has(agent) || channelBindings.get(agent) === null) {
      channelBindings.set(agent, store.read().bindings[agent.session.id] ?? null)
    }
    return channelBindings.get(agent) ?? undefined
  }

  ctx.on(
    'system-prompt/assemble',
    async (
      _assembly: unknown,
      context: { agent?: HostAgentHandle },
      next: () => Promise<{ sections: Array<{ name: string }> }>
    ) => {
      const assembly = await next()
      const channel = bindingFor(context.agent)?.channel
      const policies = getHostService<AudiencePolicies>(ctx, 'pxAudiencePolicies')
      const required = policies?.version === 1 && channel ? policies.section(channel.provider) : undefined
      if (
        publicSession(bindingFor(context.agent)) &&
        (!required || !assembly.sections.some((section) => section.name === required))
      ) {
        throw new MemoryError('公共渠道会话的权限预设未就绪，请启用配套能力或新建普通会话', 409)
      }
      return assembly
    },
    { prepend: true }
  )

  ctx.inject(['tools'], (host) => {
    const tools = getHostService<HostToolsService>(host, 'tools')
    return host.effect(
      () =>
        tools?.guard((exec) => {
          const adapted = tools.get?.(exec.name, exec.agent)?.pxSubjectPolicyVersion === 1
          const historyDenial = nativeHistoryGuard(store, exec, adapted)
          if (historyDenial) {
            return historyDenial
          }
          const binding = bindingFor(exec.agent)
          if (!publicSession(binding) || !binding?.channel) {
            return undefined
          }
          const policies = getHostService<AudiencePolicies>(host, 'pxAudiencePolicies')
          if (policies?.version !== 1) {
            return '公共会话执行策略未就绪，未授予工具权限'
          }
          return policies.check(exec, { channel: binding.channel })
        }),
      'memory: durable public channel boundary'
    )
  })

  const modelContinuation = continuationRequests()
  const identity = new TurnIdentity(store, (agent) => {
    const state = getHostService<SessionProjectionsLike>(ctx, 'sessionProjections')?.stateOf?.(
      agent.session as HostSessionHandle,
      'turnBoundary'
    )
    return typeof state?.lastTurn === 'number' ? { lastTurn: state.lastTurn } : undefined
  })
  ctx.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }: { agent: HostAgentHandle; message: { source?: unknown }; turn: number }) =>
      identity.claim(agent, message, turn)
  )

  const resourceAccess = new RoleResourceAccess(
    store,
    identity,
    (id) => getHostService<HostAgentsService>(ctx, 'agents')?.get(id),
    (child, parent) =>
      isAgentOwnedBy(
        getHostService<HostAgentsService>(ctx, 'agents'),
        child as HostAgentHandle,
        parent as HostAgentHandle,
        ctx
      )
  )
  ctx.effect(() => installRoleResourceAccess(ctx, resourceAccess), 'memory: role resource access')

  const contracts = new Map<string, { turn: number; instance: string }>()
  const currentTurn = (agent: HostAgentHandle): number => {
    const projected = getHostService<SessionProjectionsLike>(ctx, 'sessionProjections')?.stateOf?.(
      agent.session,
      'turnBoundary'
    )?.lastTurn
    if (typeof projected === 'number') {
      return projected
    }
    const lastStart = agent.session.snapshotEvents?.().findLast((event) => event.type === 'turn/start')
    const turnValue = lastStart?.data?.turn
    return typeof turnValue === 'number' ? turnValue : 0
  }
  ctx.effect(() => () => contracts.clear(), 'memory: current knowledge contracts')

  const history = new HistoryIndex(join(root, 'storages', name, 'history.sqlite'), store)
  handoffHistory = history
  const knowledge = new KnowledgeBank(
    join(root, 'storages', 'dsh-px-knowledge-scopes'),
    store,
    (caller, path) => observeFile(ctx, caller, path),
    (caller, source, seq, signal) => history.read(ctx, caller.sessionId, source, seq, 0, signal)
  )
  const channelNotes = buildChannelNotes(ctx, store, knowledge, history)
  const knowledgeEnabled = (caller: KnowledgeCaller): boolean => {
    const agent = getHostService<HostAgentsService>(ctx, 'agents')?.get(caller.sessionId)
    if (agent) {
      try {
        const role = identity.current(agent)
        return role.memoryEnabled && !role.archived
      } catch {
        return false
      }
    }
    const state = store.read()
    const binding = state.bindings[caller.sessionId]
    const role = state.roles.find((p) => p.id === binding?.roleId)
    return !!role && role.memoryEnabled && !role.archived && !binding?.pending
  }

  let settleSegments = (): Promise<void> => Promise.resolve()
  ctx.effect(
    () => async () => {
      await settleSegments()
      await knowledge.dispose()
    },
    'memory: knowledge sources'
  )
  registerMemoryChannelsAndKnowledge({
    ctx,
    store,
    identity,
    knowledge,
    history,
    channelNotes,
    contracts,
    currentTurn,
    knowledgeEnabled
  })

  ctx.effect(
    () => async () => {
      await settleSegments()
      await history.close()
    },
    'memory: history index'
  )
  const hot = new HotMemory(
    store,
    join(root, 'storages', name, 'hot-feedback.sqlite'),
    (caller, source, seq, signal) => history.read(ctx, caller, source, seq, 0, signal)
  )
  ctx.effect(() => () => hot.close(), 'memory: hot memory feedback')

  const segments = new SegmentRuntime(
    ctx,
    store,
    knowledge,
    history,
    join(root, 'storages', name, 'segments.sqlite')
  )
  settleSegments = () => segments.dispose()
  ctx.effect(() => () => segments.dispose(), 'memory: background segments')
  ctx.effect(() => store.subscribe(() => segments.changed()), 'memory: segment identity invalidation')
  ctx.provide('pxContextSegments', {
    snapshot: (id: string) => segments.snapshot(id),
    cancel: (id: string) => segments.cancel(id)
  })
  ctx.inject(['jobs'], (host) =>
    host.effect(
      () => (host as JobsControllerHost).jobs?.attachController('px-context-segments'),
      'memory: native segment job controller'
    )
  )
  ctx.inject(['llm', 'tokenMeter', 'sessions', 'sessionProjections', 'agents'], (host) => {
    host.effect(() => registerSegmentBoundary(host), 'memory: native stable segment cursor')
    void segments
      .ready()
      .catch((error) => ctx.logger?.warn?.('后台片段提交服务未启动；原生压缩继续：%s', String(error)))
  })
  ctx.on(
    'agent/pre-step',
    async (
      { agent, signal }: { agent: HostAgentHandle; signal: AbortSignal },
      next: () => Promise<unknown>
    ) => {
      await segments.boundary(agent as never, signal)
      return next()
    },
    { prepend: true }
  )
  ctx.on('agent/turn-stopping', ({ agent, signal }: { agent: HostAgentHandle; signal: AbortSignal }) => {
    if (signal.aborted) {
      segments.cancel(agent.session.id, '本轮已停止')
    } else {
      segments.schedule(agent as never)
    }
    void history
      .refresh(ctx, agent.session.id, signal)
      .catch((error: unknown) => ctx.logger?.warn?.('历史索引暂未更新：%s', String(error)))
  })
  ctx.on('session/event', (session: HostSessionHandle, event: HostSessionEvent) => {
    if (event.surfaceOp?.op === 'replace') {
      segments.surfaceChanged(session as never)
    }
    const reasonKind = (event.data?.reason as { kind?: string } | undefined)?.kind
    if (
      event.type === 'turn/end' &&
      reasonKind &&
      ['aborted', 'interrupted', 'error', 'blocked', 'max-tokens'].includes(reasonKind)
    ) {
      segments.cancel(session.id, '来源轮次未正常结束')
    }
  })
  ctx.inject(['agents'], (host) => {
    try {
      const agents = getHostService<HostAgentsService>(host, 'agents')
      const live = new Set((agents?.list() ?? []).map((agent) => agent.id))
      store.releaseInternalBindings(Object.keys(store.read().bindings).filter((id) => !live.has(id)))
    } catch (error) {
      ctx.logger?.warn?.('内部经验身份暂未回收：%s', String(error))
    }
  })
  ctx.on('agent/disposed', ({ agent }: { agent: HostAgentHandle }) => {
    contracts.delete(agent.session.id)
    segments.cancel(agent.session.id, '来源会话已卸载')
    try {
      store.releaseInternalBindings([agent.session.id])
    } catch (error) {
      ctx.logger?.warn?.('内部经验身份暂未回收：%s', String(error))
    }
  })
  ctx.on('agent/created', ({ agent }: { agent: HostAgentHandle }) => {
    try {
      store.bind(agent.session.id, {
        parent: agent.session.header.parentSession,
        locked: !!agent.session.header.parentSession || hasStarted(agent.session.snapshotEvents?.() ?? [])
      })
    } catch (error) {
      ctx.logger?.warn?.('角色绑定暂不可用；请求组装前仍会拒绝未知身份：%s', String(error))
    }
  })
  ctx.effect(() => installRoleSkillProviders(ctx, store, root), 'memory: private Skills lifecycle')

  registerScheduleRoleRuntime(ctx, join(root, 'storages', name, 'schedule-roles.json'), store)
  registerMemoryContextAndTools({ ctx, store, identity, history, hot, segments })
  registerMemoryHttp({ ctx, root, store, knowledge, channelNotes, history, hot, segments, modelContinuation })
}
