import test from 'node:test'
import assert from 'node:assert/strict'
import {
  notifyRoleCatalogChanged,
  rememberRole,
  savedRole,
  subscribeRoleSelection,
  switchHeroRole
} from '../../packages/dsh-px-memory/src/client/role-navigation-client'

test('switchHeroRole stages selection when no blank session exists yet', async () => {
  const remembered: string[] = []
  const result = await switchHeroRole(
    {
      nativeNavigation: true,
      remember: (id) => remembered.push(id),
      postMemory: async () => {
        throw new Error('should not post memory')
      },
      postRoles: async () => {
        throw new Error('should not post roles')
      },
      prepareCreatedSession: async () => {},
      openSession: () => {},
      uuid: () => '11111111-1111-4111-8111-111111111111'
    },
    'role-whale'
  )
  assert.deepEqual(result, { switched: 'staged' })
  assert.deepEqual(remembered, ['role-whale'])
})

test('switchHeroRole uses native uiWorkspace.startSession with clearPreviousDraft: false when supported', async () => {
  const calls: Array<{ workspaceId: string | undefined; clearPreviousDraft?: boolean }> = []
  const remembered: string[] = []
  const result = await switchHeroRole(
    {
      sessionId: 'session-blank-1',
      workspaceId: 'ws-default',
      locked: true,
      revision: 3,
      nativeNavigation: true,
      remember: (id) => remembered.push(id),
      startSession: async (workspaceId, options) => {
        calls.push({ workspaceId, clearPreviousDraft: options?.clearPreviousDraft })
      },
      postMemory: async () => {
        throw new Error('should not post memory')
      },
      postRoles: async () => {
        throw new Error('should not post roles')
      },
      prepareCreatedSession: async () => {},
      openSession: () => {},
      uuid: () => '11111111-1111-4111-8111-111111111111'
    },
    'role-whale'
  )
  assert.deepEqual(result, { switched: 'native-navigation' })
  assert.deepEqual(remembered, ['role-whale'])
  assert.deepEqual(calls, [{ workspaceId: 'ws-default', clearPreviousDraft: false }])
})

test('switchHeroRole rebinds unlocked blank session in place when native navigation is absent', async () => {
  const memoryPosts: Array<{ sessionId: string; body: unknown }> = []
  const result = await switchHeroRole(
    {
      sessionId: 'session-blank-2',
      workspaceId: 'ws-default',
      locked: false,
      revision: 7,
      nativeNavigation: false,
      remember: () => {},
      postMemory: async (sessionId, body) => {
        memoryPosts.push({ sessionId, body })
      },
      postRoles: async () => {
        throw new Error('should not create session')
      },
      prepareCreatedSession: async () => {},
      openSession: () => {},
      uuid: () => '11111111-1111-4111-8111-111111111111'
    },
    'role-whale'
  )
  assert.deepEqual(result, { switched: 'rebound-blank' })
  assert.deepEqual(memoryPosts, [
    { sessionId: 'session-blank-2', body: { type: 'select', roleId: 'role-whale', revision: 7 } }
  ])
})

test('switchHeroRole falls back to creating a role session when blank session is locked without native navigation', async () => {
  const rolePosts: unknown[] = []
  const prepared: string[] = []
  const opened: string[] = []
  const result = await switchHeroRole(
    {
      sessionId: 'session-locked-3',
      workspaceId: 'ws-default',
      locked: true,
      revision: 7,
      nativeNavigation: false,
      remember: () => {},
      postMemory: async () => {
        throw new Error('should not rebind locked session')
      },
      postRoles: async (body) => {
        rolePosts.push(body)
        return { createdSessionId: 'session-new-4' }
      },
      prepareCreatedSession: async (id) => {
        prepared.push(id)
      },
      openSession: (id) => {
        opened.push(id)
      },
      uuid: () => '22222222-2222-4222-8222-222222222222'
    },
    'role-whale'
  )
  assert.deepEqual(result, { switched: 'created-session', sessionId: 'session-new-4' })
  assert.deepEqual(rolePosts, [
    {
      type: 'create-session',
      roleId: 'role-whale',
      workspaceId: 'ws-default',
      requestId: '22222222-2222-4222-8222-222222222222'
    }
  ])
  assert.deepEqual(prepared, ['session-new-4'])
  assert.deepEqual(opened, ['session-new-4'])
})

test('rememberRole and notifyRoleCatalogChanged notify subscribers cleanly', () => {
  let hits = 0
  const unsubscribe = subscribeRoleSelection(() => {
    hits++
  })
  rememberRole('default')
  assert.equal(savedRole(), 'default')
  notifyRoleCatalogChanged()
  assert.equal(hits, 2)
  unsubscribe()
  rememberRole(undefined)
  assert.equal(hits, 2)
})
