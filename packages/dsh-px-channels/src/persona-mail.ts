import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { PersonaMailJournal, type MailEnvelope } from './core/persona-mail-journal'
import {
  mailConversation,
  mailDigest,
  selectMailRelation,
  type PersonaMailRelation,
  type PersonaMailSender
} from '../../shared/persona-mail-policy'
import {
  getMailService,
  runPersonaMailDelivery,
  type PersonaMailAgent,
  type PersonaMailContextLike,
  type PersonaMailHandle,
  type PersonaMailToolExec,
  type PersonaMemoryService
} from './persona-mail-delivery'

interface ActiveMail {
  envelope: MailEnvelope
  stop: AbortController
  done: Promise<unknown>
}
interface PersonaResourcesService {
  allowsChannel(personaId: string, provider: string, target: string): boolean
}
interface NativeJobsService {
  start?(spec: {
    kind: string
    label: string
    owner: string
    toolCall?: { callId: string; rootCallId: string }
    outputLimitBytes: number
    run: (job: { id: string }) => { done: Promise<unknown>; cancel: (reason?: string) => void }
  }): string
}

/** A native Job producer, not a model loop. Each message owns one independent native receiver root. */
export class NativePersonaMail {
  private readonly active = new Map<string, ActiveMail>()
  private closing = false
  private disposal?: Promise<void>
  private readonly unreleased = new Map<string, PersonaMailHandle>()
  private readonly host: PersonaMailContextLike
  readonly journal: PersonaMailJournal
  constructor(
    host: unknown,
    private readonly directory: string,
    private readonly relations: () => PersonaMailRelation[]
  ) {
    this.host = host as PersonaMailContextLike
    this.journal = new PersonaMailJournal(join(directory, 'mail.sqlite'))
  }
  private sender(agent: PersonaMailAgent | undefined): PersonaMailSender {
    const agents = getMailService<{ get(id?: string): PersonaMailAgent | undefined } | undefined>(
      this.host,
      'agents'
    )
    if (!agent || agents?.get(agent.session?.id) !== agent) {
      throw Error('人格通信需要真实的当前原生会话')
    }
    const memory = getMailService<PersonaMemoryService>(this.host, 'pxMemoryChannels')
    const persona = memory.currentPersona(agent)
    const binding = memory.inspect(agent.session.id)?.binding
    if (!binding || binding.pending || binding.personaId !== persona.id || persona.archived) {
      throw Error('发件人格尚未绑定或已停用')
    }
    if (binding.channel?.provider === 'persona-mail') {
      throw Error('人格来信不能继续委派或自动互聊')
    }
    const project = agent.session.header.cwd
    if (!project) {
      throw Error('人格通信缺少来源工作区')
    }
    return {
      sessionId: agent.session.id,
      personaId: persona.id,
      project: resolve(project),
      ...(binding.channel ? { channel: structuredClone(binding.channel) } : {})
    }
  }
  private validate(envelope: MailEnvelope): void {
    if (this.closing) {
      throw Error('人格通信已停止')
    }
    const source = getMailService<{ get(id: string): PersonaMailAgent | undefined }>(this.host, 'agents').get(
      envelope.sender.sessionId
    )
    if (mailDigest(this.sender(source)) !== mailDigest(envelope.sender)) {
      throw Error('发件人格或来源受众已变化')
    }
    const relation = selectMailRelation(this.relations(), envelope.sender, envelope.target)
    if (mailDigest(relation) !== envelope.relationDigest) {
      throw Error('人格通信授权已变化')
    }
    const memory = getMailService<PersonaMemoryService>(this.host, 'pxMemoryChannels')
    if (!memory.personas().some((p) => p.id === envelope.target)) {
      throw Error('收件人格已停用')
    }
    const resources = getMailService<PersonaResourcesService | undefined>(this.host, 'pxPersonaResources')
    if (
      !resources ||
      !resources.allowsChannel(envelope.sender.personaId, 'persona-mail', envelope.target) ||
      !resources.allowsChannel(envelope.target, 'persona-mail', envelope.sender.personaId)
    ) {
      throw Error('发件或收件人格的资源规则不允许本次通信')
    }
  }
  targets(execInput: unknown) {
    const exec = execInput as PersonaMailToolExec
    const sender = this.sender(exec.agent)
    const memory = getMailService<PersonaMemoryService>(this.host, 'pxMemoryChannels')
    return memory
      .personas()
      .filter((persona) => {
        try {
          selectMailRelation(this.relations(), sender, persona.id)
          const resources = getMailService<PersonaResourcesService | undefined>(
            this.host,
            'pxPersonaResources'
          )
          return (
            resources?.allowsChannel(sender.personaId, 'persona-mail', persona.id) === true &&
            resources.allowsChannel(persona.id, 'persona-mail', sender.personaId) === true
          )
        } catch {
          return false
        }
      })
      .map((persona) => ({ id: persona.id, name: persona.name }))
  }
  receipt(execInput: unknown, id: string) {
    const exec = execInput as PersonaMailToolExec
    const sender = this.sender(exec.agent)
    const row = this.journal.get(id)
    if (!row || row.envelope.sender.sessionId !== sender.sessionId) {
      throw Error('此通信记录不属于当前会话')
    }
    this.validate(row.envelope)
    return {
      mailId: id,
      jobId: row.jobId,
      delivery: this.delivery(row),
      reply: row.reply,
      authority: 'peer-advice-only',
      detail: row.detail
    }
  }
  private delivery(row: { envelope: MailEnvelope; delivery: string }) {
    return !this.active.has(row.envelope.id) && ['prepared', 'admitted'].includes(row.delivery)
      ? 'uncertain'
      : row.delivery
  }
  status() {
    return {
      active: this.active.size,
      unreleased: [...this.unreleased.keys()],
      records: this.journal.recent().map((row) => ({
        mailId: row.envelope.id,
        sourceSessionId: row.envelope.sender.sessionId,
        receiverSessionId: row.envelope.receiverSessionId,
        from: row.envelope.sender.personaId,
        to: row.envelope.target,
        jobId: row.jobId,
        delivery: this.delivery(row),
        detail: row.detail
      }))
    }
  }
  /** Returns immediately after native registration. Tools use native jobs read/wait/kill for completion. */
  send(execInput: unknown, args: { target: string; requestId: string; text: string }) {
    const exec = execInput as PersonaMailToolExec
    exec.signal.throwIfAborted()
    if (this.closing) {
      throw Error('人格通信已停止')
    }
    if (this.unreleased.size) {
      throw Error('此前接收会话尚未完成清理，不能启动新的通信')
    }
    if (
      typeof args?.requestId !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,100}$/.test(args.requestId) ||
      typeof args.text !== 'string' ||
      !args.text.trim() ||
      args.text.length > 12000 ||
      args.text.includes('\0')
    ) {
      throw Error('人格通信请求标识或正文无效')
    }
    const sender = this.sender(exec.agent)
    const relation = selectMailRelation(this.relations(), sender, args.target)
    const previous = this.journal.request(sender.sessionId, args.requestId)
    if (previous) {
      if (previous.envelope.target !== args.target || previous.envelope.text !== args.text) {
        throw Error('此通信请求标识已用于其他内容')
      }
      this.validate(previous.envelope)
      return {
        mailId: previous.envelope.id,
        jobId: previous.jobId,
        delivery:
          !this.active.has(previous.envelope.id) && ['prepared', 'admitted'].includes(previous.delivery)
            ? 'uncertain'
            : previous.delivery,
        live: this.active.has(previous.envelope.id),
        replayed: false
      }
    }
    if (
      this.active.size >= 4 ||
      [...this.active.values()].filter((r) => r.envelope.sender.sessionId === sender.sessionId).length >= 2
    ) {
      throw Error('人格通信正在处理，请先读取已有作业结果')
    }
    const id = randomUUID()
    const receiverSessionId = 'px-persona-mail-' + id
    const envelope: MailEnvelope = {
      id,
      requestId: args.requestId,
      sender,
      target: args.target,
      relationDigest: mailDigest(relation),
      receiverSessionId,
      text: args.text,
      source: {
        kind: 'plugin:dsh-px-persona-mail',
        version: 1,
        mailId: id,
        senderPersonaId: sender.personaId,
        recipientPersonaId: args.target,
        sourceSessionId: sender.sessionId,
        sourceSeq: exec.agent.session.seq,
        conversationId: mailConversation(sender, args.target)
      }
    }
    this.validate(envelope)
    const jobs = getMailService<NativeJobsService | undefined>(exec.agent.ctx, 'jobs')
    if (!jobs?.start) {
      throw Error('此会话的原生后台作业服务未就绪')
    }
    const stop = new AbortController()
    const jobId = jobs.start({
      kind: 'px-persona-mail',
      label: '与人格交流',
      owner: sender.sessionId,
      ...(exec.callId && exec.rootCallId
        ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId } }
        : {}),
      outputLimitBytes: 24000,
      run: (job) => {
        // Native preflight has succeeded; a thrown insert leaves no job or model execution.
        this.journal.insert(envelope, job.id)
        const done = Promise.resolve()
          .then(() =>
            runPersonaMailDelivery(
              {
                host: this.host,
                directory: this.directory,
                journal: this.journal,
                unreleased: this.unreleased,
                validate: (env) => this.validate(env)
              },
              envelope,
              stop
            )
          )
          .finally(() => this.active.delete(id))
        this.active.set(id, { envelope, stop, done })
        return { done, cancel: (reason?: string) => stop.abort(new Error(reason ?? '人格通信已取消')) }
      }
    })
    return { mailId: id, jobId, delivery: 'prepared', live: true, replayed: false }
  }
  dispose(): Promise<void> {
    if (this.disposal) {
      return this.disposal
    }
    this.closing = true
    for (const row of this.active.values()) {
      row.stop.abort(new Error('人格通信服务已停止'))
    }
    this.disposal = (async () => {
      await Promise.allSettled([...this.active.values()].map((row) => row.done))
      try {
        await Promise.all([...this.unreleased.values()].map((handle) => handle.dispose()))
      } finally {
        this.journal.close()
      }
    })()
    return this.disposal
  }
}
