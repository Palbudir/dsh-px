export interface ShadowSlotEntry {
  options: {
    key?: string
    id?: string
    priority?: number
  }
  component: unknown
}

export interface PanelShadowHost {
  slots: {
    register: (
      options: {
        name: string
        key?: string
        id?: string
        priority?: number
        order?: number
        label?: string
      },
      component: unknown
    ) => () => void
    inject: (name: string, register: () => () => void) => () => void
    entries: (name: string) => readonly ShadowSlotEntry[]
    subscribe: (name: string, listener: () => void) => () => void
  }
  layout: {
    panelInfo: {
      getSnapshot: () => { activePanelId: string | null }
      subscribe: (listener: () => void) => () => void
    }
    selectPanel: (id: string | null) => void
  }
}

export interface PanelShadowOptions {
  panelKey: string
  label: string
  order: number
  component: unknown
  icon: unknown
  missingNativeMessage: string
  onLeave?: () => void
  anchorEventName?: string
  shouldSkipAnchor?: (page: string) => boolean
  events?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>
}

export interface PanelShadowState {
  readonly nativeActive: boolean
}

export interface PanelShadowController {
  open: () => void
  openNative: () => void
  openCustomView: () => void
  hasNative: () => boolean
  subscribeState: (listener: () => void) => () => void
  getSnapshot: () => PanelShadowState
  dispose: () => void
}

/** Use native Slot priority shadowing; the underlying official/community panel stays owned by its registrant. */
export function createPanelShadowNavigation(
  host: PanelShadowHost,
  options: PanelShadowOptions
): PanelShadowController {
  const { panelKey, label, order, component, icon, missingNativeMessage, onLeave } = options
  const events = options.events ?? (typeof window === 'undefined' ? undefined : window)
  let stopMain: (() => void) | undefined
  let nativeActive = false
  let disposed = false
  let ready = false
  let snapshot: PanelShadowState = { nativeActive: false }
  const stateListeners = new Set<() => void>()

  const publishState = (next: boolean): void => {
    if (nativeActive === next) {
      return
    }
    nativeActive = next
    snapshot = { nativeActive }
    for (const listener of stateListeners) {
      listener()
    }
  }

  const install = (): void => {
    if (!disposed && !nativeActive && ready && !stopMain) {
      stopMain = host.slots.register({ name: 'main', key: panelKey, priority: -10 }, component)
    }
  }

  const stop = host.slots.inject('main', () =>
    host.slots.inject('sidebar.panellist', () => {
      ready = true
      install()
      const stopIcon = host.slots.register(
        { name: 'sidebar.panellist', id: panelKey, priority: -10, order, label },
        icon
      )
      return () => {
        ready = false
        stopIcon()
        stopMain?.()
        stopMain = undefined
      }
    })
  )

  const restore = (): void => {
    publishState(false)
    install()
  }

  const hasNative = (): boolean =>
    host.slots
      .entries('main')
      .some((entry) => entry.options.key === panelKey && entry.component !== component)

  const stopSelection = host.layout.panelInfo.subscribe(() => {
    if (host.layout.panelInfo.getSnapshot().activePanelId !== panelKey) {
      onLeave?.()
      if (nativeActive) {
        restore()
      }
    }
  })

  const stopEntries = host.slots.subscribe('main', () => {
    if (nativeActive && ready && !hasNative()) {
      restore()
    }
  })

  const openNative = (): void => {
    if (!hasNative()) {
      throw Error(missingNativeMessage)
    }
    publishState(true)
    onLeave?.()
    stopMain?.()
    stopMain = undefined
    host.layout.selectPanel(panelKey)
  }

  const onAnchor = (event: Event): void => {
    const detail = (event as CustomEvent<{ page?: unknown } | undefined>).detail
    const page = detail?.page
    if (disposed || typeof page !== 'string' || !page || !hasNative()) {
      return
    }
    if (options.shouldSkipAnchor?.(page)) {
      return
    }
    openNative()
  }

  if (options.anchorEventName) {
    events?.addEventListener(options.anchorEventName, onAnchor)
  }

  return {
    open: () => {
      onLeave?.()
      restore()
      host.layout.selectPanel(panelKey)
    },
    openNative,
    openCustomView: () => {
      restore()
      host.layout.selectPanel(panelKey)
    },
    hasNative,
    subscribeState: (listener: () => void) => {
      stateListeners.add(listener)
      return () => {
        stateListeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    dispose: () => {
      disposed = true
      if (options.anchorEventName) {
        events?.removeEventListener(options.anchorEventName, onAnchor)
      }
      stopSelection()
      stopEntries()
      stop()
      stopMain?.()
      stopMain = undefined
      stateListeners.clear()
    }
  }
}
