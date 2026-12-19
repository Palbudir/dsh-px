import type { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/types'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { restrictAgentTools } from '../../shared/host-contracts'
import {
  BrowserSessions,
  BROWSER_TOOLS,
  processAlive,
  sweepOutput,
  type BrowserLaunchOptions
} from './browser'
import { createBrowserResourceTool, createBrowserTool, createConfirmTool } from './computer-browser-execution'
import { registerComputerHttp } from './computer-http'
import { createInstanceTool } from './computer-instance-execution'
import {
  bindSessionLifecycle,
  bindSettingsLifecycle,
  createToolRuntime,
  type ComputerHostContext
} from './computer-tool-runtime'
import { installCuaGuard, type CuaGuardController } from './cua-guard'
import { DesktopEnvironmentRegistry, HostWindowsEnvironmentProvider } from './environment-provider'
import { guidance } from './guidance'
import { InputInstances, INSTANCE_TOOLS } from './instances'
import { BrowserResourceWaits } from './resource-wait'
import { SessionStates, type Agent, type Capability } from './runtime'
import { SettingsStore, type ComputerSettings } from './settings'
import {
  RoleVmEnvironmentProvider,
  createRoleVmTool,
  resolvePrivateRoleSessionId
} from './vm-environment-provider'
import { RoleVmManager } from './vm-wsl-manager'

export const name = 'dsh-px-computer'
export const inject: string[] = []

const BROWSER_USE_PROVIDER = 'dsh-px-edge' as unknown as BrowserUseProviderName

export function apply(ctx: ComputerHostContext): void {
  const home = process.env.DSH_HOME
  if (!home) {
    throw new Error('DSH_HOME 未设置，无法保存电脑操作设置')
  }
  const storage = join(home, 'storages', name)
  const settings = new SettingsStore(join(storage, 'settings.json'))
  const states = new SessionStates()
  const observedAgents = new Map<string, Agent>()
  const instances = new InputInstances(
    join(process.env.LOCALAPPDATA ?? join(home, 'local'), 'DSH-PX', 'input-bridges')
  )

  const hostProvider = new HostWindowsEnvironmentProvider()
  const environments = new DesktopEnvironmentRegistry(hostProvider)
  const roleVmManager = new RoleVmManager(join(storage, 'vms'))
  roleVmManager.setToolEnabled(settings.read().roleVm === true)
  const vmProvider = new RoleVmEnvironmentProvider(roleVmManager)
  environments.register(vmProvider)
  ctx.effect(() => {
    const offVmSync = settings.subscribe((current) => roleVmManager.setToolEnabled(current.roleVm === true))
    const off = ctx.provide?.('pxRoleVm', roleVmManager)
    return () => {
      offVmSync()
      if (typeof off === 'function') {
        off()
      }
    }
  }, 'computer: role VM service')

  const defaultEnvironment = environments.defaultProvider()
  const launchOptions = (): BrowserLaunchOptions | undefined => {
    const current = settings.read()
    if (current.browser === 'off') {
      return undefined
    }
    return {
      mode: current.browser,
      headless: current.headless,
      get cli(): string {
        try {
          return join(dirname(fileURLToPath(import.meta.resolve('@playwright/mcp/package.json'))), 'cli.js')
        } catch {
          throw new Error('浏览器组件 @playwright/mcp 未安装。请在插件管理中重新安装「电脑操作」后再试。')
        }
      },
      node: process.execPath,
      electron: !!process.versions.electron,
      profileDir: join(storage, 'edge-profile')
    }
  }
  const browsers = new BrowserSessions(
    launchOptions,
    join(tmpdir(), 'dsh-px-computer', String(process.pid)),
    process.env,
    undefined,
    (hostEnv, electron) => defaultEnvironment.browserLaunchEnv(hostEnv, electron)
  )
  const resourceWaits = new BrowserResourceWaits(browsers, states)
  sweepOutput(join(tmpdir(), 'dsh-px-computer'), (pid) => pid === process.pid || processAlive(pid))

  const windows = process.platform === 'win32'
  const enabled = (current: ComputerSettings) =>
    windows && (current.desktop || current.browser !== 'off' || current.independentInstances === true)
  const available = (capability: Capability, current: ComputerSettings): boolean =>
    capability === 'desktop'
      ? windows && current.desktop
      : capability === 'browser'
        ? windows && current.browser !== 'off'
        : capability === 'instance'
          ? windows && current.independentInstances === true
          : capability === 'vm'
            ? current.roleVm === true
            : enabled(current)

  const { askOrRefuse, tool } = createToolRuntime({
    pluginName: name,
    ctx,
    settings,
    states,
    observedAgents,
    available
  })
  const instanceDeps = { ctx, settings, states, instances, askOrRefuse, tool }
  const browserDeps = { ctx, settings, states, browsers, resourceWaits, askOrRefuse, tool }
  const browserResourceTool = createBrowserResourceTool(browserDeps)
  const confirmTool = createConfirmTool(browserDeps)

  let cuaGuard: CuaGuardController | undefined
  let browserUseClaimed = false
  let browserUseProviderName: string | undefined

  ctx.inject(['tools'], (host) => {
    const installedGuard = installCuaGuard(host, {
      ctx,
      settings,
      states,
      observedAgents,
      askOrRefuse
    })
    cuaGuard = installedGuard
    let registered: Array<() => void> = []
    let shape = ''
    const sync = (current: ComputerSettings): void => {
      const next = `${windows && current.desktop}|${windows && current.browser !== 'off'}|${windows && current.independentInstances === true}|${current.roleVm === true}`
      if (next === shape) {
        return
      }
      for (const dispose of registered) {
        dispose()
      }
      registered = []
      shape = next
      if (windows && current.independentInstances === true) {
        for (const spec of INSTANCE_TOOLS) {
          registered.push(host.tools!.register(createInstanceTool(instanceDeps, spec)))
        }
      }
      if (windows && current.browser !== 'off') {
        for (const spec of BROWSER_TOOLS) {
          registered.push(host.tools!.register(createBrowserTool(browserDeps, spec)))
        }
        registered.push(host.tools!.register(browserResourceTool))
      }
      if (current.roleVm === true) {
        registered.push(host.tools!.register(createRoleVmTool(ctx, roleVmManager, { settings, states })))
      }
      if (enabled(current)) {
        registered.push(host.tools!.register(confirmTool))
      }
    }
    sync(settings.read())
    const off = settings.subscribe(sync)
    host.effect(
      () => () => {
        off()
        for (const dispose of registered) {
          dispose()
        }
        registered = []
        installedGuard.dispose()
        if (cuaGuard === installedGuard) {
          cuaGuard = undefined
        }
      },
      'computer: tools'
    )
  })

  ctx.inject(['browserUse'], (host) => {
    const registry = host.browserUse
    if (!registry || typeof registry.register !== 'function') {
      return
    }
    let releaseRegistration: (() => Promise<void>) | undefined
    let pendingRelease: Promise<void> | undefined
    let disposed = false

    const updateStatus = (): void => {
      browserUseClaimed = releaseRegistration !== undefined
      browserUseProviderName = registry.providerName ?? (browserUseClaimed ? 'dsh-px-edge' : undefined)
    }

    const claim = (): void => {
      if (disposed || !windows || releaseRegistration || settings.read().browser === 'off') {
        updateStatus()
        return
      }
      try {
        releaseRegistration = registry.register(BROWSER_USE_PROVIDER)
      } catch (error) {
        ctx.logger?.warn?.('dsh-px-computer: browserUse registration conflict: %s', String(error))
      }
      updateStatus()
    }

    const release = async (): Promise<void> => {
      if (pendingRelease) {
        await pendingRelease
        return
      }
      const unregister = releaseRegistration
      if (!unregister) {
        updateStatus()
        return
      }
      const job = (async () => {
        try {
          await browsers.closeAll()
        } catch (error) {
          ctx.logger?.warn?.(
            'dsh-px-computer: closing browsers before releasing browserUse failed: %s',
            String(error)
          )
        } finally {
          releaseRegistration = undefined
          await unregister()
          updateStatus()
        }
      })()
      pendingRelease = job
      try {
        await job
      } finally {
        if (pendingRelease === job) {
          pendingRelease = undefined
        }
      }
    }

    const sync = (current: ComputerSettings): void => {
      if (!disposed && windows && current.browser !== 'off') {
        if (pendingRelease) {
          void pendingRelease.then(() => claim())
        } else {
          claim()
        }
        return
      }
      void release()
    }

    sync(settings.read())
    const off = settings.subscribe(sync)
    host.effect(
      () => async () => {
        disposed = true
        off()
        await release()
      },
      'computer: browserUse registration'
    )
  })

  ctx.effect(() => {
    const vmMasks = new Map<object, () => void>()
    const offCreated = ctx.on('agent/created', (...args: unknown[]) => {
      const payload = args[0] as { agent?: { ctx?: unknown; session?: { id?: string } } } | undefined
      const agent = payload?.agent
      if (!agent?.ctx || resolvePrivateRoleSessionId(ctx, agent.session?.id)) {
        return
      }
      const dispose = restrictAgentTools(agent.ctx, ['role_vm'])
      if (dispose) {
        vmMasks.set(agent, dispose)
      }
    })
    const offDisposed = ctx.on('agent/disposed', (...args: unknown[]) => {
      const agent = (args[0] as { agent?: object } | undefined)?.agent
      const dispose = agent ? vmMasks.get(agent) : undefined
      if (dispose && agent) {
        vmMasks.delete(agent)
        dispose()
      }
    })
    const off = ctx.on(
      'system-prompt/assemble',
      async (...args: unknown[]) => {
        const context = args[1] as { agent?: { session?: { id?: string } } } | undefined
        const next = args[2] as () => Promise<{ tools?: Array<{ name: string }> }>
        const assembled = await next()
        if (!Array.isArray(assembled?.tools) || !assembled.tools.some((t) => t.name === 'role_vm')) {
          return assembled
        }
        const sessionId = context?.agent?.session?.id
        return resolvePrivateRoleSessionId(ctx, sessionId)
          ? assembled
          : { ...assembled, tools: assembled.tools.filter((t) => t.name !== 'role_vm') }
      },
      { prepend: true }
    )
    return () => {
      for (const dispose of vmMasks.values()) {
        dispose()
      }
      vmMasks.clear()
      if (typeof offCreated === 'function') {
        offCreated()
      }
      if (typeof offDisposed === 'function') {
        offDisposed()
      }
      if (typeof off === 'function') {
        off()
      }
    }
  }, 'computer: role_vm visibility')

  ctx.inject(['systemPrompt'], (host) =>
    host.effect(
      () =>
        host.systemPrompt!.section({
          name: 'dsh-px-computer-use',
          order: 9800,
          interpolate: false,
          text: () => {
            const current = settings.read()
            return enabled(current) ? guidance(current) : ''
          }
        }),
      'computer: guidance'
    )
  )

  bindSettingsLifecycle({ ctx, settings, states, browsers, instances, observedAgents, enabled })
  bindSessionLifecycle({
    ctx,
    browsers,
    instances,
    states,
    observedAgents,
    onSessionClosed: (sessionId) => cuaGuard?.forgetSession(sessionId)
  })

  ctx.effect(
    () => async () => {
      const results = await Promise.allSettled([
        resourceWaits.dispose(),
        browsers.closeAll(),
        environments.dispose()
      ])
      const failures = results.filter((row): row is PromiseRejectedResult => row.status === 'rejected')
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((row) => row.reason),
          '部分电脑操作资源未完成释放'
        )
      }
    },
    'computer: shutdown'
  )

  registerComputerHttp({
    ctx,
    settings,
    states,
    observedAgents,
    instances,
    browsers,
    environments,
    roleVm: roleVmManager,
    available,
    cuaGuardStatus: () => ({
      active: cuaGuard !== undefined,
      ...(cuaGuard?.counts() ?? { tracked: 0, blocked: 0 })
    }),
    browserUseStatus: () => ({
      claimed: browserUseClaimed,
      providerName: browserUseProviderName
    })
  })
}
