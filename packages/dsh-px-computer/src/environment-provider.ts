/**
 * Desktop environment provider abstraction. Isolates host-Windows desktop execution details so
 * future VM guest sandboxes can register alongside the host provider with explicit capability metadata.
 */
import { childEnv } from './browser'
import { DesktopDriver, type LoadDriver } from './desktop-driver'

export type EnvironmentKind = 'host-windows' | 'vm-guest'

export interface EnvironmentCapabilities {
  readonly kind: EnvironmentKind
  readonly sharesHostFocus: boolean
  readonly isolatedFilesystem: boolean
  readonly isolatedNetwork: boolean
  readonly supportsBoundedInput: boolean
}

export interface EnvironmentSummary {
  readonly id: string
  readonly label: string
  readonly capabilities: EnvironmentCapabilities
}

export interface DesktopEnvironmentProvider {
  readonly id: string
  readonly label: string
  readonly capabilities: EnvironmentCapabilities
  createDesktopDriver(): DesktopDriver
  browserLaunchEnv(hostEnv: NodeJS.ProcessEnv, electron: boolean): Record<string, string>
  dispose(): Promise<void>
}

export class HostWindowsEnvironmentProvider implements DesktopEnvironmentProvider {
  readonly id = 'host-windows'
  readonly label = 'Windows 本机桌面'
  readonly capabilities: EnvironmentCapabilities = {
    kind: 'host-windows',
    sharesHostFocus: true,
    isolatedFilesystem: false,
    isolatedNetwork: false,
    supportsBoundedInput: true
  }
  private readonly drivers = new Set<DesktopDriver>()

  constructor(private readonly loadDriver: LoadDriver) {}

  createDesktopDriver(): DesktopDriver {
    const driver = new DesktopDriver(this.loadDriver)
    this.drivers.add(driver)
    return driver
  }

  browserLaunchEnv(hostEnv: NodeJS.ProcessEnv, electron: boolean): Record<string, string> {
    return childEnv(hostEnv, electron)
  }

  async dispose(): Promise<void> {
    const active = [...this.drivers]
    this.drivers.clear()
    const results = await Promise.allSettled(active.map((driver) => driver.close()))
    const failures = results.filter((row): row is PromiseRejectedResult => row.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((row) => row.reason),
        '部分桌面驱动资源未完成释放'
      )
    }
  }
}

export class DesktopEnvironmentRegistry {
  private readonly providers = new Map<string, DesktopEnvironmentProvider>()
  private readonly defaultId: string

  constructor(defaultProvider: DesktopEnvironmentProvider) {
    this.defaultId = defaultProvider.id
    this.providers.set(defaultProvider.id, defaultProvider)
  }

  register(provider: DesktopEnvironmentProvider): void {
    if (!provider.id.trim()) {
      throw new Error('桌面环境提供器缺少有效的 id')
    }
    this.providers.set(provider.id, provider)
  }

  get(id: string): DesktopEnvironmentProvider | undefined {
    return this.providers.get(id)
  }

  defaultProvider(): DesktopEnvironmentProvider {
    const provider = this.providers.get(this.defaultId)
    if (!provider) {
      throw new Error(`默认桌面环境提供器不可用：${this.defaultId}`)
    }
    return provider
  }

  list(): EnvironmentSummary[] {
    return [...this.providers.values()].map((provider) => ({
      id: provider.id,
      label: provider.label,
      capabilities: { ...provider.capabilities }
    }))
  }

  async dispose(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.providers.values()].map((provider) => provider.dispose())
    )
    const failures = results.filter((row): row is PromiseRejectedResult => row.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((row) => row.reason),
        '部分桌面环境资源未完成释放'
      )
    }
  }
}
