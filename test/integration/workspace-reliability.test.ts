import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { WorkspaceStore } from '../../packages/dsh-px-workspace/src/store'
import { SessionContentIndex, type RecordEvent } from '../../packages/dsh-px-workspace/src/model'
import { EvidenceIndex, evidenceDetail, reviewEvents } from '../../packages/dsh-px-taskflow/src/evidence'
import { apply as workspace } from '../../packages/dsh-px-workspace/src/index'
import { apply as taskflow, POLICY } from '../../packages/dsh-px-taskflow/src/index'
import { localHandler } from '../http-fixture'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dshpx-reliability-'))
  const path = join(root, 'state.json')
  return {
    root,
    path,
    store: new WorkspaceStore(path),
    close: () => rmSync(root, { recursive: true, force: true })
  }
}
const event = (seq: number, type: string, data: any): RecordEvent => ({ seq, type, data, time: seq * 1000 })
const rpc = (id: string) => ({
  id: 'message-' + id,
  source: { kind: 'user', rpcId: id },
  content: [{ type: 'text', text: 'fixture' }]
})
const sampleMessage = { id: 'source', role: 'assistant' as const, text: 'visible source', seq: 1, time: 1 }

test('durable snapshots recover corrupt data explicitly and preserve the corrupt original', () => {
  const f = fixture()
  try {
    f.store.saveAnnotation(
      { sessionId: 'owner', messageId: 'source', quote: 'visible', note: 'saved note' },
      sampleMessage
    )
    const original = '{corrupt but must remain'
    writeFileSync(f.path, original)
    assert.throws(() => new WorkspaceStore(f.path), /无法读取/)
    const status = WorkspaceStore.status(f.path)
    assert.equal(status.ready, false)
    assert.equal(status.snapshots.find((s) => s.id === 'last-good')?.annotations, 1)
    assert.throws(() => WorkspaceStore.restore(f.path, 'last-good', 'stale'), /已变化/)
    assert.equal(readFileSync(f.path, 'utf8'), original)
    assert.throws(() => WorkspaceStore.restore(f.path, '../state', status.revision), /无效/)
    const restored = WorkspaceStore.restore(f.path, 'last-good', status.revision, 5000)
    assert.equal(restored.snapshot().annotations[0].note, 'saved note')
    const preserved = readdirSync(f.root).find((name) => name.includes('.corrupt-'))!
    assert.equal(readFileSync(join(f.root, preserved), 'utf8'), original)
    assert.equal(WorkspaceStore.status(f.path).ready, true)
  } finally {
    f.close()
  }
})

test('backup write failure never overwrites the main state or reports an uncommitted annotation as saved', () => {
  const f = fixture()
  try {
    const saved = f.store.saveAnnotation(
      { sessionId: 'owner', messageId: 'source', quote: 'visible', note: 'original' },
      sampleMessage,
      1000
    )
    const original = readFileSync(f.path, 'utf8')
    mkdirSync(f.path + '.previous.json')
    assert.throws(
      () => f.store.saveAnnotation({ ...saved, note: 'not committed' }, sampleMessage, 2000),
      /未写入修改/
    )
    assert.equal(readFileSync(f.path, 'utf8'), original)
    assert.equal(f.store.snapshot().annotations[0].note, 'original')
  } finally {
    f.close()
  }
})

test('a missing primary file with a valid snapshot requires explicit recovery, never an empty reset', () => {
  const f = fixture()
  try {
    f.store.saveAnnotation(
      { sessionId: 'owner', messageId: 'source', quote: 'visible', note: 'retained' },
      sampleMessage
    )
    unlinkSync(f.path)
    assert.throws(() => new WorkspaceStore(f.path), /无法读取/)
    const status = WorkspaceStore.status(f.path)
    assert.equal(status.ready, false)
    assert.equal(status.revision, 'missing')
    const recovered = WorkspaceStore.restore(f.path, 'last-good', status.revision)
    assert.equal(recovered.snapshot().annotations[0].note, 'retained')
  } finally {
    f.close()
  }
})

test('stale store instances and external edits cannot overwrite newer persisted data', () => {
  const f = fixture()
  try {
    const saved = f.store.saveAnnotation(
      { sessionId: 'owner', messageId: 'source', quote: 'visible', note: 'original' },
      sampleMessage,
      1000
    )
    const stale = new WorkspaceStore(f.path)
    f.store.saveAnnotation({ ...saved, note: 'newer committed value' }, sampleMessage, 2000)
    assert.throws(
      () => stale.saveAnnotation({ ...saved, note: 'stale overwrite' }, sampleMessage, 3000),
      /其他操作修改/
    )
    assert.equal(new WorkspaceStore(f.path).snapshot().annotations[0].note, 'newer committed value')
  } finally {
    f.close()
  }
})

test('changed-file summaries explicitly report their total and bounded truncation', () => {
  const events: RecordEvent[] = []
  for (let i = 0; i < 240; i++) {
    events.push(
      event(events.length, 'tool/call', {
        callId: 'write-' + i,
        name: 'write',
        arguments: JSON.stringify({ path: 'file-' + i })
      })
    )
    events.push(
      event(events.length, 'tool/result', {
        message: {
          content: [
            { type: 'tool-result', toolCallId: 'write-' + i, content: [{ type: 'text', text: 'saved' }] }
          ]
        }
      })
    )
  }
  const result = reviewEvents(new EvidenceIndex().update(events), false)
  assert.equal(result.changedFiles.length, 200)
  assert.equal(result.changedFilesTotal, 240)
  assert.equal(result.changedFilesTruncated, true)
  assert.equal(reviewEvents([], false).changedFilesTruncated, false)
})

test('queued removal and pre-step rewrite are not credited as completed work', () => {
  const cancelled = new SessionContentIndex().update([
    event(0, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [rpc('cancel')] }),
    event(1, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 1,
      inserted: [],
      outcome: 'canceled'
    })
  ])
  assert.equal(cancelled.dispatch('cancel')?.status, 'cancelled')
  const rewritten = new SessionContentIndex().update([
    event(0, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [rpc('rewrite')] }),
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  ])
  assert.equal(rewritten.dispatch('rewrite')?.status, 'cancelled')
  assert.equal(rewritten.dispatch('unknown'), undefined)
})

test('10,000-event content index appends once and pages artifacts sharing one event without omission', () => {
  const events = Array.from({ length: 10000 }, (_, i) => event(i, 'user/message', rpc('r' + i)))
  const index = new SessionContentIndex().update(events)
  assert.equal(index.processedEvents, 10000)
  index.update(events)
  assert.equal(index.processedEvents, 10000)
  events.push(
    event(10000, 'deliverables/presented', {
      files: Array.from({ length: 75 }, (_, i) => ({ path: `file-${i}.md` }))
    })
  )
  index.update(events)
  assert.equal(index.processedEvents, 10001)
  const paths: string[] = []
  let cursor: string | undefined
  do {
    const page = index.content(undefined, cursor)
    assert.ok(page.messages.length <= 20 && page.artifacts.length <= 20)
    assert.ok(JSON.stringify(page).length < 16000)
    paths.push(...page.artifacts.map((f) => f.path))
    cursor = page.nextArtifactBefore ?? undefined
  } while (cursor)
  assert.equal(new Set(paths).size, 75)
  assert.equal(paths.length, 75)
  assert.equal(index.message('message-r0')?.text, 'fixture')
  assert.throws(() => index.content(undefined, 'invalid'), /分页/)
  index.update([event(0, 'user/message', rpc('new-session'))])
  assert.equal(index.content().artifactTotal, 0)
  assert.equal(index.message('message-r0'), undefined)
})

test('long execution history is incrementally indexed; cold reads do not mutate a running live result', () => {
  const events: RecordEvent[] = [event(0, 'turn/start', { turn: 1 })]
  for (let i = 0; i < 4000; i++) {
    events.push(event(events.length, 'tool/call', { callId: 'c' + i, name: 'read', arguments: '{}' }))
    events.push(
      event(events.length, 'tool/result', {
        message: {
          content: [
            { type: 'tool-result', toolCallId: 'c' + i, content: [{ type: 'text', text: 'result-' + i }] }
          ]
        }
      })
    )
  }
  const index = new EvidenceIndex().update(events)
  assert.equal(index.processedEvents, 8001)
  for (let i = 0; i < 100; i++) {
    reviewEvents(index.update(events), true, { beforeSeq: 8000 - i * 40 })
    evidenceDetail(index, 'c0')
  }
  assert.equal(index.processedEvents, 8001)
  events.push(event(events.length, 'tool/call', { callId: 'pending', name: 'write', arguments: '{}' }))
  index.update(events)
  assert.equal(index.processedEvents, 8002)
  assert.equal(evidenceDetail(index, 'pending', false)?.outcome, 'interrupted')
  assert.equal(evidenceDetail(index, 'pending', true)?.outcome, 'running')
  assert.equal(evidenceDetail(index, 'c0')?.output, 'result-0')
  assert.match(POLICY, /Simple answers need no checkpoint/)
  assert.doesNotMatch(POLICY, /record a ready_for_review|call task_review and record/)
})

test('corrupt business storage leaves content readable and recovery works through the guarded API', async () => {
  const f = fixture(),
    previous = process.env.DSH_HOME,
    routes = new Map<string, any>(),
    cleanups: Array<() => void> = []
  const path = join(f.root, 'storages', 'dsh-px-workspace', 'workspace.json')
  const store = new WorkspaceStore(path)
  store.saveAnnotation(
    { sessionId: 'owner', messageId: 'message-r', quote: 'fixture', note: 'preserve' },
    { id: 'message-r', seq: 0, time: 0, text: 'fixture', role: 'user' }
  )
  writeFileSync(path, '{broken')
  process.env.DSH_HOME = f.root
  try {
    workspace({
      inject: (services, callback) => {
        if (services.includes('workspaceRegistry')) return
        callback({
          provide: (_name, runtime) => {
            runtime.mount({ effect: (fn: () => () => void) => cleanups.push(fn()) }, 'annotations')
          },
          sessions: {
            get: () => ({
              header: { id: 'owner' },
              snapshotEvents: () => [event(0, 'user/message', rpc('r'))]
            })
          },
          sessionController: {
            inspect: async () => {
              throw new Error('not needed')
            },
            prompt: async () => ({ accepted: true })
          },
          connection: { admit: () => ({ peer: {} }) },
          webServer: {
            register: (route) => {
              routes.set(route.path, localHandler(route.handler))
              return () => {}
            }
          },
          effect: (fn) => {
            cleanups.push(fn())
          },
          logger: { warn: () => {} }
        })
      }
    })
    const request = async (route: string, value?: any, validHeader = true) => {
      let status = 0,
        data: any
      const req = Object.assign(Readable.from(value ? [JSON.stringify(value)] : []), {
        method: value ? 'POST' : 'GET',
        url: `/?sessionId=owner`,
        headers: { 'content-type': 'application/json', ...(validHeader ? { 'x-dsh-px-request': '1' } : {}) }
      })
      await routes.get('/dsh-px-workspace/' + route)(req, {
        writeHead: (code: number) => {
          status = code
        },
        end: (text: string) => {
          data = JSON.parse(text)
        }
      })
      return { status, data }
    }
    const content = await request('content')
    assert.equal(content.status, 200)
    assert.equal(content.data.messages[0].text, 'fixture')
    assert.equal((await request('annotations')).status, 503)
    const status = await request('storage')
    assert.equal(status.data.ready, false)
    assert.equal(
      (
        await request(
          'storage',
          { action: 'restore', snapshotId: 'last-good', revision: status.data.revision },
          false
        )
      ).status,
      403
    )
    assert.equal(readFileSync(path, 'utf8'), '{broken')
    const recovered = await request('storage', {
      action: 'restore',
      snapshotId: 'last-good',
      revision: status.data.revision
    })
    assert.equal(recovered.status, 200)
    assert.equal(recovered.data.ready, true)
    assert.equal((await request('annotations')).data.annotations[0].note, 'preserve')
  } finally {
    cleanups.forEach((fn) => fn())
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    f.close()
  }
})

test('cold evidence pages reuse unchanged native revisions and invalidate when storage changes', async () => {
  const routes = new Map<string, any>()
  let revision = 'v1',
    reads = 0,
    closed = 0
  let events: RecordEvent[] = [event(0, 'tool/call', { callId: 'c', name: 'read', arguments: '{}' })]
  taskflow({
    effect: () => {},
    inject: (_services, callback) =>
      callback({
        effect: (fn: any) => fn(),
        tools: { register: () => {} },
        systemPrompt: { section: () => () => {} },
        sessions: { get: () => undefined },
        sessionPersistence: {
          stat: async () => ({ revision }),
          open: async () => ({
            read: async () => {
              reads++
              return { events }
            },
            close: async () => {
              closed++
            }
          })
        },
        connection: { admit: () => ({ peer: {} }) },
        webServer: {
          register: (route: any) => {
            routes.set(route.path, localHandler(route.handler))
            return () => {}
          }
        }
      })
  })
  async function request() {
    let data: any
    await routes.get('/dsh-px-taskflow/evidence')(
      { method: 'GET', url: '/?sessionId=cold&callId=c' },
      {
        writeHead: (status: number) => assert.equal(status, 200),
        end: (text: string) => {
          data = JSON.parse(text)
        }
      }
    )
    return data
  }
  assert.equal((await request()).outcome, 'interrupted')
  await request()
  await request()
  assert.equal(reads, 1)
  events = [
    ...events,
    event(1, 'tool/result', {
      message: {
        content: [{ type: 'tool-result', toolCallId: 'c', content: [{ type: 'text', text: 'new result' }] }]
      }
    })
  ]
  revision = 'v2'
  assert.equal((await request()).output, 'new result')
  assert.equal(reads, 2)
  assert.equal(closed, 2)
})
