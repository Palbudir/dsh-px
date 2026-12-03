import { createWorkspaceClient, inject } from '../../shared/workspace/runtime'
import { createNativeSidebar } from '../../shared/native-sidebar'
import { SchedulesPanel } from './client/schedules'
import type { Client, Panel } from '../../shared/workspace/contracts'

export { inject }
export function apply(raw: Omit<Client, 'capabilities'>): void {
  const ctx = createWorkspaceClient(raw)
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], (host) => {
    if (typeof host.sidebarRightTabs.entries !== 'function') return
    const sidebar = createNativeSidebar(host)
    host.effect(
      () =>
        sidebar.registerTab({
          id: 'px-schedules',
          title: '定时任务',
          order: 16,
          component: (p: Panel) => <SchedulesPanel key={p.scope.sessionId} {...p} ctx={ctx} />
        }),
      'dsh-px-schedules: panel'
    )
  })
}
