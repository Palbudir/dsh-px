import { ChannelError } from '../channel-settings'

export interface AgentPresetRowLike {
  id: string
  [key: string]: unknown
}

export interface AgentPresetsRegistryLike {
  register(spec: Record<string, unknown>): Promise<(() => Promise<void>) | void>
  list?: () => Promise<AgentPresetRowLike[]>
  select?: (agent: unknown, agentPreset: string) => Promise<string>
}

interface GuardState {
  ids: Set<string>
  restore: () => void
}

const guards = new WeakMap<object, GuardState>()

function ensureGuard(registry: AgentPresetsRegistryLike): GuardState {
  const existing = guards.get(registry)
  if (existing) {
    return existing
  }
  const ids = new Set<string>()
  const originalList = typeof registry.list === 'function' ? registry.list : undefined
  const originalSelect = typeof registry.select === 'function' ? registry.select : undefined
  const ownList = Object.prototype.hasOwnProperty.call(registry, 'list')
  const ownSelect = Object.prototype.hasOwnProperty.call(registry, 'select')

  if (originalList) {
    registry.list = async function filteredList(
      this: AgentPresetsRegistryLike
    ): Promise<AgentPresetRowLike[]> {
      const rows = await originalList.call(this)
      return rows.filter((row) => !ids.has(row.id))
    }
  }
  if (originalSelect) {
    registry.select = async function guardedSelect(
      this: AgentPresetsRegistryLike,
      agent: unknown,
      agentPreset: string
    ): Promise<string> {
      if (ids.has(agentPreset)) {
        throw new ChannelError('此预设仅供渠道受管会话自动绑定，不能手动选择', 403)
      }
      return originalSelect.call(this, agent, agentPreset)
    }
  }

  const restore = (): void => {
    if (originalList) {
      if (ownList) {
        registry.list = originalList
      } else {
        delete registry.list
      }
    }
    if (originalSelect) {
      if (ownSelect) {
        registry.select = originalSelect
      } else {
        delete registry.select
      }
    }
    guards.delete(registry)
  }

  const state: GuardState = { ids, restore }
  guards.set(registry, state)
  return state
}

/**
 * Register a channel-managed internal preset while hiding it from human UI rosters (`list`/`remoteExportList`)
 * and rejecting manual `select()` switches, without interfering with host `mount()`, `resolve()`, or `acquireScope()`.
 */
export async function registerInternalChannelPreset(
  registry: AgentPresetsRegistryLike,
  definition: Record<string, unknown> & { id: string }
): Promise<() => Promise<void>> {
  const guard = ensureGuard(registry)
  guard.ids.add(definition.id)
  let unregister: (() => Promise<void>) | void
  try {
    unregister = await registry.register(definition)
  } catch (error) {
    guard.ids.delete(definition.id)
    if (guard.ids.size === 0) {
      guard.restore()
    }
    throw error
  }
  let disposed = false
  return async () => {
    if (disposed) {
      return
    }
    disposed = true
    guard.ids.delete(definition.id)
    if (guard.ids.size === 0) {
      guard.restore()
    }
    await unregister?.()
  }
}
