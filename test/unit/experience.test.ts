import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { MemoryStore, isExperienceSession } from '../../packages/dsh-px-memory/src/role/store'
import { randomUUID } from 'node:crypto'
import { ExperienceBank, type ExperienceCaller } from '../../packages/dsh-px-memory/src/skills/experience'
import { RoleSkillFiles, roleSkillDirectory } from '../../packages/dsh-px-memory/src/skills/role-skills'

function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'px-experience-')),
    project = join(root, 'project'),
    otherProject = join(root, 'other')
  for (const path of [project, otherProject]) mkdirSync(join(path, '.git'), { recursive: true })
  const store = new MemoryStore(join(root, 'identity.json'))
  store.bind('a')
  store.action(store.read().revision, { type: 'create', name: '另一角色' }, 'b', project)
  const bank = new ExperienceBank(join(root, 'experience'), join(root, 'home'), store, join(root, 'agents'))
  t.after(async () => {
    await bank.dispose()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    rmSync(root, { recursive: true, force: true })
  })
  const a: ExperienceCaller = { sessionId: 'a', project, actor: 'model' },
    b: ExperienceCaller = { sessionId: 'b', project, actor: 'model' }
  return { root, project, otherProject, bank: bank as any, store, a, b }
}
const skill = (body: string) =>
  `---\nname: checked-procedure\ndescription: A tested procedure\n---\n\n${body}\n`
async function draft(
  bank: any,
  caller: ExperienceCaller,
  content = skill('Inspect evidence before reporting success.')
): Promise<any> {
  const before = await bank.read(caller, 'overview')
  return bank.write(
    caller,
    'draft-record',
    { skillName: 'checked-procedure', content, notes: 'Test candidate', targetRoot: 'project-dsh' },
    before.revision
  )
}

test('native Skill candidates are role/project private; explicit human adoption alone writes a shared Skill', async (t) => {
  const { bank, a, b, project, otherProject } = fixture(t)
  const created = await draft(bank, a),
    id = created.value.id
  assert.equal((await bank.read(a, 'drafts')).value.length, 1)
  assert.equal((await bank.read(b, 'drafts')).value.length, 0)
  assert.equal((await bank.read({ ...a, project: otherProject }, 'drafts')).value.length, 0)
  const target = join(project, '.dsh/skills/checked-procedure/SKILL.md')
  assert.equal(existsSync(target), false)
  const current = await bank.read(a, 'overview')
  await assert.rejects(bank.adopt(a, id, current.revision, 'project'), /明确选择共享/)
  await bank.adopt({ ...a, actor: 'human' }, id, current.revision, 'project')
  assert.match(readFileSync(target, 'utf8'), /Inspect evidence/)
  assert.equal((await bank.read(b, 'drafts')).value.length, 0)
  assert.ok((await bank.read(b, 'catalog')).value.skills.some((row: any) => row.name === 'checked-procedure'))
})

test('concurrent candidate edits keep original revision; a task cannot save after its source role changes', async (t) => {
  const { bank, a, store, project } = fixture(t)
  const created = await draft(bank, a),
    id = created.value.id,
    before = await bank.read(a, 'overview')
  const results = await Promise.allSettled(
    ['first', 'second'].map((body) =>
      bank.write(a, 'draft-update', { id, content: skill(body) }, before.revision)
    )
  )
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1)
  const expectedRole = bank.identity(a).roleId
  store.action(store.read().revision, { type: 'create', name: '已切换角色' }, a.sessionId, project)
  await assert.rejects(bank.read({ ...a, roleId: expectedRole }, 'overview'), /来源角色已变化/)
})

test('native adoption rejects an existing Skill changed after drafting and keeps the new file intact', async (t) => {
  const { bank, a, project } = fixture(t)
  const path = join(project, '.dsh/skills/checked-procedure/SKILL.md')
  mkdirSync(join(project, '.dsh/skills/checked-procedure'), { recursive: true })
  writeFileSync(path, skill('original'))
  const candidate = await draft(bank, a, skill('candidate'))
  writeFileSync(path, skill('external correction'))
  const current = await bank.read(a, 'overview')
  await assert.rejects(
    bank.adopt({ ...a, actor: 'human' }, candidate.value.id, current.revision, 'project'),
    /changed|modified|hash|invalid/i
  )
  assert.match(readFileSync(path, 'utf8'), /external correction/)
})

test('adopting an update cannot silently turn project-only consent into a global write', async (t) => {
  const { bank, a, root } = fixture(t)
  const path = join(root, 'home/skills/checked-procedure/SKILL.md')
  mkdirSync(join(root, 'home/skills/checked-procedure'), { recursive: true })
  writeFileSync(path, skill('original global'))
  const candidate = await draft(bank, a, skill('reviewed global update'))
  assert.equal(candidate.value.action, 'update')
  const current = await bank.read(a, 'overview')
  await assert.rejects(
    bank.adopt({ ...a, actor: 'human' }, candidate.value.id, current.revision, 'project'),
    /范围必须/
  )
  assert.match(readFileSync(path, 'utf8'), /original global/)
  await bank.adopt({ ...a, actor: 'human' }, candidate.value.id, current.revision, 'global')
  assert.match(readFileSync(path, 'utf8'), /reviewed global update/)
})

test('cancelling a queued analysis write prevents its candidate from being committed', async (t) => {
  const { bank, a } = fixture(t)
  const before = await bank.read(a, 'overview')
  const controller = new AbortController()
  const caller = { ...a, signal: controller.signal }
  const pending = bank.write(
    caller,
    'draft-record',
    { skillName: 'checked-procedure', content: skill('must not save'), notes: 'cancelled' },
    before.revision
  )
  controller.abort(new Error('analysis cancelled'))
  await assert.rejects(pending, /analysis cancelled/)
  assert.equal((await bank.read(a, 'drafts')).value.length, 0)
})

test('completed reviews append atomically despite concurrent reviews and unrelated draft revisions', async (t) => {
  const { bank, a } = fixture(t)
  const input = (summary: string) => ({
    review: { at: new Date().toISOString(), sessionId: 'a', trigger: 'manual', outcome: 'nothing', summary },
    trajectory: {
      sessionId: 'a',
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      steps: [{ index: 1, turn: 1, kind: 'user', text: 'Verify evidence', at: new Date().toISOString() }],
      stats: { turns: 1, skills: [] }
    },
    suggestions: [],
    cases: []
  })
  await draft(bank, a)
  await Promise.all([
    bank.appendReview(a, input('first completed')),
    bank.appendReview(a, input('second completed'))
  ])
  const overview = (await bank.read(a, 'overview')).value
  assert.equal(overview.reviews.length, 2)
  assert.deepEqual(
    new Set(overview.reviews.map((r: any) => r.summary)),
    new Set(['first completed', 'second completed'])
  )
  assert.equal((await bank.read(a, 'drafts')).value.length, 1)
})

test('temporary experience identities are reclaimable without touching human bindings or cold-log classification', (t) => {
  const { store } = fixture(t),
    root = 'px-experience-root-' + randomUUID(),
    child = 'px-experience-' + randomUUID()
  store.bind(root, { parent: 'a', purpose: 'experience', locked: true })
  store.bind(child, { parent: root, locked: true })
  const ordinary = store.read().bindings.a
  store.releaseExperienceBindings(['a', root, child])
  assert.equal(store.read().bindings[root], undefined)
  assert.equal(store.read().bindings[child], undefined)
  assert.deepEqual(store.read().bindings.a, ordinary)
  assert.equal(isExperienceSession(root), true)
  assert.equal(isExperienceSession(child), true)
  assert.equal(isExperienceSession('ordinary-human-session'), false)
  store.bind(child, { locked: true })
  assert.equal(
    store.read().bindings[child].purpose,
    'experience',
    'cold internal ids cannot become ordinary recall sources'
  )
})

test('native Skills source marks expired persisted runs interrupted across run, list and linked draft views', async (t) => {
  const { bank, a, root } = fixture(t),
    candidate = await draft(bank, a)
  const write = async (operation: string, input: any) =>
    bank.write(a, operation, input, (await bank.read(a, 'overview')).revision)
  const entry = await write('case-save', {
    skillName: 'checked-procedure',
    title: 'Recovery case',
    prompt: 'Inspect the result',
    checks: [{ text: 'Checks result', must: true }]
  })
  const run = await write('run-start', {
    skillName: 'checked-procedure',
    target: { kind: 'none' },
    caseIds: [entry.value.id]
  })
  await write('run-link', { draftId: candidate.value.id, runId: run.value.id })
  const beforeProgress = await bank.read(a, 'draft', { id: candidate.value.id })
  await write('run-progress', {
    id: run.value.id,
    result: {
      caseId: entry.value.id,
      title: entry.value.title,
      verdict: 'pass',
      score: 1,
      steps: ['Inspect actual evidence'],
      answer: 'Verified',
      checks: [{ checkId: entry.value.checks[0].id, pass: true, note: 'Checked' }]
    }
  })
  const afterProgress = await bank.read(a, 'draft', { id: candidate.value.id })
  assert.notEqual(
    afterProgress.revision,
    beforeProgress.revision,
    'native progress invalidates the clean-detail revision'
  )
  assert.equal(afterProgress.value.runs[0].status, 'running')
  assert.equal(afterProgress.value.runs[0].progress.done, 1)
  assert.equal((await bank.read(a, 'runs')).revision, afterProgress.revision)
  const files = readdirSync(join(root, 'experience'), { recursive: true }).filter((name) =>
    String(name).endsWith('evals.json')
  )
  assert.equal(files.length, 1)
  const file = join(root, 'experience', String(files[0])),
    saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.runs.find((r: any) => r.id === run.value.id).startedAt = new Date(
    Date.now() - 46 * 60_000
  ).toISOString()
  writeFileSync(file, JSON.stringify(saved))
  assert.equal((await bank.read(a, 'run', { id: run.value.id })).value.status, 'interrupted')
  assert.equal((await bank.read(a, 'runs')).value[0].status, 'interrupted')
  assert.equal((await bank.read(a, 'draft', { id: candidate.value.id })).value.runs[0].status, 'interrupted')
})

test('human adoption to share=role writes Role-private SKILL.md with ownership frontmatter, isolated per Role, and blocks public sessions', async (t) => {
  const { bank, a, b, root, store, project } = fixture(t)
  const home = join(root, 'home')
  const created = await draft(bank, a, skill('Role private checklist step.'))
  const overview = await bank.read(a, 'overview')

  // Public channel session bound to Role A cannot adopt a Role-private skill
  store.bind('pub-a', {
    roleId: 'default',
    locked: true,
    channel: {
      provider: 'feishu',
      access: 'public',
      accountId: 'acc-1',
      conversationId: 'chat-pub',
      workspace: project,
      publicInstructions: 'public'
    }
  })
  await assert.rejects(
    bank.adopt({ sessionId: 'pub-a', project, actor: 'human' }, created.value.id, overview.revision, 'role'),
    /不能写入角色私有技能/
  )

  // Human private session adopts into Role A private skill directory
  await bank.adopt({ ...a, actor: 'human' }, created.value.id, overview.revision, 'role')
  const roleAId = bank.identity(a).roleId
  const roleBId = bank.identity(b).roleId
  const roleSkillPath = join(roleSkillDirectory(home, roleAId), 'checked-procedure', 'SKILL.md')
  assert.equal(existsSync(roleSkillPath), true)
  const raw = readFileSync(roleSkillPath, 'utf8')
  assert.match(raw, /dsh-px-managed:\s*true/)
  assert.match(raw, new RegExp(`dsh-px-role:\\s*${roleAId}`))

  // Readable by RoleSkillFiles for Role A, absent for Role B
  const files = new RoleSkillFiles(home)
  const loadedA = await files.read(roleAId, 'checked-procedure')
  assert.ok(loadedA && loadedA.content.includes('Role private checklist step.'))
  const loadedB = await files.read(roleBId, 'checked-procedure')
  assert.equal(loadedB, undefined)

  // Subsequent draft for Role A detects existing custom: role-private skill as an update and enforces scope match
  const updateDraft = await draft(bank, a, skill('Updated role private checklist step.'))
  assert.equal(updateDraft.value.action, 'update')
  assert.equal(updateDraft.value.baseKey, 'custom:checked-procedure')
  const rev2 = (await bank.read(a, 'overview')).revision
  await assert.rejects(
    bank.adopt({ ...a, actor: 'human' }, updateDraft.value.id, rev2, 'project'),
    /范围必须/
  )
  await bank.adopt({ ...a, actor: 'human' }, updateDraft.value.id, rev2, 'role')
  const reloadedA = await files.read(roleAId, 'checked-procedure')
  assert.ok(reloadedA && reloadedA.content.includes('Updated role private checklist step.'))
})
