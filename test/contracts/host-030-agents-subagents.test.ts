import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionId } from '@deepseek-ai/dsh-session'
import { childSessionMeta } from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import {
  isAgentOwnedBy,
  presentNativeTools,
  type HostAgentHandle,
  type HostAgentsService
} from '../../packages/shared/host-contracts'
import { FeishuTasks } from '../../packages/dsh-px-channels/src/feishu-tasks'
import { stopNativeTaskActors } from '../../packages/dsh-px-channels/src/core/native-task-stop'
import { MemoryStore } from '../../packages/dsh-px-memory/src/role/store'
import { TurnIdentity } from '../../packages/dsh-px-memory/src/role/identity'
import { RoleResourceAccess } from '../../packages/dsh-px-memory/src/role/role-resources'
import { runAnalysisTask } from '../../packages/dsh-px-memory/src/skills/experience-task'
import { checkpointNativeRefs, readNativeWork } from '../../packages/dsh-px-taskflow/src/native-work'
import { waitForNativeWork } from '../../packages/dsh-px-taskflow/src/work-wait'

function makeFakeAgent(
  ctx: Context,
  id: string,
  header: { id: string; cwd: string; parentSession?: string; origin?: string; delegationDepth?: number }
) {
  const agent = {
    id: SessionId(id),
    status: 'idle',
    ctx: undefined as unknown as Context,
    options: { provider: 'deepseek', model: 'deepseek-chat' },
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    inbox: { nextTurn: [], nextStep: [], remove: () => false },
    cancel: () => {},
    whenIdle: async () => {},
    session: {
      id: SessionId(id),
      header: {
        version: 4 as const,
        createdAt: Date.now(),
        isSeeded: false,
        ...header,
        id: SessionId(header.id),
        ...(header.parentSession ? { parentSession: SessionId(header.parentSession) } : {})
      },
      snapshotEvents: () => []
    }
  }
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  return { scope, agent }
}

test('DSH 0.3.0-rc.4 AgentRegistry has no isOwnedBy; isAgentOwnedBy and FeishuTasks.created work cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'px-host-030-agents-'))
  const cleanups: Array<() => Promise<void> | void> = []
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      await fn()
    }
    rmSync(dir, { recursive: true, force: true })
  })

  const app = new Context()
  app.provide('sessionProjections', {
    register: async () => ({ stateOf: () => ({ lastTurn: 0 }) })
  })
  app.plugin(AgentRegistry)
  await new Promise((r) => setTimeout(r, 30))

  const agents = app.get('agents')
  assert.ok(agents, 'real 0.3.0-rc.4 AgentRegistry should mount')
  assert.equal(
    'isOwnedBy' in (agents as unknown as Record<string, unknown>),
    false,
    'DSH 0.3.0-rc.4 AgentRegistry does not define isOwnedBy'
  )

  const rootBuilt = makeFakeAgent(app, 'task-root', { id: 'task-root', cwd: dir })
  const childMeta = childSessionMeta(rootBuilt.agent as never, 1)
  const childBuilt = makeFakeAgent(app, 'task-child', {
    id: 'task-child',
    cwd: dir,
    parentSession: childMeta.parentSession,
    origin: childMeta.origin,
    delegationDepth: childMeta.delegationDepth
  })
  const sideBuilt = makeFakeAgent(app, 'side-fork', {
    id: 'side-fork',
    cwd: dir,
    parentSession: 'task-root',
    origin: 'side'
  })
  const ordinaryBuilt = makeFakeAgent(app, 'ordinary-new-session', {
    id: 'ordinary-new-session',
    cwd: dir
  })

  cleanups.push(async () => {
    await ordinaryBuilt.scope.dispose()
    await sideBuilt.scope.dispose()
    await childBuilt.scope.dispose()
    await rootBuilt.scope.dispose()
  })

  const detachRoot = agents.enter(rootBuilt.agent as never)
  const detachChild = agents.enter(childBuilt.agent as never)
  const detachSide = agents.enter(sideBuilt.agent as never)
  const detachOrdinary = agents.enter(ordinaryBuilt.agent as never)
  cleanups.push(() => {
    detachOrdinary()
    detachSide()
    detachChild()
    detachRoot()
  })

  const hostAgents = agents as unknown as HostAgentsService
  assert.equal(
    isAgentOwnedBy(
      hostAgents,
      childBuilt.agent as unknown as HostAgentHandle,
      rootBuilt.agent as unknown as HostAgentHandle,
      app
    ),
    true
  )
  assert.equal(
    isAgentOwnedBy(
      hostAgents,
      sideBuilt.agent as unknown as HostAgentHandle,
      rootBuilt.agent as unknown as HostAgentHandle,
      app
    ),
    false,
    'side conversation with parentSession must not be classified as owned subagent'
  )
  assert.equal(
    isAgentOwnedBy(
      hostAgents,
      ordinaryBuilt.agent as unknown as HostAgentHandle,
      rootBuilt.agent as unknown as HostAgentHandle,
      app
    ),
    false
  )

  // Verify FeishuTasks.created does not throw when an official Feishu account is enabled and user clicks +新会话.
  const store = new MemoryStore(join(dir, 'memory.json'))
  const taskChannel = {
    provider: 'feishu' as const,
    accountId: 'lark:cli_test',
    conversationId: 'oc_group_1',
    access: 'public' as const,
    workspace: dir,
    publicInstructions: 'test',
    task: { rootSessionId: 'task-root', requesterId: 'ou_owner_1' }
  }
  store.bind('task-root', { roleId: 'default', channel: taskChannel })
  app.provide('pxMemoryChannels', {
    version: 1,
    inspect: (id?: string) => ({ binding: id ? store.read().bindings[id] : undefined }),
    bind: (id: string, roleId: string, channel: typeof taskChannel, parentId?: string) =>
      store.bind(id, { roleId, channel, ...(parentId ? { parent: parentId } : {}) }),
    channelBindings: () => []
  })

  const account = {
    provider: 'feishu' as const,
    accountId: 'lark:cli_test',
    fingerprint: 'a'.repeat(64),
    enabled: true,
    roleId: 'default',
    routeRevision: 1,
    workspace: dir,
    authorizedUsers: ['ou_owner_1'],
    routes: {},
    conversations: [],
    attention: { mode: 'normal' as const }
  }
  app.provide('pxRoleResources', { allowsChannel: () => true })
  const tasks = new FeishuTasks(
    app,
    account as never,
    () => account as never,
    () => true,
    dir,
    'epoch-1',
    async () => ({ messageId: 'm1' })
  )
  cleanups.push(() => tasks.inbox.close())

  // Must not throw TypeError: agents.isOwnedBy is not a function on ordinary new session or side fork creation.
  assert.doesNotThrow(() => tasks.created(ordinaryBuilt.agent))
  assert.equal(store.read().bindings['ordinary-new-session'], undefined)
  assert.doesNotThrow(() => tasks.created(sideBuilt.agent))
  assert.equal(store.read().bindings['side-fork'], undefined)

  // RoleResourceAccess child ownership works with real 0.3.0-rc.4 AgentRegistry too.
  const identity = new TurnIdentity(store)
  const access = new RoleResourceAccess(
    store,
    identity,
    (id) => agents.get(SessionId(id)) as unknown as HostAgentHandle | undefined,
    (child, parent) => isAgentOwnedBy(hostAgents, child as HostAgentHandle, parent as HostAgentHandle, app)
  )
  access.save('default', 0, {
    tools: { mode: 'selected', names: ['allowed_tool'] },
    channels: { mode: 'native', accounts: [] }
  })
  const visible = access.filter(childBuilt.agent as unknown as HostAgentHandle, [
    { name: 'allowed_tool' },
    { name: 'blocked_tool' }
  ])
  assert.deepEqual(
    visible.map((tool) => tool.name),
    ['allowed_tool']
  )
})

test('DSH 0.3.0-rc.4 stopNativeTaskActors calls subagents.drainDescendants and runAnalysisTask sends flattened spec', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'px-host-030-subagent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const app = new Context()
  app.provide('sessionProjections', {
    register: async () => ({ stateOf: () => ({ lastTurn: 0 }) })
  })
  app.plugin(AgentRegistry)
  app.plugin(SystemPrompt)
  app.plugin(Tools)
  await new Promise((r) => setTimeout(r, 30))
  presentNativeTools(app.get('tools'))

  const agents = app.get('agents')
  assert.ok(agents, 'real 0.3.0-rc.4 AgentRegistry should mount')
  const parentBuilt = makeFakeAgent(app, 'parent-root', { id: 'parent-root', cwd: dir })
  t.after(() => parentBuilt.scope.dispose())
  const detachParent = agents.enter(parentBuilt.agent as never)
  t.after(() => detachParent())

  let drainedParents: unknown[] | undefined
  let capturedSpec: Record<string, unknown> | undefined
  app.provide('subagents', {
    drainDescendants: async (parents: unknown[]) => {
      drainedParents = parents
    },
    startActivation: async (spec: Record<string, unknown>) => {
      capturedSpec = spec
      const childId = String(spec.childId)
      const childBuilt = makeFakeAgent(app, childId, {
        id: childId,
        cwd: dir,
        parentSession: 'parent-root',
        origin: 'subagent',
        delegationDepth: 1
      })
      const childTools = childBuilt.scope.ctx.get('tools')
      assert.ok(childTools, 'child tools service should mount')
      childTools.register({
        name: 'structured_output',
        description: 'Return structured output',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object' }, render: () => [] },
        execute: async () => ({ ok: true })
      })
      const detachChild = agents.enter(childBuilt.agent as never)
      await agents.announce(childBuilt.agent as never, 'startup')
      return {
        childId,
        result: Promise.resolve({ stopReason: 'completed', structured: { summary: 'ok' } }),
        dispose: async () => {
          detachChild()
          await childBuilt.scope.dispose()
        }
      }
    }
  })

  await stopNativeTaskActors(app, [parentBuilt.agent], new Map())
  assert.deepEqual(drainedParents, [parentBuilt.agent])

  const analysis = await runAnalysisTask(
    app,
    parentBuilt.agent,
    'Summarize evidence',
    {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
      additionalProperties: false
    },
    new AbortController().signal,
    { label: '0.3.0 contract check' }
  )
  assert.deepEqual(analysis.value, { summary: 'ok' })
  assert.ok(capturedSpec, 'startActivation should have been called')
  assert.equal('request' in capturedSpec, false, '0.3.0-rc.4 SubagentActivationSpec is flattened')
  assert.equal(capturedSpec.parent, parentBuilt.agent)
  assert.ok(Array.isArray(capturedSpec.prompt))
  assert.ok(capturedSpec.outputSchema)
})

test('DSH 0.3.0-rc.4 taskflow readNativeWork, checkpointNativeRefs and work_wait work without projections.restore or teams.membership', async () => {
  const app = new Context()
  app.provide('sessions', { get: () => undefined, list: () => [] })
  app.provide('sessionData', {
    registerState: () => () => {},
    getStatesFromCache: () => undefined
  })
  app.plugin(SessionProjectionRegistry)
  await new Promise((r) => setTimeout(r, 30))

  const projections = app.get('sessionProjections')
  assert.ok(projections, 'real 0.3.0-rc.4 SessionProjectionRegistry should mount')
  assert.equal(
    'restore' in (projections as unknown as Record<string, unknown>),
    false,
    'DSH 0.3.0-rc.4 SessionProjectionRegistry has no restore()'
  )

  const liveAgent = {
    id: 'lead-1',
    status: 'idle',
    ctx: app,
    inbox: { nextStep: [] },
    session: { id: 'lead-1', header: { id: 'lead-1' } }
  }
  const tasks = [
    {
      id: 'task-1',
      revision: 2,
      subject: 'Audit 0.3.0 contracts',
      status: 'in_progress',
      ownerName: 'worker-1',
      blockedBy: [],
      ready: false,
      writeScopeWarnings: []
    }
  ]

  app.provide('agents', { get: (id: string) => (id === 'lead-1' ? liveAgent : undefined) })
  app.provide('goals', { get: () => null })
  app.provide('jobs', {
    list: () => [],
    events: { subscribe: () => () => {} }
  })
  app.provide('agentTeams', {
    isEnabled: () => true,
    listTasks: () => tasks,
    getTask: (_agent: unknown, id: string) => tasks.find((item) => item.id === id)
  })
  app.provide('subagents', {
    rootOf: () => liveAgent,
    capacityOf: () => ({ running: 1, limit: 8 }),
    listDescendants: async () => [
      { kind: 'child', id: 'child-1', name: 'worker-1', path: 'worker-1', activity: 'running' }
    ]
  })
  app.provide('sessionQuery', {
    observeSession: async (id: string) => ({
      header: { id },
      inheritedEventCount: 0,
      events: [],
      projections: {
        values: {
          goal: null,
          agentTeam: { enabled: true, tasks },
          subagentCatalog: [{ id: 'child-1', name: 'worker-1', label: 'worker', mode: 'continuable' }]
        }
      },
      [Symbol.dispose]() {}
    })
  })

  const refs = checkpointNativeRefs(app, liveAgent, ['task-1'])
  assert.deepEqual(refs, { team: { id: 'lead-1', tasks: [{ id: 'task-1', revision: 2 }] } })

  const liveWork = await readNativeWork(app, 'lead-1')
  assert.equal(liveWork.team.status, 'available')
  if (liveWork.team.status === 'available') {
    assert.equal(liveWork.team.value?.id, 'lead-1')
    assert.equal(liveWork.team.value?.role, 'lead')
    assert.equal(liveWork.team.value?.members.length, 2)
    assert.equal(liveWork.team.value?.tasks.length, 1)
  }

  const storedWork = await readNativeWork(app, 'stored-lead')
  assert.equal(storedWork.source, 'stored')
  assert.equal(storedWork.goal.status, 'available')
  assert.equal(storedWork.team.status, 'available')
  if (storedWork.team.status === 'available') {
    assert.equal(storedWork.team.value?.id, 'stored-lead')
    assert.equal(storedWork.team.value?.members.length, 2)
    assert.equal(storedWork.team.value?.tasks.length, 1)
  }

  // work_wait observes subagent/end when 0.3.0-rc.4 subagents are running.
  const waiting = waitForNativeWork(app as never, liveAgent, new AbortController().signal, 2000)
  setTimeout(() => {
    ;(app as unknown as { emit: (ev: string, payload: unknown) => void }).emit('subagent/end', {
      id: 'child-1',
      parentSessionId: 'lead-1'
    })
  }, 20)
  const wake = await waiting
  assert.equal(wake.reason, 'team-change')
})
