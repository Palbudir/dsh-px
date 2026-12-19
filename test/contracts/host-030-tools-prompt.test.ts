import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { presentNativeTools } from '../../packages/shared/host-contracts'
import { MemoryStore } from '../../packages/dsh-px-memory/src/role/store'
import { TurnIdentity } from '../../packages/dsh-px-memory/src/role/identity'
import {
  RoleResourceAccess,
  installRoleResourceAccess,
  resourceToolCatalog
} from '../../packages/dsh-px-memory/src/role/role-resources'

test('DSH 0.3.0-rc.4 SystemPrompt.assemble (no assembly.tools) works with installRoleResourceAccess and presentNativeTools', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'px-host-030-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const app = new Context() as any
  app.provide('sessionProjections', {
    register: () => () => {},
    stateOf: () => ({ sections: [], complete: false, needsRebuild: false })
  })
  app.plugin(SystemPrompt)
  app.plugin(Tools)
  await new Promise((r) => setTimeout(r, 30))

  const tools = app.get('tools')
  const systemPrompt = app.get('systemPrompt')
  presentNativeTools(tools)

  const registerSimple = (targetTools: any, name: string, description: string) =>
    targetTools.register({
      name,
      description,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_: unknown, v: string) => [{ type: 'text', text: v }] },
      execute: async () => 'ok'
    })

  registerSimple(tools, 'allowed_tool', 'Allowed tool')
  registerSimple(tools, 'blocked_tool', 'Blocked tool')

  const store = new MemoryStore(join(dir, 'memory.json'))
  let currentTurn = 1
  const identity = new TurnIdentity(store, () => ({ lastTurn: currentTurn }))
  const access = new RoleResourceAccess(store, identity)
  access.save('default', 0, {
    tools: { mode: 'selected', names: ['allowed_tool'] },
    channels: { mode: 'native', accounts: [] }
  })

  const liveAgents: any[] = []
  app.provide('agents', { list: () => liveAgents })

  const disposeAccess = installRoleResourceAccess(app, access)
  t.after(() => disposeAccess())
  await new Promise((r) => setTimeout(r, 20))

  // resourceToolCatalog must enumerate 0.3.0 registered tools via tools.registrations.getAll().
  const catalog = resourceToolCatalog(app).map((entry) => entry.name)
  assert.deepEqual(catalog, ['allowed_tool', 'blocked_tool'])

  // Create a real scoped Agent and announce agent/created.
  const agent: any = {
    id: 'session-role-check',
    session: { id: 'session-role-check', header: { id: 'session-role-check', cwd: dir } }
  }
  const agentScope = createScope(app, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  liveAgents.push(agent)
  app.emit('agent/created', { agent })

  // Real 0.3.0 SystemPrompt.assemble passes { sections, contexts, variables } without .tools!
  const assembled = await systemPrompt.assemble({ agent, scope: agent })
  assert.deepEqual(
    assembled.tools.map((entry: { name: string }) => entry.name),
    ['allowed_tool']
  )

  // Registering a second denied tool later (`tools/change`) must keep BOTH previously and newly denied tools hidden.
  registerSimple(tools, 'blocked_tool_2', 'Second blocked tool')
  const assembledAfterRegister = await systemPrompt.assemble({ agent, scope: agent })
  assert.deepEqual(
    assembledAfterRegister.tools.map((entry: { name: string }) => entry.name),
    ['allowed_tool']
  )

  // Mid-turn save granting blocked_tool keeps monotonic turn-1 restriction (new grants apply on next turn).
  const roleResources = app.get('pxRoleResources')
  roleResources.save('default', 1, {
    tools: { mode: 'selected', names: ['allowed_tool', 'blocked_tool'] },
    channels: { mode: 'native', accounts: [] }
  })
  const assembledMidTurn = await systemPrompt.assemble({ agent, scope: agent })
  assert.deepEqual(
    assembledMidTurn.tools.map((entry: { name: string }) => entry.name),
    ['allowed_tool']
  )

  // On the next turn, saving/re-syncing policy unmasks newly granted blocked_tool while keeping blocked_tool_2 hidden.
  currentTurn = 2
  roleResources.save('default', 2, {
    tools: { mode: 'selected', names: ['allowed_tool', 'blocked_tool'] },
    channels: { mode: 'native', accounts: [] }
  })
  const assembledNextTurn = await systemPrompt.assemble({ agent, scope: agent })
  assert.deepEqual(assembledNextTurn.tools.map((entry: { name: string }) => entry.name).sort(), [
    'allowed_tool',
    'blocked_tool'
  ])

  // Scoped preset/child native tool allowlist via presentNativeTools(tools, allow) works without presentAs().
  const childAgent: any = {
    id: 'session-child-native',
    session: { id: 'session-child-native', header: { id: 'session-child-native', cwd: dir } }
  }
  const childScope = createScope(app, childAgent)
  childAgent.ctx = childScope.ctx
  t.after(() => childScope.dispose())
  const childTools = childScope.ctx.get('tools')
  registerSimple(childTools, 'scoped_only_tool', 'Scoped native tool')
  presentNativeTools(childTools, ['scoped_only_tool'])

  const childAssembled = await systemPrompt.assemble({ agent: childAgent, scope: childAgent })
  assert.deepEqual(
    childAssembled.tools.map((entry: { name: string }) => entry.name),
    ['scoped_only_tool']
  )
})
