import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  registerInternalChannelPreset,
  type AgentPresetsRegistryLike
} from '../../packages/dsh-px-channels/src/core/internal-presets'

test('registerInternalChannelPreset hides internal presets from list and blocks manual select while preserving mount', async () => {
  const definitions = new Map<string, { id: string; name?: string }>()
  definitions.set('standard', { id: 'standard', name: '标准模式' })
  definitions.set('ptc', { id: 'ptc', name: 'PTC 模式' })

  const selected: string[] = []
  const registry = {
    async register(spec: Record<string, unknown>) {
      const id = String(spec.id)
      definitions.set(id, { id, name: typeof spec.name === 'string' ? spec.name : undefined })
      return async () => {
        definitions.delete(id)
      }
    },
    async list() {
      return [...definitions.values()]
    },
    async select(_agent: unknown, presetId: string) {
      selected.push(presetId)
      return presetId
    },
    mount(presetId: string) {
      return definitions.has(presetId)
    }
  }

  const disposeFeishu = await registerInternalChannelPreset(registry, {
    id: 'px-channel-public',
    name: '公共渠道交流（渠道管理）'
  })
  const disposeQq = await registerInternalChannelPreset(registry, {
    id: 'px-qq-public',
    name: 'QQ 公共交流（渠道管理）'
  })

  // Host mount still sees both registered internal presets.
  assert.equal(registry.mount('px-channel-public'), true)
  assert.equal(registry.mount('px-qq-public'), true)

  // Human UI roster omits both internal presets.
  const listedIds = (await registry.list()).map((row) => row.id)
  assert.deepEqual(listedIds, ['standard', 'ptc'])

  // Manual select rejects internal presets while allowing ordinary presets.
  await assert.rejects(() => registry.select({}, 'px-channel-public'), /不能手动选择/)
  await assert.rejects(() => registry.select({}, 'px-qq-public'), /不能手动选择/)
  assert.equal(await registry.select({}, 'ptc'), 'ptc')
  assert.deepEqual(selected, ['ptc'])

  // Partial disposal keeps the remaining internal preset hidden.
  await disposeFeishu()
  assert.equal(registry.mount('px-channel-public'), false)
  assert.equal(registry.mount('px-qq-public'), true)
  assert.deepEqual(
    (await registry.list()).map((row) => row.id),
    ['standard', 'ptc']
  )

  // Full disposal removes all internal presets and restores original methods cleanly.
  await disposeQq()
  assert.equal(registry.mount('px-qq-public'), false)
  assert.deepEqual(
    (await registry.list()).map((row) => row.id),
    ['standard', 'ptc']
  )
})

test('registerInternalChannelPreset unwraps distinct Cordis Service proxies across ctx.inject scopes', async () => {
  const definitions = new Map<string, { id: string }>([['standard', { id: 'standard' }]])

  class MockAgentPresetService extends Service {
    constructor(ctx: Context) {
      super(ctx, 'mockPresets')
    }
    async register(spec: Record<string, unknown>) {
      const id = String(spec.id)
      definitions.set(id, { id })
      return async () => {
        definitions.delete(id)
      }
    }
    async list() {
      return [...definitions.values()]
    }
    async select(_agent: unknown, presetId: string) {
      return presetId
    }
  }

  const root = new Context()
  const fiber = root.plugin(MockAgentPresetService)
  await new Promise((r) => setTimeout(r, 20))

  const proxies: AgentPresetsRegistryLike[] = []
  root.inject(['mockPresets' as never], (scope) => {
    proxies.push((scope as unknown as Record<string, AgentPresetsRegistryLike>).mockPresets)
  })
  root.inject(['mockPresets' as never], (scope) => {
    proxies.push((scope as unknown as Record<string, AgentPresetsRegistryLike>).mockPresets)
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(proxies.length, 2)
  assert.notEqual(proxies[0], proxies[1], 'Cordis must hand distinct traceable proxies to separate consumers')

  const disposeChannel = await registerInternalChannelPreset(proxies[0], { id: 'px-channel-public' })
  const disposeQq = await registerInternalChannelPreset(proxies[1], { id: 'px-qq-public' })

  assert.deepEqual(
    (await proxies[0].list!()).map((row) => row.id),
    ['standard']
  )

  // Disposing the first scope's preset MUST keep the second scope's internal preset hidden and guarded.
  await disposeChannel()
  assert.deepEqual(
    (await proxies[1].list!()).map((row) => row.id),
    ['standard']
  )
  await assert.rejects(() => proxies[1].select!({}, 'px-qq-public'), /不能手动选择/)

  await disposeQq()
  assert.deepEqual(
    (await proxies[0].list!()).map((row) => row.id),
    ['standard']
  )
  await fiber.dispose()
})
