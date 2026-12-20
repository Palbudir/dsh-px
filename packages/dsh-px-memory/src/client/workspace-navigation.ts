import {
  createPanelShadowNavigation,
  type PanelShadowHost,
  type ShadowSlotEntry
} from '../../../shared/panel-shadow-navigation'

export interface SkillPageRequest {
  serial: number
  sessionId: string
  name: string
}

export type SlotEntryRecord = ShadowSlotEntry
export type MemoryNavigationHost = PanelShadowHost

export function skillAnchorName(anchor: unknown, currentSessionId?: string): string | undefined {
  const candidate = anchor && typeof anchor === 'object' ? (anchor as Record<string, unknown>) : undefined
  if (
    !currentSessionId ||
    candidate?.page !== 'skills/library' ||
    (candidate.sessionId !== undefined && candidate.sessionId !== currentSessionId) ||
    typeof candidate.seed !== 'string'
  ) {
    return
  }
  const match = /^name:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(candidate.seed)
  return match && match[1].length <= 80 ? match[1] : undefined
}

/** Use native Slot shadowing; the community registration remains owned by Mnemon. */
export function memoryNavigation(
  host: MemoryNavigationHost,
  component: unknown,
  icon: unknown,
  events: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | undefined = typeof window ===
  'undefined'
    ? undefined
    : window,
  routes?: { reset(): void }
) {
  const controller = createPanelShadowNavigation(host, {
    panelKey: 'mnemon',
    label: '角色与记忆',
    order: 30,
    component,
    icon,
    missingNativeMessage: '原生记忆管理页未启用。请在 Mnemon 配置中启用页面，并选择侧栏展示。',
    onLeave: () => routes?.reset(),
    anchorEventName: 'mnemon:anchor',
    shouldSkipAnchor: (page) =>
      page.split('/')[0] === 'skills' &&
      host.slots.entries('main').some((entry) => entry.options.key === 'mnemon-skills'),
    events
  })
  return {
    open: controller.open,
    openNative: controller.openNative,
    openSkillView: controller.openCustomView,
    subscribeState: controller.subscribeState,
    getSnapshot: controller.getSnapshot,
    dispose: controller.dispose
  }
}
