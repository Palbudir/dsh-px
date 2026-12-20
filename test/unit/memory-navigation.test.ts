import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { memoryNavigation } from '../../packages/dsh-px-memory/src/client/workspace-navigation'
import { createPanelShadowNavigation } from '../../packages/shared/panel-shadow-navigation'

function loadSlotCore(): new () => any {
  const code = readFileSync('node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js', 'utf8')
  let mod: any
  new Script(code).runInNewContext({
    window: {
      __ModuleLoader__: {
        load: (def: any) => {
          mod = def.factory(() => ({
            Service: class {},
            jsx: () => null,
            jsxs: () => null,
            Fragment: Symbol('Fragment'),
            createContext: () => ({}),
            useContext: () => ({}),
            useSyncExternalStore: () => ({}),
            useEffect: () => {},
            useState: () => [null, () => {}],
            useRef: () => ({}),
            useMemo: (fn: () => unknown) => fn(),
            useCallback: (fn: unknown) => fn,
            memo: (x: unknown) => x
          }))
        }
      }
    },
    console,
    URL,
    Map,
    Set,
    Symbol,
    queueMicrotask
  })
  return mod.SlotCore
}
const SlotCore = loadSlotCore()

function setup(initiallyDeclared = true, events?: EventTarget) {
  const core = new SlotCore() as any
  const native = () => 'native',
    px = () => 'px',
    icon = () => 'icon'
  let offRoot = () => {},
    offNative = () => {}
  const declare = () => {
    offRoot = core.register(
      {
        name: 'root',
        children: {
          main: { kind: 'keyed', scope: 'root' },
          'sidebar.panellist': { kind: 'list', scope: 'root' }
        }
      },
      () => null
    )
    offNative = core.register({ name: 'main', key: 'mnemon' }, native)
    core.register({ name: 'sidebar.panellist', id: 'mnemon', label: '记忆系统' }, icon)
  }
  if (initiallyDeclared) declare()
  const inject = (slot: string, setup: () => () => void) => {
    let cleanup: (() => void) | undefined,
      epoch = -1
    const refresh = () => {
      const next = core.declarationEpoch(slot)
      if (next === epoch) return
      epoch = next
      cleanup?.()
      cleanup = undefined
      if (core.spec(slot)) cleanup = setup()
    }
    const off = core.subscribeDeclaration(slot, refresh)
    refresh()
    return () => {
      off()
      cleanup?.()
    }
  }
  let activePanelId: string | null = 'mnemon'
  const listeners = new Set<() => void>()
  const host = {
    slots: {
      register: core.register.bind(core),
      entries: core.entries.bind(core),
      subscribe: core.subscribe.bind(core),
      inject
    },
    layout: {
      panelInfo: {
        getSnapshot: () => ({ activePanelId }),
        subscribe: (f: () => void) => {
          listeners.add(f)
          return () => listeners.delete(f)
        }
      },
      selectPanel: (id: string | null) => {
        activePanelId = id
        for (const f of listeners) f()
      }
    }
  }
  const navigation = memoryNavigation(host, px, icon, events)
  return {
    core,
    host,
    native,
    px,
    navigation,
    offNative: () => offNative(),
    declare,
    collapse: () => offRoot()
  }
}
test('native priority shadowing keeps one entry and restores the community owner when PX stops', () => {
  const f = setup()
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
  assert.equal(f.core.entriesOfSlot('sidebar.panellist').length, 1)
  assert.equal(f.core.entriesOfSlot('sidebar.panellist')[0].options.label, '角色与记忆')
  f.navigation.dispose()
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.native)
  assert.equal(f.core.entriesOfSlot('sidebar.panellist')[0].options.label, '记忆系统')
})
test('advanced view delegates to the native owner, and leaving it restores the unified home without leaks', () => {
  const f = setup()
  for (let i = 0; i < 3; i++) {
    f.navigation.openNative()
    assert.equal(f.core.entriesOfSlot('main')[0].component, f.native)
    f.host.layout.selectPanel(null)
    f.navigation.open()
    assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
    assert.equal(f.core.entries('main').length, 2)
  }
  f.navigation.dispose()
})
test('missing native view reports a real limitation while role and history remain accessible', () => {
  const f = setup()
  f.offNative()
  assert.throws(() => f.navigation.openNative(), /原生记忆管理页未启用/)
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
  f.navigation.dispose()
})
test('disposing PX while the advanced view is open does not remove the native view or remount PX', () => {
  const f = setup()
  f.navigation.openNative()
  f.navigation.dispose()
  f.host.layout.selectPanel(null)
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.native)
  assert.equal(f.core.entries('main').length, 1)
})

test('advanced navigation survives native declaration teardown and recreation', () => {
  const f = setup()
  f.navigation.openNative()
  f.collapse()
  f.declare()
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.native)
  f.host.layout.selectPanel(null)
  f.navigation.open()
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
  f.navigation.dispose()
})
test('opening before native declarations is safe and reconciles once they become available', () => {
  const f = setup(false)
  f.navigation.open()
  assert.equal(f.core.entriesOfSlot('main').length, 0)
  f.declare()
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
  f.navigation.dispose()
})
test('removing the native owner from another window while advanced is open restores the PX page', async () => {
  const f = setup()
  f.navigation.openNative()
  f.offNative()
  await Promise.resolve()
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
  f.navigation.dispose()
})

test('native detail anchors retain their source seed and reach the community view, while ordinary navigation stays unified', () => {
  const events = new EventTarget(),
    f = setup(true, events)
  const detail = { page: 'skills/library', seed: 'name:private-procedure', sessionId: 'a' }
  events.dispatchEvent(new CustomEvent('mnemon:anchor', { detail }))
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.native)
  assert.deepEqual(detail, { page: 'skills/library', seed: 'name:private-procedure', sessionId: 'a' })
  f.host.layout.selectPanel(null)
  f.navigation.open()
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
  events.dispatchEvent(new CustomEvent('mnemon:anchor', { detail: { page: null } }))
  assert.equal(f.core.entriesOfSlot('main')[0].component, f.px)
  f.offNative()
  assert.doesNotThrow(() => events.dispatchEvent(new CustomEvent('mnemon:anchor', { detail })))
  f.navigation.dispose()
})

test('an independent native Skills panel retains ownership of its detail anchors', () => {
  const events = new EventTarget(),
    f = setup(true, events)
  const off = f.core.register({ name: 'main', key: 'mnemon-skills' }, () => null)
  f.host.layout.selectPanel('mnemon-skills')
  events.dispatchEvent(
    new CustomEvent('mnemon:anchor', { detail: { page: 'skills/library', seed: 'name:x' } })
  )
  assert.equal(f.host.layout.panelInfo.getSnapshot().activePanelId, 'mnemon-skills')
  assert.equal(
    f.core.entriesOfSlot('main').find((entry: any) => entry.options.key === 'mnemon').component,
    f.px
  )
  off()
  f.navigation.dispose()
})

test('shared panel shadow navigation unifies im-bots as 渠道与协作 and tracks nativeActive transitions', () => {
  const f = setup()
  const officialBots = () => 'official-bots'
  const pxChannels = () => 'px-channels'
  const icon = () => 'channels-icon'
  const offNative = f.core.register({ name: 'main', key: 'im-bots' }, officialBots)
  const offNativeIcon = f.core.register({ name: 'sidebar.panellist', id: 'im-bots', label: '机器人' }, icon)
  const nav = createPanelShadowNavigation(f.host, {
    panelKey: 'im-bots',
    label: '渠道与协作',
    order: 20,
    component: pxChannels,
    icon,
    missingNativeMessage: '官方机器人页面未启用'
  })
  const states: boolean[] = []
  const offState = nav.subscribeState(() => states.push(nav.getSnapshot().nativeActive))

  const sidebarEntry = f.core
    .entriesOfSlot('sidebar.panellist')
    .find((entry: any) => entry.options.id === 'im-bots')
  assert.equal(sidebarEntry.options.label, '渠道与协作')
  const mainEntry = () =>
    f.core.entriesOfSlot('main').find((entry: any) => entry.options.key === 'im-bots').component
  assert.equal(mainEntry(), pxChannels)
  assert.equal(nav.getSnapshot().nativeActive, false)

  nav.openNative()
  assert.equal(mainEntry(), officialBots)
  assert.equal(nav.getSnapshot().nativeActive, true)
  assert.equal(f.host.layout.panelInfo.getSnapshot().activePanelId, 'im-bots')

  nav.open()
  assert.equal(mainEntry(), pxChannels)
  assert.equal(nav.getSnapshot().nativeActive, false)
  assert.deepEqual(states, [true, false])

  offState()
  nav.dispose()
  assert.equal(mainEntry(), officialBots)
  offNative()
  offNativeIcon()
  f.navigation.dispose()
})
