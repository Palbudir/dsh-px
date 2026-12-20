import { createWorkspaceClient, inject } from '../../shared/workspace/runtime'
import { SessionBar } from './client/session-bar'
import type { Client } from '../../shared/workspace/contracts'
export { inject }
export function apply(raw: Omit<Client, 'capabilities'>): void {
  const ctx = createWorkspaceClient(raw)
  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'dsh-px-workspace',
        order: 10,
        registrant: 'dsh-px-workspace'
      },
      (props: { sessionId?: string }) => <SessionBar ctx={ctx} sessionId={props?.sessionId} />
    )
  )
}
