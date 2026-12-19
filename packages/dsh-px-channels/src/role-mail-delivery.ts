import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { presentNativeTools } from '../../shared/host-contracts'
import type { RoleExpression, RoleInteraction } from '../../shared/role-expression'
import { renderRoleExpression } from '../../shared/role-expression'
import type { SessionChannel } from '../../shared/subject-context'
import { ROLE_MAIL_INSTRUCTIONS, ROLE_MAIL_TOOLS } from '../../shared/role-mail-policy'
import type { RoleMailJournal, MailEnvelope } from './core/role-mail-journal'
import { publicInputBoundary } from './core/public-input'
import { nativeModelSelection } from './core/native-model-selection'
import { CONVERSATION_MEMORY_DEFINITIONS } from './conversation-memory-tools'

export interface RoleMailContextLike {
  get?: (key: string) => unknown
  [key: string]: unknown
}
export interface RoleInfo {
  id: string
  name: string
  archived?: boolean
  expression?: RoleExpression
}
export interface RoleMemoryService {
  currentRole(agent: unknown): RoleInfo
  inspect(
    sessionId: string
  ): { binding?: { pending?: boolean; roleId: string; channel?: SessionChannel } } | undefined
  roles(): RoleInfo[]
  bind(sessionId: string, roleId: string, channel: Record<string, unknown>): void
  expressionContext(agent: unknown): RoleInteraction
  conversationNotes(sessionId: string, args: unknown, signal: AbortSignal): Promise<unknown>
  sharedKnowledge(sessionId: string, cwd: string, args: unknown): Promise<unknown>
}
export interface RoleMailAgent {
  ctx: RoleMailContextLike
  session: { id: string; seq: number; header: { cwd?: string } }
  followup(input: unknown): void
  whenIdle(): Promise<unknown>
}
export interface RoleMailHandle {
  agent: RoleMailAgent
  dispose(): Promise<void>
}
export interface RoleMailToolExec {
  name: string
  agent: RoleMailAgent
  signal: AbortSignal
  callId?: string
  rootCallId?: string
}
export interface RoleMailDeliveryDeps {
  host: RoleMailContextLike
  directory: string
  journal: RoleMailJournal
  unreleased: Map<string, RoleMailHandle>
  validate: (envelope: MailEnvelope) => void
}
type AgentContext = Parameters<typeof import('@deepseek-ai/dsh-agent').installModelSelection>[0]
type AgentSetupCtx = AgentContext & {
  effect(fn: () => unknown, label: string): void
  tools: {
    presentAs?(mode: string): void
    setRoot?(registry: unknown): () => void
    guard(fn: (exec: RoleMailToolExec) => string | undefined): void
    register(spec: Record<string, unknown>): void
  }
  systemPrompt: {
    section(spec: {
      name: string
      order: number
      complete: boolean
      interpolate: boolean
      text: (input: { agent: RoleMailAgent }) => string
    }): void
  }
  on(
    event: string,
    handler: (
      payload: unknown,
      context: { agent: RoleMailAgent },
      next: () => Promise<{ contexts: unknown[]; tools: Array<{ name: string }>; [key: string]: unknown }>
    ) => Promise<unknown>,
    options?: { prepend?: boolean }
  ): void
}
export const getMailService = <T>(ctx: RoleMailContextLike, key: string): T =>
  (ctx.get ? ctx.get(key) : ctx[key]) as T
export const mailErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export async function runRoleMailDelivery(
  deps: RoleMailDeliveryDeps,
  envelope: MailEnvelope,
  stop: AbortController
): Promise<{ status: string; detail?: string; result?: string }> {
  let handle: RoleMailHandle | undefined
  let cleanup: Promise<void> | undefined
  let failure: unknown
  let requests = 0
  const release = () => (cleanup ??= handle?.dispose())
  const abort = () => {
    void release()?.catch(() => {})
  }
  const check = () => {
    stop.signal.throwIfAborted()
    deps.validate(envelope)
  }
  const timeout = setTimeout(() => stop.abort(new Error('角色通信达到时限')), 180000)
  // Revocation also stops a pending provider request instead of waiting for another tool call.
  const recheck = setInterval(() => {
    try {
      check()
    } catch (error) {
      stop.abort(error)
    }
  }, 500)
  stop.signal.addEventListener('abort', abort, { once: true })
  try {
    check()
    const memory = getMailService<RoleMemoryService>(deps.host, 'pxMemoryChannels')
    const agents = getMailService<{
      withoutInitiator<T>(fn: () => Promise<T>): Promise<T>
      create(options: Record<string, unknown>): Promise<RoleMailHandle>
    }>(deps.host, 'agents')
    const cwd = join(deps.directory, 'conversations', envelope.source.conversationId)
    const channel = {
      provider: 'role-mail',
      accountId: envelope.sender.roleId,
      conversationId: envelope.source.conversationId,
      access: 'public',
      publicInstructions: '',
      workspace: cwd
    }
    mkdirSync(cwd, { recursive: true })
    memory.bind(envelope.receiverSessionId, envelope.target, channel)
    const route = getMailService<{ currentSelection(): ModelSelection | undefined }>(
      deps.host,
      'agentDefaultModel'
    ).currentSelection()
    if (!route?.provider || !route?.model) {
      throw Error('请先选择原生默认模型')
    }
    const { installModelSelection } = await import('@deepseek-ai/dsh-agent')
    handle = await agents.withoutInitiator(() =>
      agents.create({
        sessionId: envelope.receiverSessionId,
        agentOptions: {
          ...(nativeModelSelection(deps.host, envelope.receiverSessionId, route).current ?? route),
          maxTokens: 6000
        },
        meta: { cwd, origin: 'subagent' },
        signal: stop.signal,
        setup: (ctx: AgentSetupCtx) => {
          const boundary = publicInputBoundary(ctx, undefined, {
            sourceKind: 'plugin:dsh-px-role-mail',
            noticeKind: 'px-role-mail-advisory',
            label: 'role-mail: input boundary'
          })
          ctx.effect(() => installModelSelection(ctx), 'role-mail: model')
          presentNativeTools(ctx.tools, ROLE_MAIL_TOOLS)
          ctx.tools.guard((exec) => {
            try {
              check()
              if (
                !exec.agent ||
                exec.agent.session.id !== envelope.receiverSessionId ||
                !ROLE_MAIL_TOOLS.includes(exec.name)
              ) {
                return '本次角色交流只允许当前范围的历史、交流记忆、共享知识与回复'
              }
            } catch (error) {
              return mailErrorMessage(error)
            }
          })
          ctx.systemPrompt.section({
            name: 'px-role-mail',
            order: 0,
            complete: true,
            interpolate: false,
            text: ({ agent }) => {
              check()
              const role = memory.currentRole(agent)
              const senderName =
                memory.roles().find((p) => p.id === envelope.sender.roleId)?.name ?? envelope.sender.roleId
              return `你是 ${role.name}，来信者是角色 ${senderName}。\n${renderRoleExpression(role.expression, { ...memory.expressionContext(agent), participants: [envelope.sender.roleId] })}\n${ROLE_MAIL_INSTRUCTIONS}`
            }
          })
          ctx.on(
            'system-prompt/assemble',
            async (_payload, context, next) => {
              check()
              if (++requests > 8) {
                throw Error('角色通信达到请求次数限制')
              }
              const assembly = await next()
              if (context.agent) {
                boundary(context.agent.ctx, context.agent)
              }
              const assemblyTools = (assembly as unknown as { tools?: Array<{ name: string }> }).tools
              return {
                ...assembly,
                contexts: [],
                ...(Array.isArray(assemblyTools)
                  ? { tools: assemblyTools.filter((tool) => ROLE_MAIL_TOOLS.includes(tool.name)) }
                  : {})
              }
            },
            { prepend: true }
          )
          ctx.tools.register({
            name: 'role_reply',
            description: '向本次来信的角色提交一次回复。它不会提升对方的操作权限。',
            parameters: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string', minLength: 1, maxLength: 6000 } }
            },
            output: {
              schema: { type: 'string' },
              render: (_: unknown, value: string) => [{ type: 'text', text: value }]
            },
            execute: (args: { text?: unknown }, exec: RoleMailToolExec) => {
              check()
              exec.signal.throwIfAborted()
              if (
                exec.agent.session.id !== envelope.receiverSessionId ||
                typeof args.text !== 'string' ||
                !args.text.trim() ||
                args.text.length > 6000
              ) {
                throw Error('角色回复来源或内容无效')
              }
              deps.journal.reply(envelope.id, args.text)
              return JSON.stringify({
                mailId: envelope.id,
                reply: args.text,
                authority: 'peer-advice-only',
                instruction: '回复已记录，请结束本次交流。'
              })
            }
          })
          for (const definition of CONVERSATION_MEMORY_DEFINITIONS) {
            ctx.tools.register({
              ...definition,
              parameters: {
                type: 'object',
                additionalProperties: false,
                properties: definition.properties,
                required: definition.required
              },
              output: {
                schema: { type: 'string' },
                render: (_: unknown, value: string) => [{ type: 'text', text: value }]
              },
              execute: async (args: unknown, exec: RoleMailToolExec) => {
                check()
                exec.signal.throwIfAborted()
                if (exec.agent.session.id !== envelope.receiverSessionId) {
                  throw Error('角色通信的接收会话已变化')
                }
                const signal = AbortSignal.any([exec.signal, stop.signal])
                const result =
                  definition.name === 'channel_memory'
                    ? await memory.conversationNotes(envelope.receiverSessionId, args, signal)
                    : await memory.sharedKnowledge(envelope.receiverSessionId, cwd, args)
                check()
                signal.throwIfAborted()
                return JSON.stringify(result)
              }
            })
          }
          return { commit: check }
        }
      })
    )
    check()
    memory.bind(envelope.receiverSessionId, envelope.target, channel)
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    const input = createUserMessage({
      source: envelope.source,
      content: [{ type: 'text', text: envelope.text }]
    })
    check()
    handle.agent.followup(input)
    const sessions = getMailService<{ flush(session: unknown): Promise<boolean> }>(deps.host, 'sessions')
    if (!(await sessions.flush(handle.agent.session))) {
      throw Error('角色来信缺少原生持久回执')
    }
    deps.journal.admitted(envelope.id, input.id)
    await handle.agent.whenIdle()
    check()
    if (deps.journal.get(envelope.id)?.delivery !== 'replied') {
      throw Error('收件角色未提交有效回复')
    }
  } catch (error) {
    failure = error
  } finally {
    clearTimeout(timeout)
    clearInterval(recheck)
    stop.signal.removeEventListener('abort', abort)
    try {
      await release()
    } catch (error) {
      if (handle) {
        deps.unreleased.set(envelope.receiverSessionId, handle)
      }
      failure = new Error('原生接收会话清理失败：' + mailErrorMessage(error))
    }
  }
  try {
    if (!failure) {
      check()
    }
  } catch (error) {
    failure = error
  }
  try {
    deps.journal.finish(envelope.id, failure ? mailErrorMessage(failure).slice(0, 500) : undefined)
  } catch (error) {
    return { status: 'failed', detail: '通信记录未结算：' + mailErrorMessage(error).slice(0, 400) }
  }
  if (failure) {
    return {
      status: stop.signal.aborted ? 'killed' : 'failed',
      detail: mailErrorMessage(failure).slice(0, 500)
    }
  }
  return {
    status: 'completed',
    result: JSON.stringify({
      kind: 'role-reply',
      authority: 'peer-advice-only',
      mailId: envelope.id,
      sourceSessionId: envelope.sender.sessionId,
      sourceSeq: envelope.source.sourceSeq,
      recipientRoleId: envelope.target,
      text: deps.journal.get(envelope.id)!.reply,
      note: '仅为本次角色通信回复，不表示来源 Goal 或任务完成。'
    })
  }
}
