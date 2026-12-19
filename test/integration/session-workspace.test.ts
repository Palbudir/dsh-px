import { localHandler } from '../http-fixture'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { artifacts, messages, type RecordEvent } from '../../packages/dsh-px-workspace/src/model'
import { WorkspaceStore } from '../../packages/dsh-px-workspace/src/store'
import { apply } from '../../packages/dsh-px-workspace/src/index'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dshpx-workspace-'))
  const path = join(root, 'state.json')
  return {
    root,
    path,
    store: new WorkspaceStore(path),
    close: () => rmSync(root, { recursive: true, force: true })
  }
}
const event = (seq: number, type: string, data: any): RecordEvent => ({ seq, time: seq * 1000, type, data })
const events = [
  event(1, 'user/message', {
    id: 'u',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '需要核对' }]
  }),
  event(2, 'user/message', {
    id: 'internal',
    source: { kind: 'injected' },
    content: [{ type: 'text', text: 'internal context' }]
  }),
  event(3, 'assistant/message', {
    message: {
      id: 'a',
      content: [
        { type: 'reasoning', text: 'private reasoning' },
        { type: 'text', text: '结果\n待修复' },
        { type: 'tool-call', arguments: 'secret' }
      ]
    }
  }),
  event(4, 'deliverables/presented', { files: [{ path: 'a.md', description: '旧版' }, { path: 'b.html' }] }),
  event(5, 'deliverables/presented', { files: [{ path: 'a.md', description: '新版' }] }),
  event(6, 'tool/result', { output: 'changed c.txt' })
]

test('quotes contain only authored visible text; artifacts come only from explicit presentation', () => {
  assert.deepEqual(
    messages(events).map((m) => m.text),
    ['需要核对', '结果\n待修复']
  )
  assert.equal(artifacts(events).length, 2)
  assert.equal(artifacts(events).find((a) => a.path === 'a.md')?.description, '新版')
})

test('annotations survive reload, validate exact source and reject stale edits/deletes', () => {
  const f = fixture()
  try {
    const source = messages(events)[1]
    const a = f.store.saveAnnotation(
      { sessionId: 's', messageId: 'a', quote: '待修复', note: '检查边界' },
      source,
      100
    )
    assert.equal(new WorkspaceStore(f.path).snapshot().annotations[0].note, '检查边界')
    assert.throws(() => f.store.saveAnnotation({ ...a, quote: '并不存在' }, source), /连续原文/)
    const b = f.store.saveAnnotation({ ...a, note: '已修复' }, source, 101)
    assert.throws(() => f.store.saveAnnotation(a, source), /已变化/)
    assert.throws(() => f.store.deleteAnnotation(a), /已变化/)
    f.store.deleteAnnotation(b)
    assert.equal(f.store.snapshot().annotations.length, 0)
  } finally {
    f.close()
  }
})

test('invalid persisted state is preserved and never replaced with an empty store', () => {
  const f = fixture()
  try {
    writeFileSync(f.path, '{broken')
    assert.throws(() => new WorkspaceStore(f.path), /无法读取/)
    assert.equal(readFileSync(f.path, 'utf8'), '{broken')
  } finally {
    f.close()
  }
})

test('authenticated API rejects write-by-GET and missing CSRF header for annotations and selection', async () => {
  const f = fixture(),
    previous = process.env.DSH_HOME,
    routes = new Map<string, any>(),
    disposers: Array<() => void> = []
  process.env.DSH_HOME = f.root
  try {
    apply({
      inject: (services, cb) => {
        if (services.includes('workspaceRegistry')) return
        cb({
          provide: (_name, runtime) => {
            runtime.mount({ effect: (fn: () => () => void) => disposers.push(fn()) }, 'annotations')
          },
          sessions: {
            get: (id) => ({
              header: { id },
              snapshotEvents: () => events
            })
          },
          sessionController: {
            inspect: async () => {
              throw new Error('not needed')
            },
            prompt: async () => ({ accepted: true })
          },
          effect: (fn) => {
            disposers.push(fn())
          },
          connection: { admit: () => ({ peer: {} }) },
          webServer: {
            register: (r) => {
              routes.set(r.path, localHandler(r.handler))
              return () => {}
            }
          }
        })
      }
    })
    assert.equal(routes.has('/dsh-px-workspace/schedules'), false)
    async function request(
      route: string,
      method: string,
      value: unknown,
      header = true
    ): Promise<{ status: number; data: any }> {
      let status = 0,
        data: any
      const req = Object.assign(Readable.from(value === undefined ? [] : [JSON.stringify(value)]), {
        method,
        url: basePath(route) + (method === 'GET' ? '?sessionId=session-owner' : ''),
        headers: { 'content-type': 'application/json', ...(header ? { 'x-dsh-px-request': '1' } : {}) }
      })
      await routes.get(basePath(route))(req, {
        writeHead: (s: number) => {
          status = s
        },
        end: (b: string) => {
          data = JSON.parse(b)
        }
      })
      return { status, data }
    }
    assert.equal(
      (
        await request(
          'annotations',
          'POST',
          { action: 'save', sessionId: 'session-owner', messageId: 'a', quote: '待修复', note: 'n' },
          false
        )
      ).status,
      403
    )
    assert.equal((await request('selection', 'GET', undefined)).status, 405)
    const saved = await request('annotations', 'POST', {
      action: 'save',
      sessionId: 'session-owner',
      messageId: 'a',
      quote: '待修复',
      note: '检查边界'
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.data.note, '检查边界')
    const list = await request('annotations', 'GET', undefined)
    assert.equal(list.status, 200)
    assert.equal(list.data.total, 1)
  } finally {
    disposers.forEach((fn) => fn())
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    f.close()
  }
})

function basePath(route: string): string {
  return '/dsh-px-workspace/' + route
}
