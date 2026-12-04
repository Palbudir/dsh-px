import { createNativeSidebar, type NativeSidebarHost } from '../../shared/native-sidebar'
import { installUiStyles } from '../../shared/ui'
import { MemoryPanel } from './client/memory-panel'
import { registerMemoryWorkspace, type MemoryWorkspaceHost } from './client/memory-workspace'
import { registerMnemonKnowledgePage, type MnemonPageHost } from './client/mnemon-page'
import { registerMnemonSkillNavigation } from './client/mnemon-skill-navigation'
import {
  registerPersonaNavigationClient,
  type PersonaNavigationHost
} from './client/persona-navigation-client'

export { MemoryPanel } from './client/memory-panel'

export const inject: string[] = []

type MemoryClientHost = Omit<
  NativeSidebarHost & MemoryWorkspaceHost & MnemonPageHost & PersonaNavigationHost,
  'slots' | 'effect'
> & {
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

export function apply(ctx: MemoryClientContext): void {
  installUiStyles(ctx)
  ctx.inject(['slots', 'layout', 'sessions', 'uiWorkspace', 'sidebarRight', 'sidebarRightTabs'], (host) =>
    host.effect(() => {
      const personaNavigation = registerPersonaNavigationClient(host)
      const workspace = registerMemoryWorkspace(host, MemoryPanel)
      const nativePage = registerMnemonKnowledgePage(host, workspace.open)
      const skillNavigation = registerMnemonSkillNavigation(host, workspace.openSkill)
      const sidebar = createNativeSidebar(host).registerTab({
        id: 'dsh-px-memory',
        title: '记忆与知识',
        order: 17,
        component: ({ scope }) => (
          <div className="px-ui" style={{ padding: 16 }}>
            <h3>记忆与知识</h3>
            <p>人格约定、历史检索、知识与 Skills 在同一个页面管理。</p>
            <button onClick={() => workspace.open(scope.sessionId)}>打开记忆与知识</button>
          </div>
        )
      })
      return () => {
        personaNavigation()
        sidebar()
        nativePage()
        skillNavigation()
        workspace.dispose()
      }
    }, 'memory: unified workspace')
  )
}
