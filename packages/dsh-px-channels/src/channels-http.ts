import type { IncomingMessage } from 'node:http'
import { rejectUnauthenticatedRequest, type HostAuthentication } from '../../shared/request-trust'
import type { SessionChannel } from '../../shared/subject-context'
import { readJsonBody } from './http'
import type { ChannelSupervisor } from './core/channel-supervisor'
import { findConnectorBot, officialImBotSummary, type OfficialImConnectorService } from './core/official-im'
import {
  ChannelError,
  channelRoute,
  type ChannelAccount,
  type NativeChannelSettings
} from './channel-settings'
import type { FeishuChannel } from './feishu-channel'
import type { FeishuTasks } from './feishu-tasks'

export interface ChannelsHttpResponse {
  writeHead(status: number, headers: Record<string, string>): unknown
  end(body: string): unknown
}
export interface ChannelsMemoryService {
  inspect(
    sessionId?: string
  ):
    | { binding?: { pending?: boolean; purpose?: string; roleId: string; channel?: SessionChannel } }
    | undefined
  roles(): Array<{ id: string; [key: string]: unknown }>
  channelBindings(accountId: string, provider: string): Array<{ channel: { conversationId: string } }>
}
export interface ChannelsHttpHost {
  connection: HostAuthentication
  webServer: {
    register(route: {
      kind: 'exact'
      path: string
      handler: (req: IncomingMessage, res: ChannelsHttpResponse) => Promise<void>
    }): () => void
  }
  effect(fn: () => () => void, label: string): void
  get?: (name: string) => unknown
  [key: string]: unknown
}
export interface ChannelsHttpDeps {
  host: ChannelsHttpHost
  runtimes: Map<string, FeishuChannel>
  tasks: Map<string, FeishuTasks>
  failures: Map<string, string>
  routeLocks: Set<string>
  routeKey: (account: string, chat: string) => string
  getSettings: () => NativeChannelSettings | undefined
  getAvailable: () => boolean
  getImConnector: () => OfficialImConnectorService | undefined
  getMemory: () => ChannelsMemoryService | undefined
  getSupervisor: () => ChannelSupervisor<ChannelAccount, FeishuChannel> | undefined
  synchronise: () => void
}
interface ChannelHttpBody {
  type?: unknown
  accountId?: unknown
  conversationId?: unknown
  roleId?: unknown
  stopPending?: unknown
  revision?: unknown
  restart?: unknown
  configuration?: unknown
  taskId?: unknown
  action?: unknown
  id?: unknown
  decision?: unknown
  [key: string]: unknown
}

const sendJson = (res: ChannelsHttpResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

export function registerChannelsHttp(deps: ChannelsHttpDeps): void {
  const { host, runtimes, tasks, failures, routeLocks, routeKey } = deps
  host.effect(
    () =>
      host.webServer.register({
        kind: 'exact',
        path: '/dsh-px-channels',
        handler: async (req, res) => {
          if (rejectUnauthenticatedRequest(req, res, host.connection)) {
            return
          }
          try {
            const settings = deps.getSettings()
            const imConnector = deps.getImConnector()
            const memory = deps.getMemory()
            const supervisor = deps.getSupervisor()
            if (!settings) {
              throw new ChannelError('原生渠道配置服务尚未就绪', 503)
            }
            const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
            if (req.method === 'GET' && parsedUrl.searchParams.has('describe')) {
              const id = parsedUrl.searchParams.get('describe')
              if (!id || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) {
                throw new ChannelError('机器人标识无效')
              }
              if (!imConnector) {
                throw new ChannelError('官方 IM 连接器服务未就绪', 503)
              }
              const bot = findConnectorBot(imConnector, id)
              const summary = bot ? officialImBotSummary(bot, imConnector.state(bot.id)) : undefined
              if (!summary) {
                throw new ChannelError('未在官方 IM 连接器中找到该机器人或平台暂不支持', 404)
              }
              return sendJson(res, 200, {
                accountId: summary.botId,
                connectorId: summary.connectorId,
                provider: summary.channel,
                platform: summary.platform,
                name: summary.label.slice(0, 200) || summary.botId,
                appId: summary.appId,
                fingerprint: summary.fingerprint,
                enabled: summary.enabled,
                connected: summary.connected,
                stateKind: summary.stateKind,
                supported: true,
                reception: {
                  mode: 'im-waterfall',
                  active: runtimes.get(summary.botId)?.connected() === true
                }
              })
            }
            if (req.method === 'GET') {
              let accounts: Array<NonNullable<ReturnType<typeof officialImBotSummary>>> = []
              let discoveryError: string | undefined
              try {
                accounts = imConnector
                  ? imConnector
                      .list()
                      .map((bot) => officialImBotSummary(bot, imConnector.state(bot.id)))
                      .filter(
                        (item): item is NonNullable<ReturnType<typeof officialImBotSummary>> =>
                          item !== undefined
                      )
                  : []
              } catch (error) {
                discoveryError = error instanceof Error ? error.message : '无法读取官方 IM 机器人列表'
              }
              const currentSettings = settings.read()
              return sendJson(res, 200, {
                ...currentSettings,
                available: deps.getAvailable(),
                roles: memory?.roles() ?? [],
                accounts,
                discoveryError,
                runtimes: [...runtimes.values()].map((runtime) => runtime.status()),
                activities: [...tasks].map(([accountId, task]) => ({ accountId, ...task.status() })),
                knownChats: currentSettings.configuration.accounts.map((account) => ({
                  accountId: account.accountId,
                  conversations: (() => {
                    const known = new Map(
                      (runtimes.get(account.accountId)?.inbox.conversations(500) ?? []).map((row) => [
                        row.conversationId,
                        row
                      ])
                    )
                    for (const row of memory?.channelBindings(account.accountId, account.provider) ?? []) {
                      if (!known.has(row.channel.conversationId)) {
                        known.set(row.channel.conversationId, {
                          conversationId: row.channel.conversationId,
                          kind: 'saved'
                        })
                      }
                    }
                    return [...known.values()].slice(0, 500)
                  })()
                })),
                failures: [...failures].map(([id, error]) => ({ id, error }))
              })
            }
            if (req.method !== 'POST') {
              return sendJson(res, 405, { error: '请使用 GET 或 POST' })
            }
            if (req.headers['x-dsh-px-request'] !== '1') {
              throw new ChannelError('请从本机渠道页面提交', 403)
            }
            const body = (await readJsonBody(req)) as ChannelHttpBody
            if (body.type === 'change-route') {
              const snapshot = settings.read()
              const account = snapshot.configuration.accounts.find((row) => row.accountId === body.accountId)
              if (
                !account ||
                typeof body.conversationId !== 'string' ||
                (body.roleId !== null && typeof body.roleId !== 'string') ||
                body.stopPending !== true
              ) {
                throw new ChannelError('请选择聊天和角色，并确认停止旧输入后新建会话')
              }
              const runtime = runtimes.get(account.accountId)
              const task = tasks.get(account.accountId)
              const chat = body.conversationId
              if (
                !runtime?.inbox.hasConversation(chat) &&
                !(memory?.channelBindings(account.accountId, account.provider) ?? []).some(
                  (r) => r.channel.conversationId === chat
                )
              ) {
                throw new ChannelError('只能配置当前账号已经识别的聊天', 403)
              }
              const role = body.roleId ?? account.roleId
              const resources = (host.get ? host.get('pxRoleResources') : host.pxRoleResources) as
                { allowsChannel(roleId: string, provider: string, accountId: string): boolean } | undefined
              if (
                !memory?.roles().some((p) => p.id === role) ||
                resources?.allowsChannel(role, account.provider, account.accountId) !== true
              ) {
                throw new ChannelError('目标角色不可用或没有此账号的使用权', 403)
              }
              const key = routeKey(account.accountId, chat)
              if (routeLocks.has(key)) {
                throw new ChannelError('此聊天正在更改路由', 409)
              }
              routeLocks.add(key)
              try {
                const busy = [...(runtime?.routingBusy(chat) ?? []), ...(task?.routingBusy(chat) ?? [])]
                if (busy.length) {
                  throw new ChannelError('请先结束或停止此聊天的工作：' + busy.join('；'), 409)
                }
                const previous = channelRoute(account, chat)
                const saved = await settings.changeRoute(
                  String(body.revision ?? ''),
                  account.accountId,
                  chat,
                  body.roleId,
                  body.restart === true
                )
                const next = channelRoute(
                  saved.configuration.accounts.find((row) => row.accountId === account.accountId)!,
                  chat
                )
                if (previous.roleId !== next.roleId || previous.routeRevision !== next.routeRevision) {
                  runtime?.inbox.retireRouteInputs(chat, previous)
                  task?.inbox.retireRouteInputs(chat, previous)
                  deps.synchronise()
                }
                return sendJson(res, 200, saved)
              } finally {
                routeLocks.delete(key)
                runtime?.refreshAttention()
              }
            }
            if (body.type === 'save') {
              const saved = await settings.save(body.revision as string, body.configuration)
              deps.synchronise()
              return sendJson(res, 200, saved)
            }
            const accountId = typeof body.accountId === 'string' ? body.accountId : ''
            if (body.type === 'answer-interaction' || body.type === 'stop-task') {
              const task = tasks.get(accountId)
              if (!task) {
                throw new ChannelError('此任务协调器未运行', 409)
              }
              if (body.type === 'answer-interaction') {
                return sendJson(res, 200, {
                  message: task.answerInteraction(body as { id: string; [key: string]: unknown })
                })
              }
              if (typeof body.taskId !== 'string') {
                throw new ChannelError('任务标识无效')
              }
              await task.stopTask(body.taskId)
              return sendJson(res, 200, { stopped: true })
            }
            if (body.type === 'stop') {
              if (typeof body.accountId !== 'string') {
                throw new ChannelError('账号无效')
              }
              await tasks.get(body.accountId)?.pause()
              if (supervisor) {
                await supervisor.pause(body.accountId)
              }
              return sendJson(res, 200, { stopped: true, persistent: false })
            }
            if (body.type === 'attention-observer') {
              const runtime = runtimes.get(accountId)
              if (!runtime || (body.action !== 'stop' && body.action !== 'retry')) {
                throw new ChannelError('通知判断操作无效或渠道未运行', 409)
              }
              if (body.action === 'stop') {
                runtime.attention.stop()
              } else {
                runtime.attention.retry()
              }
              return sendJson(res, 200, { accepted: true })
            }
            if (body.type === 'retry-account') {
              const snapshot = settings.read()
              if (
                !supervisor ||
                !snapshot.componentEnabled ||
                !snapshot.configuration.accounts.some(
                  (row) => row.accountId === body.accountId && row.enabled
                )
              ) {
                throw new ChannelError('账号接收未启用或服务未就绪', 409)
              }
              tasks.get(accountId)?.retryAdmission()
              tasks.get(accountId)?.resumeReception()
              supervisor.retry(accountId)
              return sendJson(res, 200, { accepted: true })
            }
            if (body.type === 'retry-task-admission') {
              const task = tasks.get(accountId)
              if (!task) {
                throw new ChannelError('任务协调器未运行', 409)
              }
              task.retryAdmission()
              return sendJson(res, 200, { accepted: true })
            }
            if (body.type === 'resolve-task-reply') {
              const task = tasks.get(accountId)
              if (!task) {
                throw new ChannelError('任务协调器未运行', 409)
              }
              if (
                typeof body.id !== 'string' ||
                typeof body.revision !== 'string' ||
                (body.decision !== 'sent' && body.decision !== 'release')
              ) {
                throw new ChannelError('回复核对参数无效')
              }
              task.resolveReply(body.id, body.revision, body.decision)
              return sendJson(res, 200, { accepted: true })
            }
            if (body.type === 'reconcile' || body.type === 'resolve-reply' || body.type === 'retry') {
              const runtime = runtimes.get(accountId)
              if (!runtime) {
                throw new ChannelError('此账号的接收方未运行', 409)
              }
              if (body.type === 'reconcile') {
                void runtime.reconcile()
              } else {
                if (typeof body.id !== 'string' || !body.id || body.id.length > 200) {
                  throw new ChannelError('记录标识无效')
                }
                if (body.type === 'retry') {
                  runtime.retry(body.id)
                } else {
                  if (
                    typeof body.revision !== 'string' ||
                    (body.decision !== 'sent' && body.decision !== 'release')
                  ) {
                    throw new ChannelError('回复核对参数无效')
                  }
                  runtime.resolveReply(body.id, body.revision, body.decision)
                }
              }
              return sendJson(res, 200, { accepted: true })
            }
            throw new ChannelError('未知渠道管理操作')
          } catch (error: unknown) {
            const message =
              error instanceof Error ? error.message : (error as { message?: string } | undefined)?.message
            sendJson(res, error instanceof ChannelError ? error.status : 500, {
              error: message ?? '渠道服务不可用'
            })
          }
        }
      }),
    'channels: authenticated settings API'
  )
}
