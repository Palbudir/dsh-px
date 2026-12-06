/// <reference path="./modules.d.ts" />
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BrowserSessions,
  BROWSER_TOOLS,
  processAlive,
  sweepOutput,
  type BrowserLaunchOptions
} from './browser'
import { createBrowserResourceTool, createBrowserTool, createConfirmTool } from './computer-browser-execution'
import {
  createDesktopTool,
  createForegroundResourceTool,
  createInstanceTool
} from './computer-desktop-execution'
import { registerComputerHttp } from './computer-http'
import {
  bindSessionLifecycle,
  bindSettingsLifecycle,
  createToolRuntime,
  type ComputerHostContext
} from './computer-tool-runtime'
import { DESKTOP_TOOLS } from './desktop'
import { DriverProcess } from './driver-process'
import { DesktopEnvironmentRegistry, HostWindowsEnvironmentProvider } from './environment-provider'
import {
  RoleVmEnvironmentProvider,
  createRoleVmTool,
  resolvePrivateRoleSessionId
} from './vm-environment-provider'
import { RoleVmManager } from './vm-wsl-manager'
import { InputInstances, INSTANCE_TOOLS } from './instances'
import { BrowserResourceWaits, ForegroundResourceWaits } from './resource-wait'
import computerDriver from '../../../config/computer-driver.json'
import { guidance } from './guidance'
import { ComputerUseRefusal, SessionStates, type Agent, type Capability } from './runtime'
import { SettingsStore, type ComputerSettings } from './settings'

export const name = 'dsh-px-computer'
export const inject: string[] = []

export function apply(ctx: ComputerHostContext): void {
  const home = process.env.DSH_HOME
  if (!home) {
    throw new Error('DSH_HOME 未设置，无法保存电脑操作设置')
  }
  const storage = join(home, 'storages', name)
  const settings = new SettingsStore(join(storage, 'settings.json'))
  const states = new SessionStates()
  const observedAgents = new Map<string, Agent>()
  const snapshots = new Map<string, Map<string, string>>()
  const cursors = new Set<string>()
  const instances = new InputInstances(
    join(process.env.LOCALAPPDATA ?? join(home, 'local'), 'DSH-PX', 'input-bridges')
  )
  const hostProvider = new HostWindowsEnvironmentProvider(async () => {
    const nativeDirectory = fileURLToPath(new URL('../native/win32-x64/', import.meta.url))
    const manifest = JSON.parse(readFileSync(join(nativeDirectory, 'manifest.json'), 'utf8')) as {
      input?: { sha256?: string }
    }
    if (!/^[a-f0-9]{64}$/.test(manifest.input?.sha256 ?? '')) {
      throw Error('电脑操作执行器清单不完整，请更新插件包')
    }
    return new DriverProcess(
      import.meta.resolve('@trycua/cua-driver'),
      () => {
        driver.foreground.reset()
        for (const observed of snapshots.values()) {
          observed.clear()
        }
        snapshots.clear()
        instances.forget()
        cursors.clear()
        states.clearForeground()
        states.stop(
          'desktop',
          new ComputerUseRefusal('电脑驱动已重置，待执行的桌面操作已中止。请重新观察并取得窗口控制授权。')
        )
      },
      45000,
      {
        binaryPath: join(nativeDirectory, 'cua-driver.exe'),
        version: computerDriver.version,
        files: computerDriver.files,
        input: { binaryPath: join(nativeDirectory, 'px-windows-input.exe'), sha256: manifest.input!.sha256! }
      }
    )
  })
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
  const driver = defaultEnvironment.createDesktopDriver()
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
  const foregroundWaits = new ForegroundResourceWaits(driver.foreground, states)
  sweepOutput(join(tmpdir(), 'dsh-px-computer'), (pid) => pid === process.pid || processAlive(pid))

  const windows = process.platform === 'win32'
  const enabled = (current: ComputerSettings) => windows && (current.desktop || current.browser !== 'off')
  const available = (capability: Capability, current: ComputerSettings): boolean =>
    capability === 'desktop'
      ? windows && current.desktop
      : capability === 'browser'
        ? windows && current.browser !== 'off'
        : capability === 'vm'
          ? current.roleVm === true
          : enabled(current)

  const { askOrRefuse, tool } = createToolRuntime({
    pluginName: name,
    ctx,
    settings,
    states,
    observedAgents,
    snapshots,
    cursors,
    available
  })
  const desktopDeps = {
    ctx,
    settings,
    states,
    driver,
    snapshots,
    cursors,
    instances,
    foregroundWaits,
    askOrRefuse,
    tool
  }
  const browserDeps = { ctx, settings, states, browsers, resourceWaits, askOrRefuse, tool }
  const foregroundResourceTool = createForegroundResourceTool(desktopDeps)
  const browserResourceTool = createBrowserResourceTool(browserDeps)
  const confirmTool = createConfirmTool(browserDeps)

  ctx.inject(['tools'], (host) => {
    let registered: Array<() => void> = []
    let shape = ''
    const sync = (current: ComputerSettings): void => {
      const next = `${windows && current.desktop}|${windows && current.browser !== 'off'}|${current.independentInstances === true}|${current.roleVm === true}`
      if (next === shape) {
        return
      }
      for (const dispose of registered) {
        dispose()
      }
      registered = []
      shape = next
      if (windows && current.desktop) {
        for (const spec of DESKTOP_TOOLS) {
          registered.push(host.tools!.register(createDesktopTool(desktopDeps, spec)))
        }
        registered.push(host.tools!.register(foregroundResourceTool))
      }
      if (windows && current.desktop && current.independentInstances) {
        for (const spec of INSTANCE_TOOLS) {
          registered.push(host.tools!.register(createInstanceTool(desktopDeps, spec)))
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
      },
      'computer: tools'
    )
  })

  ctx.effect(() => {
    const off = ctx.on(
      'system-prompt/assemble',
      async (...args: unknown[]) => {
        const context = args[1] as { agent?: { session?: { id?: string } } } | undefined
        const next = args[2] as () => Promise<{ tools?: Array<{ name: string }> }>
        const assembled = await next()
        if (!assembled?.tools?.some((t) => t.name === 'role_vm')) {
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

  bindSettingsLifecycle({ settings, states, driver, browsers, instances, enabled })
  bindSessionLifecycle({ ctx, driver, browsers, instances, states, snapshots, cursors, observedAgents })

  ctx.effect(
    () => async () => {
      const results = await Promise.allSettled([
        resourceWaits.dispose(),
        foregroundWaits.dispose(),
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
    snapshots,
    cursors,
    instances,
    driver,
    browsers,
    environments,
    roleVm: roleVmManager,
    available
  })
}
