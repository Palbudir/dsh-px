import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DesktopEnvironmentRegistry,
  HostWindowsEnvironmentProvider,
  type DesktopEnvironmentProvider
} from '../../packages/dsh-px-computer/src/environment-provider'

test('HostWindowsEnvironmentProvider exposes official native host-windows capabilities and scrubs browser env', async () => {
  const provider = new HostWindowsEnvironmentProvider()

  assert.equal(provider.id, 'host-windows')
  assert.equal(provider.capabilities.kind, 'host-windows')
  assert.equal(provider.capabilities.sharesHostFocus, true)
  assert.equal(provider.capabilities.isolatedFilesystem, false)
  assert.equal(provider.capabilities.isolatedNetwork, false)
  assert.equal(provider.capabilities.supportsBoundedInput, true)

  const envElectron = provider.browserLaunchEnv({ PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' }, true)
  assert.equal(envElectron.ELECTRON_RUN_AS_NODE, '1')
  const envNode = provider.browserLaunchEnv({ PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' }, false)
  assert.equal(envNode.ELECTRON_RUN_AS_NODE, undefined)

  await assert.doesNotReject(() => provider.dispose())
})

test('DesktopEnvironmentRegistry lists default host provider and supports registering a vm-guest provider', async () => {
  const vmDisposed: string[] = []
  const host = new HostWindowsEnvironmentProvider()
  const registry = new DesktopEnvironmentRegistry(host)

  assert.equal(registry.defaultProvider(), host)
  assert.equal(registry.get('host-windows'), host)
  assert.equal(registry.get('vm-win11'), undefined)

  const vmProvider: DesktopEnvironmentProvider = {
    id: 'vm-win11',
    label: 'Windows 11 Sandbox VM',
    capabilities: {
      kind: 'vm-guest',
      sharesHostFocus: false,
      isolatedFilesystem: true,
      isolatedNetwork: true,
      supportsBoundedInput: true
    },
    browserLaunchEnv(hostEnv) {
      return { PATH: hostEnv.PATH ?? '', DSH_PX_SANDBOX: 'vm-win11' }
    },
    async dispose() {
      vmDisposed.push('vm-disposed')
    }
  }

  registry.register(vmProvider)
  assert.equal(registry.get('vm-win11'), vmProvider)
  assert.equal(registry.defaultProvider(), host)

  const listed = registry.list()
  assert.equal(listed.length, 2)
  assert.deepEqual(
    listed.map((entry) => ({
      id: entry.id,
      kind: entry.capabilities.kind,
      sharesHostFocus: entry.capabilities.sharesHostFocus,
      isolatedFilesystem: entry.capabilities.isolatedFilesystem,
      isolatedNetwork: entry.capabilities.isolatedNetwork
    })),
    [
      {
        id: 'host-windows',
        kind: 'host-windows',
        sharesHostFocus: true,
        isolatedFilesystem: false,
        isolatedNetwork: false
      },
      {
        id: 'vm-win11',
        kind: 'vm-guest',
        sharesHostFocus: false,
        isolatedFilesystem: true,
        isolatedNetwork: true
      }
    ]
  )

  assert.throws(
    () =>
      registry.register({
        ...vmProvider,
        id: '   '
      }),
    /id/
  )

  await registry.dispose()
  assert.deepEqual(vmDisposed, ['vm-disposed'])
})
