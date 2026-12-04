import type { WorkspaceFeatureContext } from '../../shared/workspace/contracts'
export const name = 'dsh-px-schedules'
export const inject = ['pxWorkspace']
export function apply(ctx: WorkspaceFeatureContext): void {
  ctx.pxWorkspace.mount(ctx, 'schedules')
}
