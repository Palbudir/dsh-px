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

const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const guards = new WeakMap<object, GuardState>()

function unwrapRegistry(registry: AgentPresetsRegistryLike): AgentPresetsRegistryLike {
  let current: unknown = registry
  const seen = new Set<unknown>()
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const next = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL]
    if (!next || typeof next !== 'object') {
      break
    }
    current = next
  }
  return current as AgentPresetsRegistryLike
}

function ensureGuard(registry: AgentPresetsRegistryLike): GuardState {
  const target = unwrapRegistry(registry)
  const existing = guards.get(target)
  if (existing) {
    return existing
  }
  const ids = new Set<string>()
  const originalList = typeof target.list === 'function' ? target.list : undefined
  const originalSelect = typeof target.select === 'function' ? target.select : undefined
  const ownList = Object.prototype.hasOwnProperty.call(target, 'list')
  const ownSelect = Object.prototype.hasOwnProperty.call(target, 'select')

  if (originalList) {
    target.list = async function filteredList(this: AgentPresetsRegistryLike): Promise<AgentPresetRowLike[]> {
      const rows = await originalList.call(this)
      return rows.filter((row) => !ids.has(row.id))
    }
  }
  if (originalSelect) {
    target.select = async function guardedSelect(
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
        target.list = originalList
      } else {
        delete target.list
      }
    }
    if (originalSelect) {
      if (ownSelect) {
        target.select = originalSelect
      } else {
        delete target.select
      }
    }
    guards.delete(target)
  }

  const state: GuardState = { ids, restore }
  guards.set(target, state)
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
