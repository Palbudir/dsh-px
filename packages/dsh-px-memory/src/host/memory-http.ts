import { join } from 'node:path'
import { rejectUnauthenticatedRequest, type HostAuthentication } from '../../../shared/request-trust'
import {
  getHostService,
  inspectHostSession,
  isHostSessionNotFoundError,
  type HostAgentsService,
  type HostContextLike,
  type HostHttpRequest,
  type HostHttpResponse,
  type HostWebServerService
} from '../../../shared/host-contracts'
import { MemoryError, isInternalSession, projectKey, validId, type MemoryStore } from '../persona/store'
import { hasStarted } from '../persona/identity'
import { createPersonaSession, continuationRequests } from '../persona/continuation'
import { inspectMemorySession } from '../persona/session-context'
import type { HistoryIndex } from '../history/history'
import type { KnowledgeBank } from '../knowledge/knowledge'
import { knowledgeAction } from '../knowledge/knowledge-source'
import type { ChannelNotes, ChannelNoteInput } from '../memory/channel-notes'
import type { HotMemory } from '../memory/hot-memory'
import type { SegmentRuntime } from '../segments/segment-runtime'
import { ExperienceService } from '../skills/experience-service'
import { skillAction } from '../skills/native-resources'

export interface MemoryHttpDeps {
  ctx: HostContextLike
  root: string
  store: MemoryStore
  knowledge: KnowledgeBank
  channelNotes: ChannelNotes
  history: HistoryIndex
  hot: HotMemory
  segments: SegmentRuntime
  modelContinuation: ReturnType<typeof continuationRequests>
}

interface SessionControllerLike {
  selectModel: (input: Record<string, unknown>) => Promise<void>
}

interface ContextPolicyStateLike {
  continuation: (
    sessionId: string
  ) => Promise<
    { provider: string; model: string; reasoningEffort?: string; sourceSessionId: string } | undefined
  >
  rememberContinuation: (sessionId: string, marker: Record<string, unknown>) => Promise<void>
}

interface LlmServiceLike {
  resolveCallConfig: (route: Record<string, unknown>) => Promise<unknown>
}

async function readJsonPayload(req: HostHttpRequest): Promise<Record<string, unknown>> {
  if (!String(req.headers['content-type']).startsWith('application/json')) {
    throw new MemoryError('请使用 JSON', 415)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk)
    if (size > 64000) {
      throw new MemoryError('请求过大', 413)
    }
    chunks.push(Buffer.from(chunk))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new MemoryError('JSON 内容无效')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryError('操作内容无效')
  }
  return parsed as Record<string, unknown>
}

export function registerMemoryHttp(deps: MemoryHttpDeps): void {
  const { ctx, root, store, knowledge, channelNotes, history, hot, segments, modelContinuation } = deps
  ctx.inject(['connection', 'webServer', 'sessionController'], (host) => {
    const experience = new ExperienceService(host, store, join(root, 'storages', 'dsh-px-experience'), root)
    host.effect(() => () => experience.dispose(), 'memory: experience lifecycle')
    const webServer = getHostService<HostWebServerService>(host, 'webServer')
    const sessionController = getHostService<SessionControllerLike>(host, 'sessionController')
    return host.effect(
      () =>
        webServer?.register({
          kind: 'exact',
          path: '/dsh-px-memory',
          handler: async (req: HostHttpRequest, res: HostHttpResponse) => {
            if (rejectUnauthenticatedRequest(req, res, host.connection as HostAuthentication | undefined)) {
              return
            }
            const send = (status: number, data: unknown) => {
              res.writeHead(status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store'
              })
              res.end(JSON.stringify(data))
            }
            try {
              if (req.method !== 'GET' && req.method !== 'POST') {
                return send(405, { error: '请使用 GET 或 POST' })
              }
              const id = validId(new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('sessionId'))
              if (isInternalSession(id)) {
                throw new MemoryError('内部后台记录请从对应功能页查看', 409)
              }
              const { meta, events = [] } = await inspectMemorySession(host, store, id)
              const project = projectKey(meta.cwd)
              store.bind(id, {
                parent: meta.parentSession,
                locked: !!meta.parentSession || hasStarted(events)
              })
              if (req.method === 'POST') {
                const args = await readJsonPayload(req)
                if (args.type === 'new-session') {
                  const createdSessionId = await createPersonaSession(host, store, id, args)
                  return send(200, { createdSessionId })
                }
                if (args.type === 'new-model-session') {
                  if (
                    typeof args.provider !== 'string' ||
                    typeof args.model !== 'string' ||
                    (args.reasoningEffort !== undefined && typeof args.reasoningEffort !== 'string')
                  ) {
                    throw new MemoryError('模型选择无效')
                  }
                  const route = {
                    provider: args.provider,
                    model: args.model,
                    ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {})
                  }
                  const createdSessionId = await modelContinuation(
                    String(args.requestId ?? ''),
                    JSON.stringify([id, route]),
                    async () => {
                      const llm = getHostService<LlmServiceLike>(host, 'llm')
                      await llm?.resolveCallConfig(route)
                      const persona = store.persona(store.read(), id)
                      const nextId = await createPersonaSession(host, store, id, {
                        ...args,
                        personaId: persona.id,
                        handoff: true
                      })
                      const created = await inspectHostSession<{ type: string }>(host, nextId)
                      const contextPolicy = getHostService<{ state?: ContextPolicyStateLike }>(
                        host,
                        'pxContextPolicy'
                      )
                      const contextState = contextPolicy?.state
                      if (!contextState) {
                        throw new MemoryError('模型档位服务未就绪', 503)
                      }
                      const marker = await contextState.continuation(nextId)
                      if (marker) {
                        if (
                          marker.provider !== route.provider ||
                          marker.model !== route.model ||
                          marker.reasoningEffort !== route.reasoningEffort ||
                          marker.sourceSessionId !== id
                        ) {
                          throw new MemoryError('该接续请求已用于其他模型', 409)
                        }
                        return nextId
                      }
                      if (hasStarted(created.events)) {
                        throw new MemoryError('接续会话已经开始，请在新会话中选择模型', 409)
                      }
                      await sessionController!.selectModel({ sessionId: nextId, ...route })
                      await contextState.rememberContinuation(nextId, {
                        sourceSessionId: id,
                        ...route
                      })
                      return nextId
                    }
                  )
                  return send(200, { createdSessionId })
                }
                if (args.type === 'knowledge') {
                  const result = await knowledgeAction(
                    knowledge,
                    { sessionId: id, project: meta.cwd, actor: 'human' },
                    args.input
                  )
                  return send(200, result)
                }
                if (args.type === 'segments') {
                  const input = args.input as Record<string, unknown> | undefined
                  if (
                    !input ||
                    !['status', 'configure', 'stop', 'retry', 'accept', 'dismiss'].includes(
                      String(input.action)
                    )
                  ) {
                    throw new MemoryError('后台整理操作无效')
                  }
                  if (input.action === 'configure') {
                    segments.configure(id, input.revision as number, input.enabled as boolean)
                  }
                  if (input.action === 'stop') {
                    segments.cancel(id)
                  }
                  if (input.action === 'retry') {
                    segments.requestRetry(id)
                  }
                  if (input.action === 'accept' || input.action === 'dismiss') {
                    await segments.decideMemory(
                      id,
                      validId(input.id),
                      input.index as number,
                      input.action,
                      meta.cwd
                    )
                  }
                  return send(200, segments.snapshot(id))
                }
                if (args.type === 'conversation-memory') {
                  const input = args.input as ChannelNoteInput | undefined
                  if (
                    !['catalog', 'search', 'read', 'feedback', 'correct', 'archive'].includes(
                      String(input?.action ?? '')
                    )
                  ) {
                    throw new MemoryError('请使用聊天记忆的只读操作')
                  }
                  return send(
                    200,
                    await channelNotes.execute(id, input!, new AbortController().signal, 'human')
                  )
                }
                if (args.type === 'skills') {
                  return send(
                    200,
                    await skillAction(
                      host,
                      { sessionId: id, project: meta.cwd, actor: 'human' },
                      root,
                      args.input
                    )
                  )
                }
                if (args.type === 'experience') {
                  return send(
                    200,
                    await experience.request(
                      { sessionId: id, project: meta.cwd ?? '', actor: 'human' },
                      args.input
                    )
                  )
                }
                if (args.type === 'search-history' || args.type === 'read-history') {
                  if (args.projectOnly !== undefined && typeof args.projectOnly !== 'boolean') {
                    throw new MemoryError('项目范围无效')
                  }
                  if (args.query !== undefined && typeof args.query !== 'string') {
                    throw new MemoryError('搜索内容必须是文字')
                  }
                  if (args.projectOnly && !meta.cwd) {
                    throw new MemoryError('当前会话没有项目目录，请取消本项目限制')
                  }
                  const coverage = await history.refresh(host, id)
                  const result =
                    args.type === 'read-history'
                      ? await history.read(
                          host,
                          id,
                          validId(args.targetSessionId),
                          args.seq as number,
                          (args.offset as number | undefined) ?? 0
                        )
                      : String(args.query ?? '').trim() || args.targetSessionId
                        ? history.search(id, String(args.query ?? ''), {
                            project: args.projectOnly ? meta.cwd : undefined,
                            targetSessionId:
                              typeof args.targetSessionId === 'string' ? args.targetSessionId : undefined
                          })
                        : history.list(id, args.projectOnly ? meta.cwd : undefined)
                  return send(200, { coverage, result })
                }
                const agents = getHostService<HostAgentsService>(host, 'agents')
                if (
                  ['select', 'adopt-version'].includes(String(args.type)) &&
                  agents?.get(id)?.status === 'running'
                ) {
                  throw new MemoryError('请等当前轮结束再更改配置', 409)
                }
                if (args.type === 'memory-feedback') {
                  await hot.judge({ sessionId: id, project, actor: 'human' }, args as never)
                } else if (args.type === 'save') {
                  await hot.save({ sessionId: id, project, actor: 'human' }, args.revision, args as never)
                } else {
                  store.action(args.revision, args, id, project)
                }
              }
              const state = store.read()
              const persona = hot.project(store.persona(state, id), 'human')
              send(200, {
                revision: state.revision,
                personas: state.personas.map((p) => ({ id: p.id, name: p.name, archived: p.archived })),
                persona,
                template: state.personas.find((p) => p.id === persona.id),
                binding: state.bindings[id],
                project
              })
            } catch (error) {
              if (!(error instanceof MemoryError) && isHostSessionNotFoundError(error)) {
                return send(404, {
                  error: '此会话记录不存在，请重新选择或新建会话',
                  retryable: false
                })
              }
              send(error instanceof MemoryError ? error.status : 503, {
                error: error instanceof Error ? error.message : '记忆暂不可用',
                retryable: false
              })
            }
          }
        }),
      'memory: routes'
    )
  })
}
