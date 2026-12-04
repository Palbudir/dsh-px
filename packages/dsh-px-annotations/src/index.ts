import type { WorkspaceFeatureContext } from '../../shared/workspace/contracts'
export const name = 'dsh-px-annotations'
export const inject = ['pxWorkspace']
export function apply(ctx: WorkspaceFeatureContext): void {
  ctx.pxWorkspace.mount(ctx, 'annotations')
}
