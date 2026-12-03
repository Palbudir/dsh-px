import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { PersonaExpression, PersonaInteraction } from '../../shared/persona-expression'
import { renderPersonaExpression } from '../../shared/persona-expression'
import type { SessionChannel } from '../../shared/subject-context'
import { PERSONA_MAIL_INSTRUCTIONS, PERSONA_MAIL_TOOLS } from '../../shared/persona-mail-policy'
import type { PersonaMailJournal, MailEnvelope } from './core/persona-mail-journal'
import { publicInputBoundary } from './core/public-input'
import { nativeModelSelection } from './core/native-model-selection'
import { CONVERSATION_MEMORY_DEFINITIONS } from './conversation-memory-tools'

export interface PersonaMailContextLike {
  get?: (key: string) => unknown
  [key: string]: unknown
}
export interface PersonaInfo {
  id: string
  name: string
  archived?: boolean
  expression?: PersonaExpression
}
export interface PersonaMemoryService {
  currentPersona(agent: unknown): PersonaInfo
  inspect(
    sessionId: string
  ): { binding?: { pending?: boolean; personaId: string; channel?: SessionChannel } } | undefined
  personas(): PersonaInfo[]
  bind(sessionId: string, personaId: string, channel: Record<string, unknown>): void
  expressionContext(agent: unknown): PersonaInteraction
  conversationNotes(sessionId: string, args: unknown, signal: AbortSignal): Promise<unknown>
  sharedKnowledge(sessionId: string, cwd: string, args: unknown): Promise<unknown>
}
export interface PersonaMailAgent {
  ctx: PersonaMailContextLike
  session: { id: string; seq: number; header: { cwd?: string } }
  followup(input: unknown): void
  whenIdle(): Promise<unknown>
}
export interface PersonaMailHandle {
  agent: PersonaMailAgent
  dispose(): Promise<void>
}
export interface PersonaMailToolExec {
  name: string
  agent: PersonaMailAgent
  signal: AbortSignal
  callId?: string
  rootCallId?: string
}
export interface PersonaMailDeliveryDeps {
  host: PersonaMailContextLike
  directory: string
  journal: PersonaMailJournal
  unreleased: Map<string, PersonaMailHandle>
  validate: (envelope: MailEnvelope) => void
}
type AgentContext = Parameters<typeof import('@deepseek-ai/dsh-agent').installModelSelection>[0]
type AgentSetupCtx = AgentContext & {
  effect(fn: () => unknown, label: string): void
  tools: {
    presentAs(mode: string): void
    guard(fn: (exec: PersonaMailToolExec) => string | undefined): void
    register(spec: Record<string, unknown>): void
  }
  systemPrompt: {
    section(spec: {
      name: string
      order: number
      complete: boolean
      interpolate: boolean
      text: (input: { agent: PersonaMailAgent }) => string
    }): void
  }
  on(
    event: string,
    handler: (
      payload: unknown,
      context: { agent: PersonaMailAgent },
      next: () => Promise<{ contexts: unknown[]; tools: Array<{ name: string }>; [key: string]: unknown }>
    ) => Promise<unknown>,
    options?: { prepend?: boolean }
  ): void
}
export const getMailService = <T>(ctx: PersonaMailContextLike, key: string): T =>
  (ctx.get ? ctx.get(key) : ctx[key]) as T
export const mailErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export async function runPersonaMailDelivery(
  deps: PersonaMailDeliveryDeps,
  envelope: MailEnvelope,
  stop: AbortController
): Promise<{ status: string; detail?: string; result?: string }> {
  let handle: PersonaMailHandle | undefined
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
  const timeout = setTimeout(() => stop.abort(new Error('人格通信达到时限')), 180000)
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
    const memory = getMailService<PersonaMemoryService>(deps.host, 'pxMemoryChannels')
    const agents = getMailService<{
      withoutInitiator<T>(fn: () => Promise<T>): Promise<T>
      create(options: Record<string, unknown>): Promise<PersonaMailHandle>
    }>(deps.host, 'agents')
    const cwd = join(deps.directory, 'conversations', envelope.source.conversationId)
    const channel = {
      provider: 'persona-mail',
      accountId: envelope.sender.personaId,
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
        agentOptions: { ...route, maxTokens: 6000 },
        meta: { cwd, origin: 'subagent' },
        signal: stop.signal,
        setup: (ctx: AgentSetupCtx) => {
          const boundary = publicInputBoundary(ctx, undefined, {
            sourceKind: 'plugin:dsh-px-persona-mail',
            noticeKind: 'px-persona-mail-advisory',
            label: 'persona-mail: input boundary'
          })
          ctx.effect(
            () =>
              installModelSelection(ctx, nativeModelSelection(deps.host, envelope.receiverSessionId, route)),
            'persona-mail: model'
          )
          ctx.tools.presentAs('native')
          ctx.tools.guard((exec) => {
            try {
              check()
              if (
                exec.agent.session.id !== envelope.receiverSessionId ||
                !PERSONA_MAIL_TOOLS.includes(exec.name)
              ) {
                return '本次人格交流只允许当前范围的历史、交流记忆、共享知识与回复'
              }
            } catch (error) {
              return mailErrorMessage(error)
            }
          })
          ctx.systemPrompt.section({
            name: 'px-persona-mail',
            order: 0,
            complete: true,
            interpolate: false,
            text: ({ agent }) => {
              check()
              const persona = memory.currentPersona(agent)
              const senderName =
                memory.personas().find((p) => p.id === envelope.sender.personaId)?.name ??
                envelope.sender.personaId
              return `你是 ${persona.name}，来信者是人格 ${senderName}。\n${renderPersonaExpression(persona.expression, { ...memory.expressionContext(agent), participants: [envelope.sender.personaId] })}\n${PERSONA_MAIL_INSTRUCTIONS}`
            }
          })
          ctx.on(
            'system-prompt/assemble',
            async (_payload, context, next) => {
              check()
              if (++requests > 8) {
                throw Error('人格通信达到请求次数限制')
              }
              const assembly = await next()
              boundary(context.agent.ctx, context.agent)
              return {
                ...assembly,
                contexts: [],
                tools: assembly.tools.filter((tool) => PERSONA_MAIL_TOOLS.includes(tool.name))
              }
            },
            { prepend: true }
          )
          ctx.tools.register({
            name: 'persona_reply',
            description: '向本次来信的人格提交一次回复。它不会提升对方的操作权限。',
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
            execute: (args: { text?: unknown }, exec: PersonaMailToolExec) => {
              check()
              exec.signal.throwIfAborted()
              if (
                exec.agent.session.id !== envelope.receiverSessionId ||
                typeof args.text !== 'string' ||
                !args.text.trim() ||
                args.text.length > 6000
              ) {
                throw Error('人格回复来源或内容无效')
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
              execute: async (args: unknown, exec: PersonaMailToolExec) => {
                check()
                exec.signal.throwIfAborted()
                if (exec.agent.session.id !== envelope.receiverSessionId) {
                  throw Error('人格通信的接收会话已变化')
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
      throw Error('人格来信缺少原生持久回执')
    }
    deps.journal.admitted(envelope.id, input.id)
    await handle.agent.whenIdle()
    check()
    if (deps.journal.get(envelope.id)?.delivery !== 'replied') {
      throw Error('收件人格未提交有效回复')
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
      kind: 'persona-reply',
      authority: 'peer-advice-only',
      mailId: envelope.id,
      sourceSessionId: envelope.sender.sessionId,
      sourceSeq: envelope.source.sourceSeq,
      recipientPersonaId: envelope.target,
      text: deps.journal.get(envelope.id)!.reply,
      note: '仅为本次人格通信回复，不表示来源 Goal 或任务完成。'
    })
  }
}
