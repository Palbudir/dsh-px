import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import qqCommunity from '../../../../config/qq-community.json'
import { QQ_CONVERSATION_TOOLS } from '../../../shared/channel-source'
import type { SessionChannel } from '../../../shared/subject-context'
import { QqError } from './policy'
import { NativeQqSettings, parseQqSettings } from './settings'
import { QqSessionPolicy } from './session-policy'
import { QqReceipts } from './receipts'
import { QqAttentionInbox } from './attention-inbox'
import { publicToolBoundaryError } from '../channels-attention'
import { registerInternalChannelPreset, type AgentPresetsRegistryLike } from '../core/internal-presets'
import { getHostService, type QqAgentLike, type QqMemoryBinding, type QqToolExec } from './qq-types'
import { registerQqHttp, type QqHttpHost } from './qq-http'

const QQ_STORAGE_NAME = 'dsh-px-qq'

interface QqAudiencePolicies {
  register(
    provider: string,
    policy: {
      section: string
      check: (exec: QqToolExec, binding: QqMemoryBinding & { channel: SessionChannel }) => string | undefined
    }
  ): () => void
}

interface QqToolsScope {
  effect(fn: () => () => void, label: string): void
  tools: {
    register(spec: Record<string, unknown>): () => void
  }
  systemPrompt: {
    context(spec: { name: string; order: number; text: (input: { agent?: unknown }) => string }): () => void
  }
}

interface QqHost extends QqHttpHost {
  configEditor: unknown
  agentPresets: AgentPresetsRegistryLike
  pxAudiencePolicies: QqAudiencePolicies
  inject(deps: string[], fn: (scope: unknown) => unknown): void
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }): void
  provide(name: string, service: unknown): void
}

interface QqOwnerScope {
  effect(fn: () => () => Promise<void>, label: string): void
}

interface QqPackageManifest {
  name?: string
  version?: string
  dshPx?: {
    compatibility?: string
    upstreamIntegrity?: string
    upstreamCommit?: string
  }
}

export function registerQq(ctx: unknown): void {
  const host = ctx as QqHost
  host.inject(
    [
      'configEditor',
      'credentials',
      'agentPresets',
      'connection',
      'webServer',
      'pxMemoryChannels',
      'pxContextPolicy',
      'pxAudiencePolicies'
    ],
    (injected) => activateQqHost(injected as QqHost)
  )
}

async function activateQqHost(ctx: QqHost): Promise<void> {
  const home = process.env.DSH_HOME
  if (!home) {
    throw new Error('DSH_HOME 未设置')
  }
  const settings = new NativeQqSettings(ctx.configEditor)
  const receipts = new QqReceipts(join(home, 'storages', QQ_STORAGE_NAME, 'receipts.json'))
  let current: QqSessionPolicy | undefined
  let activationProblem: string | undefined

  ctx.effect(
    () =>
      ctx.pxAudiencePolicies.register('qq', {
        section: 'px-qq-public-role',
        check: (exec, binding) => {
          if (binding.channel.task) {
            if (!current?.canRunGroupTask(exec.agent?.session.id)) {
              return '群任务授权不可用，请检查 QQ 接入与授权成员'
            }
            return undefined
          }
          const denied = publicToolBoundaryError(
            exec.name ?? '',
            ['qq_public_knowledge', 'qq_task', ...QQ_CONVERSATION_TOOLS],
            'QQ '
          )
          if (denied) {
            return denied
          }
          if (exec.name === 'qq_task' && !current?.canDelegate(exec, binding.channel)) {
            return '当前 QQ 请求没有私有任务授权'
          }
          return undefined
        }
      }),
    'qq: public execution policy'
  )

  ctx.on('agent/created', (payload) => {
    const record = payload as { agent?: unknown } | undefined
    current?.created(record?.agent)
  })
  ctx.on('session/event', (session, event) => {
    current?.event(session, event)
  })
  for (const [event, kind] of [
    ['approval/request', 'approval'],
    ['user-questions/request', 'question']
  ] as const) {
    ctx.on(
      event,
      (request, next) => {
        const proceed = next as () => Promise<unknown>
        return current ? current.interaction(kind, request, proceed) : proceed()
      },
      { prepend: true }
    )
  }

  const compatibleMember = (): boolean => {
    try {
      const require = createRequire(import.meta.url)
      const raw = readFileSync(require.resolve('dsh-onebot-qq/package.json'), 'utf8')
      const manifest = JSON.parse(raw) as QqPackageManifest
      return (
        manifest.name === qqCommunity.name &&
        manifest.version === qqCommunity.derivedVersion &&
        manifest.dshPx?.compatibility === 'qq-v1' &&
        manifest.dshPx?.upstreamIntegrity === qqCommunity.integrity &&
        manifest.dshPx?.upstreamCommit === qqCommunity.sourceCommit
      )
    } catch {
      return false
    }
  }

  const ownedAgents = (accountId: string): QqAgentLike[] => {
    const ids = new Set(ctx.pxMemoryChannels.channelBindings(accountId).map((b) => b.sessionId))
    const agents = getHostService<{ list(): QqAgentLike[] }>(ctx, 'agents')
    return (agents?.list() ?? []).filter((a) => ids.has(a.session.id))
  }

  const busyAgents = (accountId: string): QqAgentLike[] =>
    ownedAgents(accountId).filter(
      (a) => a.status === 'running' || a.inbox.nextTurn.length || a.inbox.nextStep.length
    )

  let hostDisposed = false
  ctx.effect(
    () => () => {
      hostDisposed = true
    },
    'qq: host lifetime'
  )

  let publicPreset: Promise<void> | undefined
  const ensurePublicPreset = (): Promise<void> =>
    (publicPreset ??= (async () => {
      if (hostDisposed) {
        throw new QqError('QQ 宿主已停止', 503)
      }
      const preset = await registerInternalChannelPreset(ctx.agentPresets, {
        id: 'px-qq-public',
        name: 'QQ 公共交流（渠道管理）',
        description: '由 QQ 渠道创建，只使用当前聊天和共享知识；普通新会话无需选择此预设。',
        plugins: [
          { id: 'px-qq-audience', name: 'dsh-px-channels', config: { publicQq: true } },
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { prefix: 'Follow the configured role and the current conversation context.' }
          },
          { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
          { id: 'role-mail-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
          {
            id: 'compaction',
            name: 'cordis:group',
            group: true,
            isolate: { compaction: true },
            config: [
              { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
              { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' }
            ]
          }
        ]
      })
      if (hostDisposed) {
        await preset()
        throw new QqError('QQ 宿主已停止', 503)
      }
      ctx.effect(() => preset, 'qq: public native preset')
    })().catch((error) => {
      publicPreset = undefined
      throw error
    }))

  ctx.provide('pxQq', {
    attention: (args: unknown, exec: unknown) => {
      if (!current) {
        throw new QqError('QQ 接入未开启', 409)
      }
      return current.attentionAction(args, exec)
    },
    conversation: (tool: string, args: unknown, exec: unknown) => {
      if (!current) {
        throw new QqError('QQ 接入未开启', 409)
      }
      return current.conversationAction(tool, args, exec)
    },
    version: 1,
    authority: (agent: unknown, messages: unknown[]) => current?.authority(agent, messages),
    canRunGroupTask: (sessionId: string) => current?.canRunGroupTask(sessionId) ?? false,
    workspace: (chatId: string) => current?.workspace(chatId),
    canDelegate: (exec: unknown, channel: SessionChannel, requestMessageId?: unknown) =>
      current?.canDelegate(exec, channel, requestMessageId) ?? false,
    delegate: (exec: unknown, channel: SessionChannel, requestMessageId?: unknown) => {
      if (!current) {
        throw new QqError('QQ 接入已关闭，未投递任务', 409)
      }
      return current.delegate(exec, channel, requestMessageId)
    },
    proactiveTargets: (roleId: string) => current?.proactivePrivateTargets(roleId) ?? [],
    deliverProactiveReport: (roleId: string, conversationId: string, text: string) =>
      current
        ? current.deliverProactiveReport(roleId, conversationId, text)
        : Promise.resolve({ delivered: false, detail: 'QQ 接入未开启' }),
    activate: async (rawOwner: unknown, raw: unknown) => {
      const owner = rawOwner as QqOwnerScope
      activationProblem = undefined
      let created: QqSessionPolicy | undefined
      try {
        const configuration = parseQqSettings(raw ?? {})
        if (!configuration.enabled) {
          return undefined
        }
        await receipts.ready()
        if (!compatibleMember()) {
          throw new QqError('当前 QQ 社区成员不是配套的 PX 兼容版本，已保留原安装与配置', 409)
        }
        await ensurePublicPreset()
        if (!ctx.pxMemoryChannels.roles().some((p) => p.id === configuration.roleId)) {
          throw new QqError('请选择仍可用的 QQ 角色', 409)
        }
        if (configuration.model) {
          const llm = getHostService<{ resolveCallConfig(model: unknown): Promise<unknown> }>(ctx, 'llm')
          await llm!.resolveCallConfig(configuration.model)
        }
        const token = (await ctx.credentials.resolve(configuration.secretRef))?.value
        if (typeof token !== 'string' || !token || /[\r\n]/.test(token)) {
          throw new QqError('QQ 连接令牌不可用，请重新配置')
        }
        mkdirSync(configuration.workspace, { recursive: true })
        const inboxPath = join(
          home,
          'storages',
          QQ_STORAGE_NAME,
          'inbox-' + configuration.accountId + '.sqlite'
        )
        const inbox = new QqAttentionInbox(inboxPath, configuration.accountId)
        let policy: QqSessionPolicy
        try {
          policy = new QqSessionPolicy(ctx, configuration, receipts, inbox)
        } catch (error) {
          inbox.close()
          throw error
        }
        created = policy
        current = policy
        owner.effect(
          () => () => {
            const stopped = policy.dispose()
            if (current === policy) {
              current = undefined
            }
            return stopped
          },
          'qq: scoped channel policy'
        )
        return Object.assign(policy, {
          nativeConfig: (base: Record<string, unknown>) => ({
            ...base,
            mode: 'forward',
            url: configuration.endpoint,
            accessToken: token,
            botQQ: configuration.accountId,
            workspacePath: configuration.workspace,
            agentPreset: '',
            mediaDir: join(home, 'storages', QQ_STORAGE_NAME, 'channel'),
            dmPolicy: 'open',
            allowAllUsers: true,
            allowFrom: [],
            adminUsers: configuration.authorizedUsers,
            restrictedMemberPrefix: '普通成员：可交流，不可发起本机任务',
            groupPolicy: 'open',
            groupAllowFrom: [],
            requireMention: false,
            rateLimitPerMinute: 0,
            ignoreSelf: true,
            interimMessages: false,
            interimRecall: false,
            textImageThreshold: 0,
            sttEnabled: false,
            newMessagePolicy: 'queue',
            autoSteerPolicy: 'admin',
            injectEnabled: false,
            recordInbound: false,
            traceEnabled: false,
            logLevel: 'warn'
          })
        })
      } catch (error) {
        void created?.dispose()
        if (created && current === created) {
          current = undefined
        }
        activationProblem = (error instanceof Error ? error.message : 'QQ 配置未能激活').slice(0, 500)
        return undefined
      }
    }
  })

  ctx.inject(['tools', 'systemPrompt'], (rawScope) => {
    const scope = rawScope as QqToolsScope
    scope.effect(
      () =>
        scope.tools.register({
          name: 'qq_attention',
          description:
            '查看 QQ 收件概览，临时打开聊天、切换模式，或用 mute/unmute 关闭/恢复某个群的提醒。省略时有效期十分钟；不改变任务权限。专注或已关注聊天仍会阅读，@ 是否穿透免打扰遵循用户设置。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['action'],
            properties: {
              action: { type: 'string', enum: ['status', 'open', 'mode', 'mute', 'unmute', 'restore'] },
              chatId: { type: 'string' },
              mode: { type: 'string', enum: ['normal', 'focus', 'notifications'] },
              minutes: {
                type: 'integer',
                minimum: 1,
                maximum: 30,
                description: '临时调整时长，省略为十分钟'
              },
              reason: { type: 'string', maxLength: 200 }
            }
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }]
          },
          execute: (args: unknown, exec: unknown) => {
            if (!current) {
              throw new QqError('QQ 接入未开启', 409)
            }
            return current.attentionAction(args, exec)
          }
        }),
      'qq: private attention controls'
    )
    scope.effect(
      () =>
        scope.systemPrompt.context({
          name: 'px-qq-notifications',
          order: 900,
          text: ({ agent }) => (agent ? (current?.notificationContext(agent) ?? '') : '')
        }),
      'qq: private notification context'
    )
  })

  registerQqHttp({
    ctx,
    home,
    settings,
    getCurrent: () => current,
    getActivationProblem: () => activationProblem,
    compatibleMember,
    busyAgents
  })
}
