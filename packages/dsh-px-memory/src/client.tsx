import { useSyncExternalStore } from 'react'
import { installUiStyles } from '../../shared/ui'
import { installOwnedStyle } from '../../shared/workspace/contracts'
import { MemoryPanel } from './client/memory-panel'
import { registerMemoryWorkspace, type MemoryWorkspaceHost } from './client/memory-workspace'
import { registerMnemonKnowledgePage, type MnemonPageHost } from './client/mnemon-page'
import { registerMnemonSkillNavigation } from './client/mnemon-skill-navigation'
import { registerRoleNavigationClient, type RoleNavigationHost } from './client/role-navigation-client'
import { HeroRoleSelector, type HeroRoleWorkspace } from './client/hero-role-selector'
import { SessionPresetBadge, SessionRoleBadge } from './client/session-role-badge'

export { MemoryPanel } from './client/memory-panel'

export const inject: string[] = []

const ROLE_CHROME_CSS = `
.px-role-chip-anchor{position:relative;display:inline-flex;align-items:center;min-width:54px;max-width:100%}
.px-hero-role-chip{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:min(100%,240px);min-height:28px;height:28px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary,#20242d);font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color 120ms ease}
.px-hero-role-chip:not(:disabled):hover,.px-hero-role-chip[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.06))}
.px-hero-role-chip:disabled{cursor:default;opacity:.5}
.px-hero-role-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.px-role-menu,.px-role-popover{box-sizing:border-box;padding:6px;max-height:min(420px,calc(100dvh - 32px));overflow:auto;background:var(--px-bg,#fff);border:1px solid var(--px-border,#d9dee7);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,0.14);z-index:1200}
.px-role-popover{padding:12px 14px}
.px-role-menu-header{padding:6px 10px 4px;font-size:11px;color:var(--px-muted,#657080)}
.px-role-menu-empty{padding:8px 10px;font-size:12px;color:var(--px-muted,#657080)}
.px-role-item{display:flex!important;width:100%;align-items:center;justify-content:space-between!important;gap:8px;min-height:32px!important;padding:5px 10px!important;border-color:transparent!important;background:transparent!important;border-radius:8px;text-align:left}
.px-role-item:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.06))!important}
.px-role-item-active{background:color-mix(in srgb,var(--px-accent,#466dea) 10%,var(--px-bg,#fff))!important;color:var(--px-accent,#466dea)!important}
.px-role-item-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.px-role-item-meta{flex:none;font-size:11px;color:var(--px-muted,#657080)}
.px-role-menu-sep{height:1px;background:var(--px-border,#d9dee7);margin:5px 4px}
.px-role-create-row{display:flex;gap:6px;padding:4px 6px}
.px-role-create-row input{flex:1;min-width:0;padding:4px 8px!important;font-size:12px}
.px-session-role-badge{display:inline-flex;align-items:center;gap:4px;max-width:190px;min-height:24px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,#d9dee7);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#657080);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer;flex:none;transition:background-color 120ms ease,color 120ms ease}
.px-session-role-badge:hover,.px-session-role-badge[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.06));color:var(--dsw-alias-label-primary,#20242d)}
.px-session-role-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.px-session-channel-tag{flex:none;font-size:11px;opacity:.75}
.px-session-preset-badge{display:inline-flex;align-items:center;height:22px;padding:0 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-1,#f4f6fa);color:var(--dsw-alias-label-secondary,#657080);font-size:11px;white-space:nowrap;flex:none}
.px-role-popover-title{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.px-role-handoff-box{border-top:1px solid var(--px-border,#d9dee7);padding-top:10px;margin-top:4px}
`

interface SessionProjectionRow {
  id: string
  displayTitle?: string
  retainedBy?: Readonly<Record<string, number>>
  projectionValues?: { agentPreset?: string | null }
}

type MemoryClientHost = Omit<
  MemoryWorkspaceHost & MnemonPageHost & RoleNavigationHost,
  'slots' | 'effect' | 'sessions'
> & {
  sessions: MemoryWorkspaceHost['sessions'] & {
    list: {
      subscribe: (listener: () => void) => () => void
      getSnapshot: () => { current?: string; byId: Record<string, SessionProjectionRow> }
    }
  }
  slots: {
    inject: (name: string, register: () => unknown) => () => void
    register: (
      options: { name: string; key?: string; id?: string; priority?: number; order?: number; label?: string },
      component: unknown
    ) => () => void
    entries: MemoryWorkspaceHost['slots']['entries']
    subscribe: MemoryWorkspaceHost['slots']['subscribe']
  }
  effect: (factory: () => void | (() => void), label: string) => () => void
}

interface MemoryClientContext {
  effect?: (fn: () => () => void, label: string) => unknown
  inject: (services: string[], callback: (host: MemoryClientHost) => unknown) => unknown
}

interface HeroSlotProps {
  sessionId?: string
  useWorkspaces?: <T>(selector: (snapshot: { items: readonly HeroRoleWorkspace[] }) => T) => T
  useSessionRetainInfo?: <T>(
    selector: (info: { retainedBy?: Readonly<Record<string, number>> } | undefined) => T
  ) => T
}

function HeroRoleSeat({
  host,
  props,
  openDirectory
}: {
  host: MemoryClientHost
  props: HeroSlotProps
  openDirectory: (sessionId?: string) => void
}): unknown {
  const list = useSyncExternalStore(host.sessions.list.subscribe, host.sessions.list.getSnapshot)
  const retainedFromSlot = props.useSessionRetainInfo?.((info) => info?.retainedBy)
  const retainedBy =
    retainedFromSlot ?? (props.sessionId ? list.byId[props.sessionId]?.retainedBy : undefined)
  const workspaceId = props.useWorkspaces?.((snapshot) =>
    props.sessionId
      ? snapshot.items.find((item) => item.sessionIds.includes(props.sessionId!))?.workspaceId
      : undefined
  )
  if (props.sessionId !== undefined && retainedBy !== undefined && (retainedBy.mainView ?? 0) === 0) {
    return null
  }
  return (
    <HeroRoleSelector
      host={host}
      sessionId={props.sessionId}
      workspaceId={workspaceId}
      openDirectory={openDirectory}
    />
  )
}

function SessionPresetHeaderSeat({
  host,
  sessionId
}: {
  host: MemoryClientHost
  sessionId?: string
}): unknown {
  const list = useSyncExternalStore(host.sessions.list.subscribe, host.sessions.list.getSnapshot)
  const presetId = sessionId ? list.byId[sessionId]?.projectionValues?.agentPreset : undefined
  return <SessionPresetBadge presetId={presetId} />
}

export function apply(ctx: MemoryClientContext): void {
  installUiStyles(ctx)
  installOwnedStyle(ctx, 'memory-role-chrome', ROLE_CHROME_CSS)
  ctx.inject(['slots', 'layout', 'sessions', 'uiWorkspace', 'sidebarRight'], (host) =>
    host.effect(() => {
      const roleNavigation = registerRoleNavigationClient(host)
      const workspace = registerMemoryWorkspace(host, MemoryPanel)
      const nativePage = registerMnemonKnowledgePage(host, workspace.open)
      const skillNavigation = registerMnemonSkillNavigation(host, workspace.openSkill)
      const heroRole = host.slots.inject('conversation.hero.agentPreset', () =>
        host.slots.register(
          { name: 'conversation.hero.agentPreset', priority: -10 },
          (props: HeroSlotProps) => (
            <HeroRoleSeat host={host} props={props ?? {}} openDirectory={workspace.openDirectory} />
          )
        )
      )
      const hideComposerPreset = host.slots.inject('conversation.input.left', () =>
        host.slots.register(
          { name: 'conversation.input.left', id: 'agent-preset', priority: -10 },
          () => null
        )
      )
      const headerRoleBadge = host.slots.inject('conversation.session.header.actions', () =>
        host.slots.register(
          { name: 'conversation.session.header.actions', id: 'dsh-px-role-badge', order: -20 },
          (props: { sessionId?: string }) => (
            <SessionRoleBadge
              host={host}
              sessionId={props?.sessionId}
              openMaterials={workspace.openMaterials}
            />
          )
        )
      )
      const headerPresetFilter = host.slots.inject('conversation.session.header.actions', () =>
        host.slots.register(
          { name: 'conversation.session.header.actions', id: 'agent-preset', priority: -10, order: -10 },
          (props: { sessionId?: string }) => (
            <SessionPresetHeaderSeat host={host} sessionId={props?.sessionId} />
          )
        )
      )
      return () => {
        roleNavigation()
        heroRole()
        hideComposerPreset()
        headerRoleBadge()
        headerPresetFilter()
        nativePage()
        skillNavigation()
        workspace.dispose()
      }
    }, 'memory: unified workspace')
  )
}
