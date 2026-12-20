import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ChannelSupervisor } from './core/channel-supervisor'
import { registerInternalChannelPreset, type AgentPresetsRegistryLike } from './core/internal-presets'
import {
  createOfficialImRouter,
  findConnectorBot,
  type OfficialImConnectorService,
  type OfficialImIntake,
  type OfficialImRouterHost,
  type OfficialImService
} from './core/official-im'
import { NativeChannelSettings, ChannelError, type ChannelAccount } from './channel-settings'
import { FeishuChannel } from './feishu-channel'
import { FeishuTasks } from './feishu-tasks'
import type { FeishuPendingMessage } from './feishu-session-runner'
import { registerChannelsHttp, type ChannelsHttpHost, type ChannelsMemoryService } from './channels-http'
import {
  registerChannelAttentionTools,
  registerChannelAudiencePolicy,
  type ChannelsAgentLike
} from './channels-attention'
import { createScheduleProactiveBridge } from './core/schedule-proactive-delivery'
import { buildWorkspaceMediaFragment } from './core/official-im-media'

interface ChannelsPluginContext {
  inject(deps: string[], fn: (host: unknown) => unknown): void
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }): void
  provide(name: string, service: unknown): void
}
interface RuntimeChannelsHost {
  configEditor: unknown
  pxMemoryChannels: ChannelsMemoryService
  agentPresets: AgentPresetsRegistryLike
  effect(fn: () => () => Promise<void> | void, label: string): void
  inject(deps: string[], fn: (transportHost: unknown) => unknown): void
}
interface TransportChannelsHost extends OfficialImRouterHost {
  im: OfficialImService
  imConnector: OfficialImConnectorService
  effect(fn: () => () => Promise<void> | void, label: string): void
}

/** Optional channel services never prevent the workbench's file/context/diagnostic services from loading. */
export function registerChannels(ctxInput: unknown): void {
  const ctx = ctxInput as ChannelsPluginContext
  ctx.inject(['pxAudiencePolicies'], (host) => registerChannelAudiencePolicy(host))

  const runtimes = new Map<string, FeishuChannel>()
  const tasks = new Map<string, FeishuTasks>()
  const failures = new Map<string, string>()
  const routeLocks = new Set<string>()
  const routeKey = (account: string, chat: string) => JSON.stringify([account, chat])
  let settings: NativeChannelSettings | undefined
  let available = false
  let imService: OfficialImService | undefined
  let imConnector: OfficialImConnectorService | undefined
  let memory: ChannelsMemoryService | undefined
  let supervisor: ChannelSupervisor<ChannelAccount, FeishuChannel> | undefined
  let synchronise: (() => void) | undefined

  ctx.on('px/channels-settings', () => synchronise?.())
  ctx.on(
    'agent/created',
    (payload) => {
      const { agent } = payload as { agent: ChannelsAgentLike }
      for (const task of tasks.values()) {
        task.created(agent)
      }
    },
    { prepend: true }
  )
  ctx.on('session/event', (session, event) => {
    for (const task of tasks.values()) {
      task.event(session, event)
    }
  })
  ctx.on('agent/disposed', (payload) => {
    const { agent } = payload as { agent: ChannelsAgentLike }
    for (const task of tasks.values()) {
      task.disposed(agent)
    }
  })
  for (const [event, kind] of [
    ['approval/request', 'approval'],
    ['user-questions/request', 'question']
  ] as const) {
    ctx.on(
      event,
      (requestInput, nextInput) => {
        const request = requestInput as { agent: ChannelsAgentLike }
        const next = nextInput as () => Promise<unknown>
        const task = [...tasks.values()].find((row) => row.owns(request.agent))
        return task ? task.interaction(kind, request, next) : next()
      },
      { prepend: true }
    )
  }

  ctx.provide('pxChannels', {
    version: 1,
    routeAvailable: (account: string, chat: string) => !routeLocks.has(routeKey(account, chat)),
    taskAllowed: (agent: ChannelsAgentLike) => [...tasks.values()].some((row) => row.owns(agent)),
    prepareTaskStep: async (agent: ChannelsAgentLike, messages: Array<{ source?: { kind?: string } }>) => {
      const account = memory?.inspect(agent.id)?.binding?.channel?.accountId
      return account ? (await tasks.get(account)?.prepareStep(agent, messages)) === true : false
    },
    taskAuthority: (agent: ChannelsAgentLike, pending: FeishuPendingMessage[]) =>
      [...runtimes.values()].find((row) => row.owns(agent))?.taskAuthority(agent, pending),
    tool: (name: string, args: unknown, exec: { agent: ChannelsAgentLike }) => {
      const runtime = [...runtimes.values()].find((row) => row.owns(exec.agent))
      if (!runtime) {
        throw new ChannelError('此会话的渠道接入未运行', 503)
      }
      return runtime.tool(name, args, exec)
    },
    sendTaskFile: async (
      agent: ChannelsAgentLike,
      args: { path?: string; caption?: string },
      signal: AbortSignal
    ) => {
      const task = [...tasks.values()].find((row) => row.owns(agent))
      if (!task) {
        throw new ChannelError('只有已授权的渠道任务会话可发送工作区文件', 403)
      }
      const channel = memory?.inspect(agent.id)?.binding?.channel
      const runtime = channel?.accountId ? runtimes.get(channel.accountId) : undefined
      const rootSessionId = channel?.task?.rootSessionId
      if (!runtime?.connected() || !channel?.workspace || !rootSessionId) {
        throw new ChannelError('当前渠道暂未连接或缺少任务工作区，无法发送文件', 503)
      }
      const origin = task.origin(agent, false)
      const taskWorkspace = join(channel.workspace, 'tasks', rootSessionId)
      const media = buildWorkspaceMediaFragment(taskWorkspace, String(args?.path ?? ''), args?.caption)
      return runtime.deliverMedia(origin, agent.id, media, signal)
    }
  })

  ctx.provide(
    'pxScheduleChannels',
    createScheduleProactiveBridge({
      ctx,
      runtimes,
      getSettings: () => settings,
      getIm: () => imService,
      getImConnector: () => imConnector
    })
  )

  ctx.inject(['configEditor'], (hostInput) => {
    const host = hostInput as { configEditor: unknown; effect(fn: () => () => void, label: string): void }
    const current = new NativeChannelSettings(host.configEditor)
    settings = current
    host.effect(
      () => () => {
        if (settings === current) {
          settings = undefined
        }
      },
      'channels: native profile configuration'
    )
  })

  ctx.inject(['tools', 'systemPrompt'], (host) => registerChannelAttentionTools(host, runtimes, () => memory))

  ctx.inject(
    [
      'configEditor',
      'pxMemoryChannels',
      'pxRoleResources',
      'agents',
      'agentPresets',
      'agentDefaultModel',
      'sessionProjections',
      'sessions',
      'sessionPersistence',
      'sessionController',
      'workspaceController',
      'workspaceRegistry'
    ],
    async (hostInput) => {
      const host = hostInput as RuntimeChannelsHost
      const ownSettings = new NativeChannelSettings(host.configEditor)
      const home = process.env.DSH_HOME
      if (!home) {
        failures.set('configuration', 'DSH_HOME 未设置')
        return
      }
      memory = host.pxMemoryChannels
      let disposedBeforeReady = false
      host.effect(
        () => () => {
          disposedBeforeReady = true
        },
        'channels: preset registration guard'
      )
      let preset: (() => Promise<void>) | void
      try {
        preset = await registerInternalChannelPreset(host.agentPresets, {
          id: 'px-channel-public',
          name: '公共渠道交流（渠道管理）',
          description: '由渠道创建，固定角色与聊天受众，普通新会话无需选择。',
          plugins: [
            { id: 'px-channel-audience', name: 'dsh-px-channels', config: { publicChannel: true } },
            {
              id: 'persona',
              name: '@deepseek-ai/dsh-persona',
              config: { prefix: 'Follow the configured role and current conversation context.' }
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
      } catch (error) {
        failures.set('preset', String(error))
        return
      }
      if (disposedBeforeReady) {
        await preset?.()
        return
      }
      const directory = join(home, 'storages', 'dsh-px-channels')
      const currentAccount = (id: string) => {
        const latest = ownSettings.read()
        return latest.componentEnabled
          ? latest.configuration.accounts.find((row) => row.accountId === id)
          : undefined
      }
      let transportSync: (() => void) | undefined
      let closing = false
      const acquisitions = new Map<string, Promise<FeishuTasks>>()
      const acquire = (account: ChannelAccount): Promise<FeishuTasks> => {
        const pending = acquisitions.get(account.accountId)
        if (pending) {
          return pending.then((task) => (task.matches(account) ? task : acquire(account)))
        }
        const work = (async () => {
          if (closing) {
            throw new ChannelError('任务协调器正在停止', 409)
          }
          const latest = currentAccount(account.accountId)
          if (
            !latest?.enabled ||
            latest.fingerprint !== account.fingerprint ||
            latest.routeRevision !== account.routeRevision ||
            latest.roleId !== account.roleId
          ) {
            throw new ChannelError('渠道配置已被后续修改取代', 409)
          }
          let task = tasks.get(account.accountId)
          if (task && !task.matches(account)) {
            await task.dispose()
            tasks.delete(account.accountId)
            task = undefined
          }
          if (closing) {
            throw new ChannelError('任务协调器正在停止', 409)
          }
          if (!task) {
            task = new FeishuTasks(
              host,
              structuredClone(account),
              () => currentAccount(account.accountId),
              () => runtimes.get(account.accountId)?.connected() === true,
              directory,
              randomUUID(),
              (inbox, origin, session, key, text, signal) => {
                const channel = runtimes.get(account.accountId)
                if (!channel?.connected()) {
                  throw new ChannelError('渠道暂不可用，结果保留待发', 503)
                }
                return channel.deliverReply(inbox, origin, session, key, text, signal)
              }
            )
            tasks.set(account.accountId, task)
          }
          return task
        })().finally(() => {
          if (acquisitions.get(account.accountId) === work) {
            acquisitions.delete(account.accountId)
          }
        })
        acquisitions.set(account.accountId, work)
        return work
      }
      const sync = () => {
        try {
          failures.delete('configuration')
          for (const task of tasks.values()) {
            task.refreshAuthorization()
          }
          transportSync?.()
          const next = ownSettings.read()
          if (next.componentEnabled) {
            for (const account of next.configuration.accounts.filter((row) => row.enabled)) {
              void acquire(account).catch((error) => failures.set(account.accountId, String(error)))
            }
          }
        } catch (error) {
          failures.set('configuration', String(error))
        }
      }
      synchronise = sync
      host.effect(
        () => async () => {
          closing = true
          if (synchronise === sync) {
            synchronise = undefined
            memory = undefined
          }
          try {
            await Promise.allSettled([...acquisitions.values()])
            const settled = await Promise.allSettled([...tasks.values()].map((task) => task.dispose()))
            if (settled.some((r) => r.status === 'rejected')) {
              throw new ChannelError('部分任务协调器尚未停止', 503)
            }
            tasks.clear()
          } finally {
            if (typeof preset === 'function') {
              await preset()
            }
          }
        },
        'channels: persistent native task ownership'
      )
      host.inject(['im', 'imConnector'], (transportHostInput) => {
        const transportHost = transportHostInput as TransportChannelsHost
        imService = transportHost.im
        imConnector = transportHost.imConnector
        let current!: ChannelSupervisor<ChannelAccount, FeishuChannel>
        const router = createOfficialImRouter(transportHost, (satoriId) => {
          try {
            const snapshot = ownSettings.read()
            if (!snapshot.componentEnabled) {
              return 'passthrough'
            }
            const account = snapshot.configuration.accounts.find(
              (row) =>
                row.enabled &&
                (row.accountId === satoriId ||
                  findConnectorBot(transportHost.imConnector, row.accountId)?.satoriId === satoriId)
            )
            if (!account) {
              return 'passthrough'
            }
            return current?.isPaused(account.accountId) ? 'paused' : 'starting'
          } catch {
            return 'passthrough'
          }
        })
        current = new ChannelSupervisor<ChannelAccount, FeishuChannel>(
          runtimes,
          async (account) => {
            const accountIntake: OfficialImIntake = {
              im: transportHost.im,
              imConnector: transportHost.imConnector,
              onMessage: (handler) => {
                const key =
                  findConnectorBot(transportHost.imConnector, account.accountId)?.satoriId ??
                  account.accountId
                return router.register(key, handler)
              }
            }
            return new FeishuChannel(
              transportHost,
              account,
              () => currentAccount(account.accountId),
              directory,
              await acquire(account),
              accountIntake
            )
          },
          (id, error) => failures.set(id, error instanceof Error ? error.message : '渠道操作未完成'),
          (id) => failures.delete(id)
        )
        const syncTransport = () => {
          const next = ownSettings.read()
          current.update(next.componentEnabled ? next.configuration.accounts : [])
        }
        const stopObserve = transportHost.imConnector.observe(() => {
          try {
            syncTransport()
            for (const task of tasks.values()) {
              void task.flushOutputs().catch(() => {})
            }
          } catch (error) {
            failures.set('configuration', String(error))
          }
        })
        supervisor = current
        transportSync = syncTransport
        available = true
        transportHost.effect(
          () => async () => {
            stopObserve()
            router.dispose()
            if (supervisor === current) {
              supervisor = undefined
              transportSync = undefined
              available = false
              imService = undefined
              imConnector = undefined
            }
            // A transport reload owns only transport/public-chat handles. Local task roots remain alive.
            await current.close()
          },
          'channels: transport-only ownership'
        )
        syncTransport()
      })
      sync()
    }
  )

  ctx.inject(['connection', 'webServer'], (hostInput) => {
    registerChannelsHttp({
      host: hostInput as ChannelsHttpHost,
      runtimes,
      tasks,
      failures,
      routeLocks,
      routeKey,
      getSettings: () => settings,
      getAvailable: () => available,
      getImConnector: () => imConnector,
      getMemory: () => memory,
      getSupervisor: () => supervisor,
      synchronise: () => synchronise?.()
    })
  })
}
