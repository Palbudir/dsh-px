interface MnemonSlotEntry {
  options: {
    id?: string
    priority?: number
  }
  component: unknown
}

interface MnemonSlotsHost {
  slots: {
    inject: (slot: string, factory: () => () => void) => () => void
    entries: (slot: string) => MnemonSlotEntry[]
    register: (options: { name: string; id: string; priority: number }, component: unknown) => () => void
    subscribe: (slot: string, listener: () => void) => () => void
  }
}

export type MnemonSlotComponent = ((props?: object) => null) & {
  mnemonNavigation?: unknown
}

/** Public Slot lifetime and metadata remain owned by the original Source component. */
export function mountMnemonSkillPage<TNative = MnemonSlotComponent, TWrapped extends object = object>(
  host: unknown,
  wrap: (Native: TNative) => TWrapped
): () => void {
  const slots = (host as MnemonSlotsHost).slots
  const slot = 'mnemon.source.page'
  const id = 'skills/library'
  return slots.inject(slot, () => {
    let own: unknown
    let native: unknown
    let remove: (() => void) | undefined
    const refresh = () => {
      const entry = slots
        .entries(slot)
        .filter((item) => item.options.id === id && item.component !== own)
        .sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))[0]
      if (native === entry?.component) {
        return
      }
      remove?.()
      remove = undefined
      native = entry?.component
      if (!native) {
        return
      }
      const navigation = (native as { mnemonNavigation?: unknown }).mnemonNavigation
      own = Object.assign(wrap(native as TNative), navigation ? { mnemonNavigation: navigation } : {})
      remove = slots.register({ name: slot, id, priority: -10 }, own)
    }
    const off = slots.subscribe(slot, refresh)
    refresh()
    return () => {
      off()
      remove?.()
    }
  })
}
