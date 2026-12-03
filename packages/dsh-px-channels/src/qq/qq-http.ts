import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { rejectUnauthenticatedRequest, type HostAuthentication } from '../../../shared/request-trust'
import { DEFAULT_QQ_SETTINGS, QqError, type QqSettings } from './policy'
import { NativeQqSettings, parseQqSettings } from './settings'
import { QqSessionPolicy } from './session-policy'
import { inspectOneBot } from './connection'
import type { QqAttentionSettings } from './attention'
import { getHostService, type QqAgentLike, type QqHostContext, type QqMemoryService } from './qq-types'

export interface QqHttpRequest {
  method?: string
  headers?: Record<string, string | string[] | undefined>
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array | string>
}

export interface QqHttpResponse {
  writeHead(status: number, headers: Record<string, string>): unknown
  end(body: string): unknown
}

export interface QqHttpHost extends QqHostContext {
  connection: HostAuthentication
  credentials: {
    describe(ref: string): Promise<{ configured?: boolean }>
    resolve(ref: string): Promise<{ value?: unknown } | undefined>
    set(ref: string, value: string): Promise<void>
  }
  pxMemoryChannels: QqMemoryService
  webServer: {
    register(route: {
      kind: 'exact'
      path: string
      handler: (req: QqHttpRequest, res: QqHttpResponse) => Promise<void>
    }): () => void
  }
  effect(fn: () => () => void, label: string): void
}

export interface QqHttpDeps {
  ctx: QqHttpHost
  home: string
  settings: NativeQqSettings
  getCurrent(): QqSessionPolicy | undefined
  getActivationProblem(): string | undefined
  compatibleMember(): boolean
  busyAgents(accountId: string): QqAgentLike[]
}

interface HttpActionBody {
  action?: unknown
  id?: unknown
  name?: unknown
  accountId?: unknown
  revision?: unknown
  settings?: Record<string, unknown>
  secret?: unknown
  chatId?: unknown
  operation?: unknown
  offset?: unknown
  [key: string]: unknown
}

export function registerQqHttp(deps: QqHttpDeps): void {
  const { ctx, home, settings, getCurrent, getActivationProblem, compatibleMember, busyAgents } = deps
  let lastConfiguration: { revision: string; settings: QqSettings } | undefined

  const snapshot = async () => {
    let config: { revision: string; settings: QqSettings }
    try {
      config = settings.read()
      lastConfiguration = structuredClone(config)
    } catch (error) {
      const suffix =
        error instanceof QqError && error.status === 400
          ? '。请打开配置文件修复格式，原配置未覆盖。'
          : lastConfiguration
            ? '。当前暂显示上次读取的配置；重新启用后会读取实际配置。'
            : '。启用后会显示已保存的配置。'
      return {
        installed: compatibleMember(),
        componentEnabled: false,
        revision: lastConfiguration?.revision ?? '',
        settings: lastConfiguration?.settings ?? { ...DEFAULT_QQ_SETTINGS },
        credentialConfigured: false,
        personas: ctx.pxMemoryChannels.personas(),
        workspaces: [],
        active: 0,
        connection: {
          state: 'error',
          message: (error instanceof Error ? error.message : 'QQ 社区成员未就绪') + suffix
        }
      }
    }
    const compatible = compatibleMember()
    const componentEnabled = settings.componentEnabled()
    const current = getCurrent()
    const activationProblem = getActivationProblem()
    const controller = getHostService<{ selectModelForSession?: unknown }>(ctx, 'sessionController')
    const workspaceRegistry = getHostService<{ list(): Array<{ id: string; path: string }> }>(
      ctx,
      'workspaceRegistry'
    )
    const credentialConfigured = !!(
      config.settings.secretRef && (await ctx.credentials.describe(config.settings.secretRef)).configured
    )
    const connection = !componentEnabled
      ? { state: 'offline', message: 'QQ 社区组件已停用。请在“插件”页面重新启用配套的 dsh-onebot-qq。' }
      : compatible
        ? (current?.snapshot() ?? {
            state: activationProblem ? 'error' : 'offline',
            message:
              activationProblem ??
              (config.settings.enabled ? 'QQ 连接正在准备，或依赖尚未就绪' : '未开启 QQ 接入')
          })
        : {
            state: 'error',
            message: '未找到配套的 QQ 兼容成员。已保留你自行安装的版本，请按使用文档选择兼容版本后再启用。'
          }
    return {
      installed: compatible,
      componentEnabled,
      ...config,
      sessionModelSelection: typeof controller?.selectModelForSession === 'function',
      suggestedWorkspace: join(home, 'im', 'qq'),
      credentialConfigured,
      personas: ctx.pxMemoryChannels.personas(),
      workspaces: (workspaceRegistry?.list() ?? []).map((w) => ({ id: w.id, path: w.path })),
      active: busyAgents(config.settings.accountId).length,
      pendingInteractions: current?.pendingInteractions() ?? [],
      attention: current?.attentionSnapshot(),
      routing: current?.routingSnapshot(),
      connection
    }
  }

  const handleSave = async (input: HttpActionBody, state: { revision: string; settings: QqSettings }) => {
    if (!settings.componentEnabled()) {
      throw new QqError('请先在插件页面重新启用 QQ 社区组件，再修改其连接配置', 409)
    }
    if (!compatibleMember()) {
      throw new QqError('请先安装配套的 QQ 兼容成员，未修改已有插件配置', 409)
    }
    if (busyAgents(state.settings.accountId).length) {
      throw new QqError('QQ 会话仍有任务，请先等待完成或点击“停止当前任务”后再保存', 409)
    }
    if (input.revision !== state.revision) {
      throw new QqError('设置已变化，请刷新后重试', 409)
    }
    const ref = state.settings.secretRef
    const inputSettings = (input.settings ?? {}) as Record<string, unknown>
    const next = parseQqSettings({
      ...inputSettings,
      enabled: false,
      secretRef: ref
    })
    if (
      input.secret !== undefined &&
      (typeof input.secret !== 'string' ||
        !input.secret ||
        input.secret.length > 4096 ||
        /[\r\n]/.test(input.secret))
    ) {
      throw new QqError('令牌格式无效')
    }
    if (typeof input.secret === 'string' && input.secret) {
      next.secretRef = 'PX_QQ_ONEBOT_' + randomUUID().replaceAll('-', '_')
    }
    next.enabled = inputSettings.enabled as boolean
    const clean = parseQqSettings(next)
    if (clean.enabled && !ctx.pxMemoryChannels.personas().some((p) => p.id === clean.personaId)) {
      throw new QqError('所选人格已不可用，请重新选择')
    }
    if (clean.enabled && clean.model) {
      const llm = getHostService<{ resolveCallConfig(model: unknown): Promise<unknown> }>(ctx, 'llm')
      await llm!.resolveCallConfig(clean.model)
    }
    if (typeof input.secret === 'string' && input.secret) {
      await ctx.credentials.set(clean.secretRef, input.secret)
    }
    await settings.save(state.revision, clean)
    return snapshot()
  }

  const handlePost = async (input: HttpActionBody): Promise<unknown> => {
    const state = settings.read()
    const current = getCurrent()
    if (input.action === 'answer-interaction') {
      if (!current) {
        throw new QqError('QQ 接入未开启', 409)
      }
      return { message: current.answerInteraction(input) }
    }
    if (input.action === 'model-catalog') {
      const controller = getHostService<{ modelCatalog(): Promise<unknown> }>(ctx, 'sessionController')
      return controller!.modelCatalog()
    }
    if (input.action === 'create-persona') {
      return ctx.pxMemoryChannels.createPersona!(input.name)
    }
    if (input.action === 'attention') {
      if (!current) {
        throw new QqError('请先开启 QQ 接入', 409)
      }
      if (input.accountId !== state.settings.accountId) {
        throw new QqError('QQ 账号已变化，请刷新后重试', 409)
      }
      current.saveAttention(input.revision as number, input.settings as unknown as QqAttentionSettings)
      return snapshot()
    }
    if (input.action === 'persona-route' || input.action === 'persona-route-status') {
      if (!current || input.accountId !== state.settings.accountId) {
        throw new QqError('QQ 账号已变化或未开启，请刷新', 409)
      }
      if (input.action === 'persona-route-status') {
        return current.personaRouteStatus(input.chatId as string)
      }
      await current.changePersonaRoute(input)
      return snapshot()
    }
    if (input.action === 'attention-observer') {
      if (!current || !['stop', 'retry'].includes(String(input.operation ?? ''))) {
        throw new QqError('通知操作不可用', 409)
      }
      if (input.accountId !== state.settings.accountId) {
        throw new QqError('QQ 账号已变化，请刷新后重试', 409)
      }
      current.attentionObserverAction(input.operation as 'stop' | 'retry')
      return snapshot()
    }
    if (input.action === 'attention-page') {
      if (!current || input.accountId !== state.settings.accountId) {
        throw new QqError('QQ 账号已变化，请刷新后重试', 409)
      }
      return current.attentionPage(input.offset as number)
    }
    if (input.action === 'save') {
      return handleSave(input, state)
    }
    if (input.action === 'test-connection') {
      const resolved = await ctx.credentials.resolve(state.settings.secretRef)
      const token = typeof resolved?.value === 'string' ? resolved.value : ''
      const result = await inspectOneBot(state.settings.endpoint, token)
      if (result.accountId !== state.settings.accountId) {
        throw new QqError('连接成功，但登录账号与填写的 QQ 号不一致', 409)
      }
      return { ...result, message: 'QQ 账号核对通过' }
    }
    if (input.action === 'send-test') {
      if (!current) {
        throw new QqError('请先开启 QQ 接入', 409)
      }
      await current.sendTest()
      return { message: '已向第一位授权成员的私聊发送连接测试消息' }
    }
    if (input.action === 'retry-persistence') {
      if (!current) {
        throw new QqError('QQ 接入未开启', 409)
      }
      await current.retryPersistence()
      return {
        message:
          '接续记录已保存。保留的新消息将按当前模式处理；结果不确定的旧请求不会重跑，未完成的人格切换仍需恢复。'
      }
    }
    if (input.action === 'stop') {
      current?.cancelPendingInputs()
      for (const agent of busyAgents(state.settings.accountId)) {
        agent.cancel({ kind: 'user' })
      }
      return { message: '已请求停止 QQ 会话的当前回合；后台任务仍按 DSH 原生规则处理' }
    }
    throw new QqError('未知操作')
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-px-qq',
        handler: async (request, response) => {
          if (rejectUnauthenticatedRequest(request, response, ctx.connection)) {
            return
          }
          const send = (status: number, value: unknown) => {
            response.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store'
            })
            response.end(JSON.stringify(value))
          }
          try {
            if (request.method === 'GET') {
              send(200, await snapshot())
              return
            }
            if (request.method !== 'POST') {
              send(405, { error: 'Method not allowed' })
              return
            }
            const chunks: Buffer[] = []
            let length = 0
            for await (const chunk of request) {
              const bytes = Buffer.from(chunk)
              length += bytes.length
              if (length > 64000) {
                throw new QqError('设置内容过大', 413)
              }
              chunks.push(bytes)
            }
            let input: HttpActionBody
            try {
              input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as HttpActionBody
            } catch {
              throw new QqError('请求格式无效')
            }
            send(200, await handlePost(input))
          } catch (error) {
            send(error instanceof QqError ? error.status : 503, {
              error: error instanceof Error ? error.message : 'QQ 操作未完成'
            })
          }
        }
      }),
    'qq: authenticated configuration'
  )
}
