import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WorkspaceStore } from '../../packages/dsh-px-workspace/src/store'
import { apply } from '../../packages/dsh-px-workspace/src/index'

test('disabling annotations removes its routes while preserving saved annotations and legacy workspace.json compatibility', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'px-feature-')),
    previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const coreOff: Array<() => void> = [],
    featureOff: Array<() => void> = [],
    routes = new Map<string, unknown>()
  let runtime: any
  t.after(() => {
    featureOff.reverse().forEach((f) => f())
    coreOff.reverse().forEach((f) => f())
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  })
  const dir = join(root, 'storages', 'dsh-px-workspace')
  mkdirSync(dir, { recursive: true })
  // Legacy pre-0.14 workspace.json containing retired schedules array must still load annotations cleanly.
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({
      version: 1,
      annotations: [],
      schedules: [{ id: 'legacy-schedule', title: 'retired' }]
    })
  )
  const store = new WorkspaceStore(join(dir, 'workspace.json'))
  store.saveAnnotation(
    { sessionId: 'owner', messageId: 'm1', quote: 'hello', note: 'keep me' },
    { id: 'm1', seq: 1, time: 1, role: 'assistant', text: 'hello world' }
  )
  apply({
    inject: (names, callback) => {
      if (names.includes('workspaceRegistry')) return
      callback({
        provide: (_name, value) => {
          runtime = value
        },
        sessions: { get: () => ({ header: { id: 'owner' }, snapshotEvents: () => [] }) },
        sessionController: {
          inspect: async () => ({ meta: { id: 'owner' }, events: [] }),
          prompt: async () => ({ accepted: true })
        },
        connection: { admit: () => ({ peer: {} }) },
        webServer: {
          register: (route) => {
            routes.set(route.path, route)
            return () => {
              routes.delete(route.path)
            }
          }
        },
        effect: (fn) => {
          coreOff.push(fn())
        }
      })
    }
  })
  assert.equal(routes.has('/dsh-px-workspace/annotations'), false)
  assert.equal(routes.has('/dsh-px-workspace/schedules'), false)
  const owner = { effect: (fn: () => () => void) => featureOff.push(fn()) }
  runtime.mount(owner, 'annotations')
  assert.equal(routes.has('/dsh-px-workspace/annotations'), true)
  assert.equal(routes.has('/dsh-px-workspace/selection'), true)
  featureOff
    .splice(0)
    .reverse()
    .forEach((f) => f())
  assert.equal(routes.has('/dsh-px-workspace/annotations'), false)
  assert.equal(routes.has('/dsh-px-workspace/selection'), false)
  const reopened = new WorkspaceStore(join(dir, 'workspace.json'))
  assert.equal(reopened.annotations('owner').total, 1)
})
