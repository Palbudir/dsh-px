import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryStore } from '../../packages/dsh-px-memory/src/role/store'
import { findOverlappingMemories } from '../../packages/dsh-px-memory/src/memory/memory-conflict'

test('findOverlappingMemories detects topic-overlapping rules while isolating projects', () => {
  const existing = [
    {
      id: 'm1',
      text: '汇报结果时先给结论，再列出验证证据和文件路径',
      project: null,
      updatedAt: '2026-12-06T00:00:00.000Z',
      entryRevision: 1
    },
    {
      id: 'm2',
      text: '所有集成测试产物写入 build-test 隔离目录',
      project: 'c:/proj-a',
      updatedAt: '2026-12-06T00:00:00.000Z',
      entryRevision: 1
    }
  ]

  const hits = findOverlappingMemories(existing, '汇报结果时改用结构化表格呈现结论和验证证据', null)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].id, 'm1')
  assert.ok(hits[0].overlapScore >= 0.35)

  const unrelated = findOverlappingMemories(existing, '使用深色主题渲染右侧代码编辑器', null)
  assert.equal(unrelated.length, 0)

  const crossProject = findOverlappingMemories(existing, '集成测试产物写入 build-test 隔离目录', 'c:/proj-b')
  assert.equal(crossProject.length, 0)

  // Edge inputs must not throw or match falsely.
  assert.deepEqual(findOverlappingMemories(existing, '', null), [])
  assert.deepEqual(findOverlappingMemories(existing, '好', null), [])
  assert.equal(findOverlappingMemories(existing, 'build-test 隔离目录测试产物', 'c:/proj-a').length, 1)
})

test('MemoryStore save with replacesId atomically retires old entry and persists supersedes lineage', () => {
  const dir = join(tmpdir(), `dsh-px-mem-supersede-${randomUUID()}`)
  const file = join(dir, 'memory.json')
  try {
    const store = new MemoryStore(file)
    store.bind('sess-sup-1')
    const s1 = store.action(
      store.read().revision,
      { type: 'save', scope: 'role', text: '汇报风格：先给结论再列证据' },
      'sess-sup-1',
      null
    )
    const oldEntry = s1.roles[0].memories[0]
    assert.ok(oldEntry)

    // Combining id + replacesId must fail.
    assert.throws(
      () =>
        store.action(
          s1.revision,
          { type: 'save', scope: 'role', id: oldEntry.id, replacesId: oldEntry.id, text: '冲突参数' },
          'sess-sup-1',
          null
        ),
      /不能同时指定/
    )

    // Empty replacesId must fail validation instead of being silently ignored.
    assert.throws(
      () =>
        store.action(
          s1.revision,
          { type: 'save', scope: 'role', replacesId: '', text: '空替换标识' },
          'sess-sup-1',
          null
        ),
      /标识无效/
    )

    // Stale revision must fail with 409 without corrupting state.
    assert.throws(
      () =>
        store.action(
          s1.revision - 1,
          { type: 'save', scope: 'role', replacesId: oldEntry.id, text: '过期版本' },
          'sess-sup-1',
          null
        ),
      /变化|刷新/
    )

    // Project-scoped entry cannot be superseded from another project.
    const sProj = store.action(
      s1.revision,
      { type: 'save', scope: 'project', text: '仅项目 A 可见约定' },
      'sess-sup-1',
      'c:/proj-a'
    )
    const projEntry = sProj.roles[0].memories.find((m) => m.project === 'c:/proj-a')!
    assert.throws(
      () =>
        store.action(
          sProj.revision,
          { type: 'save', scope: 'role', replacesId: projEntry.id, text: '越界替换' },
          'sess-sup-1',
          'c:/proj-b'
        ),
      /不属于当前目录/
    )

    const s2 = store.action(
      sProj.revision,
      { type: 'save', scope: 'role', replacesId: oldEntry.id, text: '汇报风格：改用核对表加结论' },
      'sess-sup-1',
      null
    )
    assert.equal(s2.revision, sProj.revision + 1)
    const replacement = s2.roles[0].memories.find((m) => m.text === '汇报风格：改用核对表加结论')!
    assert.ok(replacement)
    assert.notEqual(replacement.id, oldEntry.id)
    assert.equal(replacement.supersedes?.id, oldEntry.id)
    assert.equal(replacement.supersedes?.entryRevision, oldEntry.entryRevision ?? 1)
    assert.equal(
      s2.roles[0].memories.some((m) => m.id === oldEntry.id),
      false
    )

    // Persisted supersedes lineage must survive fresh store reload & validation.
    const reloaded = new MemoryStore(file).read()
    const persisted = reloaded.roles[0].memories.find((m) => m.id === replacement.id)!
    assert.equal(persisted.supersedes?.id, oldEntry.id)
  } finally {
    rmSync(dir, { recursive: true, force: false })
  }
})
