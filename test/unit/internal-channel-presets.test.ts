import test from 'node:test'
import assert from 'node:assert/strict'
import { registerInternalChannelPreset } from '../../packages/dsh-px-channels/src/core/internal-presets'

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
