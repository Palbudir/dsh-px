import { channelMessageOrigin } from '../../../shared/channel-source'
import { audienceOf } from '../../../shared/subject-context'
import {
  getHostService,
  type HostAgentHandle,
  type HostAgentsService,
  type HostContextLike,
  type HostSystemPromptService
} from '../../../shared/host-contracts'
import { ChannelNotes, type ChannelNoteInput } from '../memory/channel-notes'
import {
  MemoryError,
  isAttentionSession,
  type MemoryStore,
  type Persona,
  type SessionChannel
} from '../persona/store'
import type { TurnIdentity } from '../persona/identity'
import { createPersonaSession } from '../persona/continuation'
import type { HistoryIndex } from '../history/history'
import { nativeHistoryScope } from '../history/native-history-policy'
import { readNativeHandoff } from '../history/native-handoff-read'
import { appendNativeHandoffs, searchNativeHandoff } from '../history/native-handoff-search'
import { traceNativeHandoff } from '../history/native-handoff-trace'
import type { KnowledgeBank, KnowledgeCaller } from '../knowledge/knowledge'
import { knowledgeContractText, pxKnowledgeSource } from '../knowledge/knowledge-source'
import { installKnowledgeToolRouting } from '../knowledge/knowledge-tools'
import { delegatedContract, delegatedKnowledgeCaller } from '../knowledge/knowledge-delegation'
import { runAnalysisTask } from '../skills/experience-task'

export interface MemoryServicesDeps {
  ctx: HostContextLike
  store: MemoryStore
  identity: TurnIdentity
  knowledge: KnowledgeBank
  history: HistoryIndex
  channelNotes: ChannelNotes
  contracts: Map<string, { turn: number; instance: string }>
  currentTurn: (agent: HostAgentHandle) => number
  knowledgeEnabled: (caller: KnowledgeCaller) => boolean
}

interface ApprovalServiceLike {
  request?: (options: Record<string, unknown>) => Promise<string>
}

interface MnemonMemoryServiceLike {
  installContributions: (spec: Record<string, unknown>, options: { instanceId: string }) => () => void
}

export function buildChannelNotes(
  ctx: HostContextLike,
  store: MemoryStore,
  knowledge: KnowledgeBank,
  history: HistoryIndex
): ChannelNotes {
  return new ChannelNotes(
    store,
    knowledge,
    (caller, source, seq, signal) => history.read(ctx, caller, source, seq, 0, signal),
    (sessionId) => {
      const channel = store.read().bindings[sessionId]?.channel
      const agents = getHostService<HostAgentsService>(ctx, 'agents')
      const events = agents?.get(sessionId)?.session.snapshotEvents?.() ?? []
      const start = events.findLastIndex((event) => event.type === 'turn/start')
      if (start < 0 || !channel) {
        return []
      }
      return events
        .slice(start + 1)
        .filter((event) => {
          const origin = channelMessageOrigin(event.data?.source)
          return (
            event.type === 'user/message' &&
            origin?.provider === channel.provider &&
            origin.accountId === channel.accountId &&
            origin.conversationId === channel.conversationId
          )
        })
        .slice(-6)
        .map((event) => {
          const data = event.data ?? {}
          const content = Array.isArray(data.content) ? data.content : []
          const excerpt = content
            .filter(
              (block): block is { type: string; text: string } =>
                !!block &&
                typeof block === 'object' &&
                (block as { type?: unknown }).type === 'text' &&
                typeof (block as { text?: unknown }).text === 'string'
            )
            .map((block) => block.text)
            .join('\n')
            .slice(0, 2000)
          return {
            sessionId,
            seq: event.seq,
            userId: channelMessageOrigin(data.source)!.senderId,
            excerpt
          }
        })
    }
  )
}

export function registerNativeHistorySubjects(
  ctx: HostContextLike,
  store: MemoryStore,
  getHistory: () => HistoryIndex | undefined
): void {
  ctx.provide('pxNativeHistorySubjects', {
    version: 1,
    scope: (agent: HostAgentHandle, tool: string) => nativeHistoryScope(store, agent, tool),
    readBounded: (
      scope: ReturnType<typeof nativeHistoryScope>,
      caller: string,
      args: Parameters<typeof readNativeHandoff>[4],
      signal?: AbortSignal
    ) => {
      const history = getHistory()
      if (!history) {
        throw new MemoryError('交接历史读取服务尚未就绪', 503)
      }
      return readNativeHandoff(ctx, history, scope, caller, args, signal)
    },
    traceBounded: (
      scope: ReturnType<typeof nativeHistoryScope>,
      caller: string,
      target: string,
      seq: number | undefined,
      signal: AbortSignal
    ) => {
      const history = getHistory()
      if (!history) {
        throw new MemoryError('交接历史追溯服务尚未就绪', 503)
      }
      return traceNativeHandoff(ctx, history, scope, caller, target, seq, signal)
    },
    appendHandoffs: (
      scope: ReturnType<typeof nativeHistoryScope>,
      caller: string,
      args: Record<string, unknown>,
      query: string,
      filters: unknown[],
      events: unknown[],
      own: string,
      max: number,
      signal: AbortSignal
    ) => {
      const history = getHistory()
      if (!history) {
        throw new MemoryError('交接历史搜索服务尚未就绪', 503)
      }
      return appendNativeHandoffs(
        ctx,
        history,
        scope,
        caller,
        args,
        query,
        filters as never,
        events as never,
        own,
        max,
        signal
      )
    },
    searchBounded: (
      scope: ReturnType<typeof nativeHistoryScope>,
      caller: string,
      target: string,
      query: string,
      filters: unknown[],
      maxResults: number,
      signal: AbortSignal
    ) => {
      const history = getHistory()
      if (!history) {
        throw new MemoryError('交接历史搜索服务尚未就绪', 503)
      }
      return searchNativeHandoff(
        ctx,
        history,
        scope,
        caller,
        target,
        query,
        filters as never,
        maxResults,
        signal
      )
    }
  })
}

export function registerMemoryChannelsAndKnowledge(deps: MemoryServicesDeps): void {
  const { ctx, store, identity, knowledge, channelNotes, contracts, currentTurn, knowledgeEnabled } = deps
  ctx.provide('pxMemoryChannels', {
    version: 1,
    capabilities: { conversationMemoryIsolation: 1, personaSkills: 1, sceneExpression: 1 },
    conversationNotes: (sessionId: string, input: ChannelNoteInput, signal: AbortSignal) =>
      channelNotes.execute(sessionId, input, signal),
    createPersona: (personaName: string) => store.createPersona(personaName),
    beginAttention: (sessionId: string, personaId: string) => {
      if (!isAttentionSession(sessionId)) {
        throw new MemoryError('通知会话标识无效')
      }
      store.bind(sessionId, { personaId, purpose: 'experience', locked: true, pending: true })
    },
    releaseAttention: (ids: string[]) => store.releaseInternalBindings(ids.filter(isAttentionSession)),
    runAttentionAnalysis: (
      parent: HostAgentHandle,
      prompt: string,
      schema: object,
      signal: AbortSignal,
      options: Record<string, unknown>
    ) => {
      const agents = getHostService<HostAgentsService>(ctx, 'agents')
      if (!isAttentionSession(parent?.id) || agents?.get(parent.id) !== parent) {
        throw new MemoryError('通知分析缺少原生所有者', 403)
      }
      return runAnalysisTask(
        {
          on: ctx.on.bind(ctx),
          get: (key: string) => getHostService(parent.ctx, key) ?? getHostService(ctx, key)
        },
        parent,
        prompt,
        schema,
        signal,
        { ...options, kind: 'attention' } as never
      )
    },
    personas: () =>
      store
        .read()
        .personas.filter((p: Persona) => !p.archived)
        .map((p: Persona) => ({ id: p.id, name: p.name, revision: p.revision, expression: p.expression })),
    communicationAudiences: () => {
      const entries = new Map<string, ReturnType<typeof audienceOf>>()
      entries.set(JSON.stringify({ kind: 'personal' }), { kind: 'personal' })
      for (const binding of Object.values(store.read().bindings)) {
        if (binding.pending || binding.channel?.provider === 'persona-mail') {
          continue
        }
        const audience = audienceOf(binding)
        entries.set(JSON.stringify(audience), audience)
      }
      return [...entries.values()]
    },
    channelBindings: (accountId: string, provider = 'qq') =>
      Object.entries(store.read().bindings)
        .filter(
          ([, binding]) => binding.channel?.provider === provider && binding.channel.accountId === accountId
        )
        .map(([sessionId, binding]) => ({
          sessionId,
          personaId: binding.personaId,
          channel: binding.channel,
          createdAt: binding.createdAt,
          pending: binding.pending
        })),
    bind: (sessionId: string, personaId: string, channel: SessionChannel, sourceSessionId?: string) => {
      const agents = getHostService<HostAgentsService>(ctx, 'agents')
      return store.bind(sessionId, {
        ...(sourceSessionId ? { parent: sourceSessionId } : { personaId }),
        channel,
        pending: !agents?.get(sessionId)
      })
    },
    currentPersona: (agent: HostAgentHandle) => identity.current(agent),
    expressionContext: (agent: HostAgentHandle) => identity.interaction(agent),
    inherit: (sessionId: string, parent?: string) => {
      if (parent && store.read().bindings[parent]?.channel) {
        store.bind(sessionId, { parent, locked: true })
      }
    },
    inspect: (sessionId: string) => {
      const state = store.read()
      return { binding: state.bindings[sessionId], persona: store.persona(state, sessionId) }
    },
    sharedKnowledge: async (
      sessionId: string,
      project: string,
      input: { scope: 'project' | 'global'; query?: string; id?: string }
    ) => {
      if (!['project', 'global'].includes(input.scope) || !store.read().bindings[sessionId]) {
        throw new MemoryError('公共知识请求范围无效', 403)
      }
      const caller = { sessionId, project, actor: 'model' as const }
      return input.id
        ? knowledge.read(caller, input.scope, input.id)
        : knowledge.search(caller, input.scope, input.query ?? '')
    },
    continue: (sessionId: string, args: Record<string, unknown>, signal?: AbortSignal) =>
      createPersonaSession(ctx, store, sessionId, args, signal)
  })

  ctx.inject(['mnemonMemory', 'tools', 'agents'], (host) =>
    host.effect(() => installKnowledgeToolRouting(host), 'memory: native knowledge tool routing')
  )
  ctx.inject(['mnemonMemory'], (host) => {
    const mnemon = getHostService<MnemonMemoryServiceLike>(host, 'mnemonMemory')
    return host.effect(
      () =>
        mnemon?.installContributions(
          {
            plugin: {
              apiVersion: 'dsh-mnemon/plugin/v1',
              packageName: 'dsh-px-memory',
              label: { en: 'PX Knowledge', 'zh-CN': 'PX 知识' },
              description: {
                en: 'Persona and shared knowledge with versioned sources.',
                'zh-CN': '人格私有与公共知识，保留修订与来源。'
              },
              roles: ['source'],
              provides: [{ id: 'px-scoped-knowledge' }]
            },
            sources: [
              pxKnowledgeSource(
                knowledge,
                knowledgeEnabled,
                async (caller, input, signal) => {
                  if (input.action === 'feedback') {
                    return
                  }
                  if (input.action !== 'share' && input.scope !== 'global') {
                    return
                  }
                  const approval = getHostService<ApprovalServiceLike>(host, 'approval')
                  const agents = getHostService<HostAgentsService>(host, 'agents')
                  const agent = agents?.get(caller.sessionId)
                  if (!approval?.request || !agent) {
                    throw new MemoryError('共享知识需要当前会话中的原生确认')
                  }
                  const decision = await approval.request({
                    agent,
                    toolName: 'mnemon_view_action',
                    reason: 'Share or change globally reusable PX knowledge',
                    displayReason: {
                      zh: `允许${input.action === 'share' ? '分享这条知识到 ' + input.targetScope : '修改全局共享知识'}？`,
                      en: 'Allow sharing or modifying globally shared knowledge?'
                    },
                    signal
                  })
                  if (decision !== 'allowed-once') {
                    throw new MemoryError('知识共享未获确认，未修改内容', 409)
                  }
                },
                (caller, instance) => {
                  const agent = getHostService<HostAgentsService>(ctx, 'agents')?.get(caller.sessionId)
                  if (agent) {
                    contracts.set(caller.sessionId, { turn: currentTurn(agent), instance })
                  }
                },
                (caller) => {
                  const agents = getHostService<HostAgentsService>(ctx, 'agents')
                  return delegatedKnowledgeCaller(
                    caller,
                    agents?.currentInitiator?.(),
                    (id) => agents?.get(id),
                    store
                  )
                }
              )
            ]
          },
          { instanceId: 'dsh-px-knowledge' }
        ),
      'memory: Mnemon source'
    )
  })
  ctx.inject(['systemPrompt'], (host) => {
    const prompt = getHostService<HostSystemPromptService>(host, 'systemPrompt')
    return host.effect(
      () =>
        prompt?.section({
          name: 'dsh-px-current-knowledge-contract',
          order: 501,
          text: ({ agent }) => {
            if (!agent || !knowledgeEnabled({ sessionId: agent.session.id })) {
              return ''
            }
            const agents = getHostService<HostAgentsService>(ctx, 'agents')
            const instance = delegatedContract(
              agent,
              (id) => agents?.get(id),
              (id) => {
                const binding = contracts.get(id)
                return binding && (id !== agent.session.id || binding.turn === currentTurn(agent))
                  ? binding.instance
                  : undefined
              },
              store
            )
            return instance ? knowledgeContractText(instance) : ''
          }
        }),
      'memory: compression-stable native operation contract'
    )
  })
}
