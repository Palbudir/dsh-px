import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { RoleMailJournal, type MailEnvelope } from './core/role-mail-journal'
import {
  mailConversation,
  mailDigest,
  selectMailRelation,
  type RoleMailRelation,
  type RoleMailSender
} from '../../shared/role-mail-policy'
import {
  getMailService,
  runRoleMailDelivery,
  type RoleMailAgent,
  type RoleMailContextLike,
  type RoleMailHandle,
  type RoleMailToolExec,
  type RoleMemoryService
} from './role-mail-delivery'

interface ActiveMail {
  envelope: MailEnvelope
  stop: AbortController
  done: Promise<unknown>
}
interface RoleResourcesService {
  allowsChannel(roleId: string, provider: string, target: string): boolean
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
export class NativeRoleMail {
  private readonly active = new Map<string, ActiveMail>()
  private closing = false
  private disposal?: Promise<void>
  private readonly unreleased = new Map<string, RoleMailHandle>()
  private readonly host: RoleMailContextLike
  readonly journal: RoleMailJournal
  constructor(
    host: unknown,
    private readonly directory: string,
    private readonly relations: () => RoleMailRelation[]
  ) {
    this.host = host as RoleMailContextLike
    this.journal = new RoleMailJournal(join(directory, 'mail.sqlite'))
  }
  private sender(agent: RoleMailAgent | undefined): RoleMailSender {
    const agents = getMailService<{ get(id?: string): RoleMailAgent | undefined } | undefined>(
      this.host,
      'agents'
    )
    if (!agent || agents?.get(agent.session?.id) !== agent) {
      throw Error('角色通信需要真实的当前原生会话')
    }
    const memory = getMailService<RoleMemoryService>(this.host, 'pxMemoryChannels')
    const role = memory.currentRole(agent)
    const binding = memory.inspect(agent.session.id)?.binding
    if (!binding || binding.pending || binding.roleId !== role.id || role.archived) {
      throw Error('发件角色尚未绑定或已停用')
    }
    if (binding.channel?.provider === 'role-mail') {
      throw Error('角色来信不能继续委派或自动互聊')
    }
    const project = agent.session.header.cwd
    if (!project) {
      throw Error('角色通信缺少来源工作区')
    }
    return {
      sessionId: agent.session.id,
      roleId: role.id,
      project: resolve(project),
      ...(binding.channel ? { channel: structuredClone(binding.channel) } : {})
    }
  }
  private validate(envelope: MailEnvelope): void {
    if (this.closing) {
      throw Error('角色通信已停止')
    }
    const source = getMailService<{ get(id: string): RoleMailAgent | undefined }>(this.host, 'agents').get(
      envelope.sender.sessionId
    )
    if (mailDigest(this.sender(source)) !== mailDigest(envelope.sender)) {
      throw Error('发件角色或来源受众已变化')
    }
    const relation = selectMailRelation(this.relations(), envelope.sender, envelope.target)
    if (mailDigest(relation) !== envelope.relationDigest) {
      throw Error('角色通信授权已变化')
    }
    const memory = getMailService<RoleMemoryService>(this.host, 'pxMemoryChannels')
    if (!memory.roles().some((p) => p.id === envelope.target)) {
      throw Error('收件角色已停用')
    }
    const resources = getMailService<RoleResourcesService | undefined>(this.host, 'pxRoleResources')
    if (
      !resources ||
      !resources.allowsChannel(envelope.sender.roleId, 'role-mail', envelope.target) ||
      !resources.allowsChannel(envelope.target, 'role-mail', envelope.sender.roleId)
    ) {
      throw Error('发件或收件角色的资源规则不允许本次通信')
    }
  }
  targets(execInput: unknown) {
    const exec = execInput as RoleMailToolExec
    const sender = this.sender(exec.agent)
    const memory = getMailService<RoleMemoryService>(this.host, 'pxMemoryChannels')
    return memory
      .roles()
      .filter((role) => {
        try {
          selectMailRelation(this.relations(), sender, role.id)
          const resources = getMailService<RoleResourcesService | undefined>(this.host, 'pxRoleResources')
          return (
            resources?.allowsChannel(sender.roleId, 'role-mail', role.id) === true &&
            resources.allowsChannel(role.id, 'role-mail', sender.roleId) === true
          )
        } catch {
          return false
        }
      })
      .map((role) => ({ id: role.id, name: role.name }))
  }
  receipt(execInput: unknown, id: string) {
    const exec = execInput as RoleMailToolExec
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
        from: row.envelope.sender.roleId,
        to: row.envelope.target,
        jobId: row.jobId,
        delivery: this.delivery(row),
        detail: row.detail
      }))
    }
  }
  /** Returns immediately after native registration. Tools use native jobs read/wait/kill for completion. */
  send(execInput: unknown, args: { target: string; requestId: string; text: string }) {
    const exec = execInput as RoleMailToolExec
    exec.signal.throwIfAborted()
    if (this.closing) {
      throw Error('角色通信已停止')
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
      throw Error('角色通信请求标识或正文无效')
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
      throw Error('角色通信正在处理，请先读取已有作业结果')
    }
    const id = randomUUID()
    const receiverSessionId = 'px-role-mail-' + id
    const envelope: MailEnvelope = {
      id,
      requestId: args.requestId,
      sender,
      target: args.target,
      relationDigest: mailDigest(relation),
      receiverSessionId,
      text: args.text,
      source: {
        kind: 'plugin:dsh-px-role-mail',
        version: 1,
        mailId: id,
        senderRoleId: sender.roleId,
        recipientRoleId: args.target,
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
      kind: 'px-role-mail',
      label: '与角色交流',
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
            runRoleMailDelivery(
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
        return { done, cancel: (reason?: string) => stop.abort(new Error(reason ?? '角色通信已取消')) }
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
      row.stop.abort(new Error('角色通信服务已停止'))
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
