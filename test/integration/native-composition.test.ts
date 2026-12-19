import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { provisionNativeComposition } from '../../src/main/native-composition'
import { FEATURE_BUNDLES } from '../../src/shared/distribution'
import { projectKnowledgeDefaults, scopedKnowledgeDefaults } from '../../src/main/community-defaults'

function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'px-composition-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile'),
    directory = join(root, 'payload')
  mkdirSync(profile)
  mkdirSync(join(directory, 'distribution'), { recursive: true })
  const version = '0.3.0-alpha.1'
  const features = FEATURE_BUNDLES.map((name) => {
    const file = `distribution/${name}-${version}.tgz`,
      bytes = Buffer.from(name)
    writeFileSync(join(directory, file), bytes)
    return { name, version, file, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
  writeFileSync(
    join(directory, 'distribution.json'),
    JSON.stringify({ schemaVersion: 1, version, foundation: { name: 'dsh-px-core' }, features })
  )
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'profile',
      dependencies: { custom: '1.0.0' },
      dsh: { profile: { bundles: ['base', 'custom'] } }
    })
  )
  writeFileSync(
    join(profile, 'cordis.patch.yml'),
    '# user choices\n- id: dsh-px-annotations\n  disabled: true\n'
  )
  const manifest = () => JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
  const save = (value: any) => writeFileSync(join(profile, 'package.json'), JSON.stringify(value))
  let calls = 0
  const install = async () => {
    calls++
    for (const name of FEATURE_BUNDLES)
      if (manifest().dependencies[name]) {
        mkdirSync(join(profile, 'node_modules', name), { recursive: true })
        writeFileSync(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
      }
  }
  return { profile, directory, version, install, manifest, save, calls: () => calls, log: () => {} }
}

function withCommunity(f: ReturnType<typeof fixture>, version = '0.5.29') {
  const file = `distribution/dsh-mnemon-${version}.tgz`,
    bytes = Buffer.from('original-community-' + version)
  writeFileSync(join(f.directory, file), bytes)
  const distribution = JSON.parse(readFileSync(join(f.directory, 'distribution.json'), 'utf8'))
  distribution.schemaVersion = 2
  distribution.community = [
    {
      name: 'dsh-mnemon',
      version,
      file,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      defaults: 'project-documents-v1'
    }
  ]
  writeFileSync(join(f.directory, 'distribution.json'), JSON.stringify(distribution))
  return {
    ...f,
    knowledgeDirectory: join(f.profile, 'knowledge'),
    install: async (args: string[]) => {
      await f.install()
      if (f.manifest().dependencies['dsh-mnemon']?.startsWith('file:')) {
        mkdirSync(join(f.profile, 'node_modules/dsh-mnemon'), { recursive: true })
        writeFileSync(
          join(f.profile, 'node_modules/dsh-mnemon/package.json'),
          JSON.stringify({ name: 'dsh-mnemon', version })
        )
      }
    }
  }
}

test('community members keep original versions and get project defaults once; user changes survive upgrade and removal', async (t) => {
  const f = fixture(t),
    first = withCommunity(f)
  assert.equal(await provisionNativeComposition(first), 'installed')
  assert.ok(f.manifest().dsh.profile.bundles.includes('dsh-mnemon'))
  const patch = join(f.profile, 'cordis.patch.yml')
  assert.match(readFileSync(patch, 'utf8'), /storageScope: workspaces/)
  const custom = readFileSync(patch, 'utf8').replace('lifecycleEnabled: false', 'lifecycleEnabled: true')
  writeFileSync(patch, custom)
  assert.equal(await provisionNativeComposition(withCommunity(f, '0.5.30')), 'installed')
  assert.equal(readFileSync(patch, 'utf8'), custom)
  const manifest = f.manifest()
  delete manifest.dependencies['dsh-mnemon']
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((n: string) => n !== 'dsh-mnemon')
  f.save(manifest)
  await provisionNativeComposition(withCommunity(f, '0.5.31'))
  assert.equal(f.manifest().dependencies['dsh-mnemon'], undefined)
})

test('user-installed community version, disabled selection and configuration are never taken over', async (t) => {
  const f = fixture(t),
    options = withCommunity(f),
    manifest = f.manifest()
  manifest.dependencies['dsh-mnemon'] = '0.5.20'
  f.save(manifest)
  const patch = join(f.profile, 'cordis.patch.yml'),
    original = readFileSync(patch, 'utf8')
  assert.equal(await provisionNativeComposition(options), 'installed')
  assert.equal(f.manifest().dependencies['dsh-mnemon'], '0.5.20')
  assert.ok(!f.manifest().dsh.profile.bundles.includes('dsh-mnemon'))
  assert.equal(readFileSync(patch, 'utf8'), original)
})

test('a failed native community installation restores both manifest and default configuration', async (t) => {
  const f = fixture(t),
    options = withCommunity(f),
    original = f.manifest()
  const patch = join(f.profile, 'cordis.patch.yml'),
    text = readFileSync(patch, 'utf8')
  let first = true
  const install = async (args: string[]) => {
    if (first) {
      first = false
      throw Error('dependency install failed')
    }
    await options.install(args)
  }
  assert.equal(await provisionNativeComposition({ ...options, install }), 'failed')
  assert.deepEqual(f.manifest(), original)
  assert.equal(readFileSync(patch, 'utf8'), text)
})

test('community defaults reject malformed patches and respect any existing Mnemon configuration', () => {
  const directory = join(tmpdir(), 'px-knowledge-test')
  const explicit = '# user scope\n- id: mnemon\n  config:\n    storageScope: global\n'
  assert.equal(projectKnowledgeDefaults(explicit, directory), explicit)
  const disabled = '- id: mnemon-source-runtime\n  disabled: false\n'
  assert.equal(projectKnowledgeDefaults(disabled, directory), disabled)
  assert.throws(() => projectKnowledgeDefaults('not: a sequence', directory), /Invalid profile/)
  assert.throws(() => projectKnowledgeDefaults('', 'relative'), /absolute/)
})
test('0.6 switches managed knowledge participation once without overwriting later operator choices', async (t) => {
  const f = fixture(t),
    old = withCommunity(f)
  await provisionNativeComposition(old)
  const distributionPath = join(f.directory, 'distribution.json'),
    distribution = JSON.parse(readFileSync(distributionPath, 'utf8'))
  distribution.community[0].defaults = 'px-knowledge-v2'
  writeFileSync(distributionPath, JSON.stringify(distribution))
  assert.equal(await provisionNativeComposition(old), 'installed')
  const patch = join(f.profile, 'cordis.patch.yml'),
    text = readFileSync(patch, 'utf8')
  assert.match(text, /px-knowledge:/)
  assert.match(text, /recall: manual/)
  assert.match(text, /lifecycleEnabled: true/)
  const user = text.replace('lifecycleEnabled: true', 'lifecycleEnabled: false')
  writeFileSync(patch, user)
  assert.equal(await provisionNativeComposition(old), 'unchanged')
  assert.equal(readFileSync(patch, 'utf8'), user)
  const parsed = scopedKnowledgeDefaults(
    '- id: mnemon\n  config:\n    timeoutMs: 1234\n',
    join(tmpdir(), 'px-knowledge')
  )
  assert.match(parsed, /timeoutMs: 1234/)
  assert.match(parsed, /strategyId: general/)
})
test('composition installs once, preserves disabled features and never restores user removals', async (t) => {
  const f = fixture(t)
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.equal(f.calls(), 1)
  assert.ok(f.manifest().dsh.profile.bundles.includes('dsh-px-core'))
  assert.equal(f.manifest().dependencies.custom, '1.0.0')
  assert.match(readFileSync(join(f.profile, 'cordis.patch.yml'), 'utf8'), /disabled: true/)
  assert.equal(await provisionNativeComposition(f), 'unchanged')
  const m = f.manifest()
  delete m.dependencies['dsh-px-taskflow']
  m.dsh.profile.bundles = m.dsh.profile.bundles.filter((n: string) => n !== 'dsh-px-taskflow')
  f.save(m)
  await provisionNativeComposition(f)
  assert.equal(f.manifest().dependencies['dsh-px-taskflow'], undefined)
})

test('upgrade offers a new memory bundle once without restoring previously removed features', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const receipt = join(f.profile, '.dsh-px/composition-state.json')
  const state = JSON.parse(readFileSync(receipt, 'utf8'))
  delete state.seenFeatures
  delete state.specs['dsh-px-memory']
  state.version = '0.3.3-alpha.1'
  writeFileSync(receipt, JSON.stringify(state))
  const manifest = f.manifest()
  delete manifest.dependencies['dsh-px-memory']
  delete manifest.dependencies['dsh-px-annotations']
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(
    (n: string) => !['dsh-px-memory', 'dsh-px-annotations'].includes(n)
  )
  f.save(manifest)
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.ok(f.manifest().dependencies['dsh-px-memory'])
  assert.equal(f.manifest().dependencies['dsh-px-annotations'], undefined)
  const next = f.manifest()
  delete next.dependencies['dsh-px-memory']
  next.dsh.profile.bundles = next.dsh.profile.bundles.filter((n: string) => n !== 'dsh-px-memory')
  f.save(next)
  await provisionNativeComposition(f)
  await provisionNativeComposition(f)
  assert.equal(f.manifest().dependencies['dsh-px-memory'], undefined)
})
test('legacy managed bundle migrates without duplicate registration or dropping row overrides', async (t) => {
  const f = fixture(t),
    m = f.manifest()
  mkdirSync(join(f.profile, '.dsh-px'))
  m.dependencies['dsh-px-pack'] =
    'file:' + join(f.profile, '.dsh-px', 'pack-' + 'a'.repeat(64) + '.tgz').replaceAll('\\', '/')
  m.dsh.profile.bundles.push('dsh-px-pack')
  f.save(m)
  writeFileSync(
    join(f.profile, 'cordis.patch.yml'),
    '- id: dsh-px-annotations\n  name: file:///old/node_modules/dsh-px-annotations/lib/index.js\n  disabled: true\n'
  )
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.equal(f.manifest().dependencies['dsh-px-pack'], undefined)
  assert.ok(!f.manifest().dsh.profile.bundles.includes('dsh-px-pack'))
  assert.match(readFileSync(join(f.profile, 'cordis.patch.yml'), 'utf8'), /name: dsh-px-annotations/)
  assert.ok(!f.manifest().dsh.profile.bundles.includes('dsh-px-annotations'))
  assert.doesNotMatch(readFileSync(join(f.profile, 'cordis.patch.yml'), 'utf8'), /disabled: true/)
})
test('failed install restores the old profile, invokes native repair, then permits a clean retry', async (t) => {
  const f = fixture(t),
    before = readFileSync(join(f.profile, 'package.json'), 'utf8')
  let fail = true,
    repairs = 0
  const install = async (args: string[]) => {
    if (fail) {
      fail = false
      throw Error('failure injection')
    }
    repairs++
    await f.install()
  }
  let reported: unknown
  assert.equal(
    await provisionNativeComposition({
      ...f,
      install,
      onFailure: (error) => {
        reported = error
      }
    }),
    'failed'
  )
  assert.equal((reported as Error).message, 'failure injection')
  assert.equal(readFileSync(join(f.profile, 'package.json'), 'utf8'), before)
  assert.equal(repairs, 1)
  assert.ok(!existsSync(join(f.profile, '.dsh-px/composition-state.json')))
  assert.equal(await provisionNativeComposition({ ...f, install }), 'installed')
})
test('custom legacy Pack is not taken over', async (t) => {
  const f = fixture(t),
    m = f.manifest()
  m.dependencies['dsh-px-pack'] = 'file:./my-pack.tgz'
  f.save(m)
  assert.equal(await provisionNativeComposition(f), 'user-managed')
  assert.equal(f.calls(), 0)
})

test('damaged composition receipt is preserved and recovery does not reinstall a removed feature', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const m = f.manifest()
  delete m.dependencies['dsh-px-taskflow']
  m.dsh.profile.bundles = m.dsh.profile.bundles.filter((n: string) => n !== 'dsh-px-taskflow')
  f.save(m)
  writeFileSync(join(f.profile, '.dsh-px/composition-state.json'), 'broken receipt')
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.equal(f.manifest().dependencies['dsh-px-taskflow'], undefined)
  assert.equal(
    readdirSync(join(f.profile, '.dsh-px')).filter((n) => n.startsWith('composition-state.json.corrupt-'))
      .length,
    1
  )
})

test('interrupted composition restores its journal before retrying', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const before = readFileSync(join(f.profile, 'package.json'), 'utf8')
  const state = JSON.parse(readFileSync(join(f.profile, '.dsh-px/composition-state.json'), 'utf8'))
  const files = Object.fromEntries(
    ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'cordis.yml'].map((name) => [
      name,
      existsSync(join(f.profile, name)) ? readFileSync(join(f.profile, name)).toString('base64') : null
    ])
  )
  writeFileSync(
    join(f.profile, '.dsh-px/composition-rollback.json'),
    JSON.stringify({ files, previousState: state })
  )
  writeFileSync(
    join(f.profile, '.dsh-px/composition-state.json'),
    JSON.stringify({ ...state, phase: 'pending' })
  )
  writeFileSync(join(f.profile, 'package.json'), 'interrupted write')
  assert.equal(await provisionNativeComposition(f), 'unchanged')
  assert.equal(readFileSync(join(f.profile, 'package.json'), 'utf8'), before)
  assert.equal(f.calls(), 2)
})

test('missing composition receipt recovers managed declarations without reviving removed features', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const m = f.manifest()
  delete m.dependencies['dsh-px-taskflow']
  m.dsh.profile.bundles = m.dsh.profile.bundles.filter((n: string) => n !== 'dsh-px-taskflow')
  f.save(m)
  rmSync(join(f.profile, '.dsh-px/composition-state.json'))
  writeFileSync(join(f.profile, '.dsh-px/pack-state.json'), JSON.stringify({ phase: 'installed' }))
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.equal(f.manifest().dependencies['dsh-px-taskflow'], undefined)
  assert.ok(f.manifest().dependencies['dsh-px-annotations'])
})

test('upgrade from 0.9 retires PX-owned dsh-px-qq into dsh-px-channels while preserving cordis patch overrides', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const receiptPath = join(f.profile, '.dsh-px/composition-state.json')
  const state = JSON.parse(readFileSync(receiptPath, 'utf8'))
  const oldQqSpec =
    'file:' + join(f.profile, '.dsh-px', 'dsh-px-qq-' + 'b'.repeat(64) + '.tgz').replaceAll('\\', '/')
  state.version = '0.9.0-alpha.1'
  state.seenFeatures = state.seenFeatures.filter((n: string) => n !== 'dsh-px-channels').concat('dsh-px-qq')
  delete state.specs['dsh-px-channels']
  state.specs['dsh-px-qq'] = oldQqSpec
  writeFileSync(receiptPath, JSON.stringify(state))
  const m = f.manifest()
  delete m.dependencies['dsh-px-channels']
  m.dependencies['dsh-px-qq'] = oldQqSpec
  m.dsh.profile.bundles = m.dsh.profile.bundles
    .filter((n: string) => n !== 'dsh-px-channels')
    .concat('dsh-px-qq')
  f.save(m)
  const patchPath = join(f.profile, 'cordis.patch.yml')
  const patchWithQqDisabled = readFileSync(patchPath, 'utf8') + '- id: dsh-px-qq\n  disabled: true\n'
  writeFileSync(patchPath, patchWithQqDisabled)
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.equal(f.manifest().dependencies['dsh-px-qq'], undefined)
  assert.ok(!f.manifest().dsh.profile.bundles.includes('dsh-px-qq'))
  assert.ok(f.manifest().dependencies['dsh-px-channels'])
  assert.ok(f.manifest().dsh.profile.bundles.includes('dsh-px-channels'))
  assert.equal(readFileSync(patchPath, 'utf8'), patchWithQqDisabled)
})

test('upgrade preserves user-installed custom dsh-px-qq package untouched', async (t) => {
  const f = fixture(t)
  const m = f.manifest()
  m.dependencies['dsh-px-qq'] = 'file:./custom-qq.tgz'
  m.dsh.profile.bundles.push('dsh-px-qq')
  f.save(m)
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.equal(f.manifest().dependencies['dsh-px-qq'], 'file:./custom-qq.tgz')
  assert.ok(f.manifest().dsh.profile.bundles.includes('dsh-px-qq'))
  assert.ok(f.manifest().dependencies['dsh-px-channels'])
})

test('upgrade from 0.9 migrates saved dsh-px-channel-settings and named dsh-px-qq patches to dsh-px-channels', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const receiptPath = join(f.profile, '.dsh-px/composition-state.json')
  const state = JSON.parse(readFileSync(receiptPath, 'utf8'))
  const oldQqSpec =
    'file:' + join(f.profile, '.dsh-px', 'dsh-px-qq-' + 'c'.repeat(64) + '.tgz').replaceAll('\\', '/')
  state.version = '0.9.0-alpha.1'
  state.seenFeatures = state.seenFeatures.filter((n: string) => n !== 'dsh-px-channels').concat('dsh-px-qq')
  delete state.specs['dsh-px-channels']
  state.specs['dsh-px-qq'] = oldQqSpec
  writeFileSync(receiptPath, JSON.stringify(state))
  const m = f.manifest()
  delete m.dependencies['dsh-px-channels']
  m.dependencies['dsh-px-qq'] = oldQqSpec
  m.dsh.profile.bundles = m.dsh.profile.bundles
    .filter((n: string) => n !== 'dsh-px-channels')
    .concat('dsh-px-qq')
  f.save(m)
  const patchPath = join(f.profile, 'cordis.patch.yml')
  const legacyPatch = [
    '- id: dsh-px-channel-settings',
    '  name: dsh-px-workbench',
    '  config:',
    '    channelSettings: true',
    '    pxChannels:',
    '      accounts:',
    '        - id: feishu-1',
    '    pxRoleMail:',
    '      enabled: true',
    '- id: dsh-px-qq',
    '  name: dsh-px-qq',
    '  disabled: true',
    ''
  ].join('\n')
  writeFileSync(patchPath, legacyPatch)
  assert.equal(await provisionNativeComposition(f), 'installed')
  const migrated = readFileSync(patchPath, 'utf8')
  assert.match(migrated, /id: dsh-px-channel-settings[\s\S]*name: dsh-px-channels/)
  assert.match(migrated, /feishu-1/)
  assert.match(migrated, /pxRoleMail/)
  assert.match(migrated, /id: dsh-px-qq[\s\S]*name: dsh-px-channels[\s\S]*disabled: true/)
  assert.ok(!migrated.includes('name: dsh-px-workbench'))
  assert.ok(!migrated.includes('name: dsh-px-qq'))
  assert.equal(await provisionNativeComposition(f), 'unchanged')
})

test('upgrade from 0.9 preserves disabled dsh-px-qq bundle state as cordis patch override', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const receiptPath = join(f.profile, '.dsh-px/composition-state.json')
  const state = JSON.parse(readFileSync(receiptPath, 'utf8'))
  const oldQqSpec =
    'file:' + join(f.profile, '.dsh-px', 'dsh-px-qq-' + 'd'.repeat(64) + '.tgz').replaceAll('\\', '/')
  state.version = '0.9.0-alpha.1'
  state.seenFeatures = state.seenFeatures.filter((n: string) => n !== 'dsh-px-channels').concat('dsh-px-qq')
  delete state.specs['dsh-px-channels']
  state.specs['dsh-px-qq'] = oldQqSpec
  writeFileSync(receiptPath, JSON.stringify(state))
  const m = f.manifest()
  delete m.dependencies['dsh-px-channels']
  m.dependencies['dsh-px-qq'] = oldQqSpec
  // User disabled dsh-px-qq in 0.9 Plugin Manager (absent from bundles)
  m.dsh.profile.bundles = m.dsh.profile.bundles.filter(
    (n: string) => n !== 'dsh-px-channels' && n !== 'dsh-px-qq'
  )
  f.save(m)
  const patchPath = join(f.profile, 'cordis.patch.yml')
  writeFileSync(patchPath, '[]\n')
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.ok(f.manifest().dsh.profile.bundles.includes('dsh-px-channels'))
  assert.equal(f.manifest().dependencies['dsh-px-qq'], undefined)
  const migrated = readFileSync(patchPath, 'utf8')
  assert.match(migrated, /id: dsh-px-qq[\s\S]*disabled: true/)
  assert.equal(await provisionNativeComposition(f), 'unchanged')
})

test('upgrade from 0.9 preserves uninstalled dsh-px-qq choice as disabled qqHost when provisioning channels', async (t) => {
  const f = fixture(t)
  await provisionNativeComposition(f)
  const receiptPath = join(f.profile, '.dsh-px/composition-state.json')
  const state = JSON.parse(readFileSync(receiptPath, 'utf8'))
  state.version = '0.9.0-alpha.1'
  state.seenFeatures = state.seenFeatures.filter((n: string) => n !== 'dsh-px-channels').concat('dsh-px-qq')
  delete state.specs['dsh-px-channels']
  delete state.specs['dsh-px-qq']
  writeFileSync(receiptPath, JSON.stringify(state))
  const m = f.manifest()
  delete m.dependencies['dsh-px-channels']
  delete m.dependencies['dsh-px-qq']
  m.dsh.profile.bundles = m.dsh.profile.bundles.filter(
    (n: string) => n !== 'dsh-px-channels' && n !== 'dsh-px-qq'
  )
  f.save(m)
  const patchPath = join(f.profile, 'cordis.patch.yml')
  writeFileSync(patchPath, '')
  assert.equal(await provisionNativeComposition(f), 'installed')
  assert.ok(f.manifest().dsh.profile.bundles.includes('dsh-px-channels'))
  const migrated = readFileSync(patchPath, 'utf8')
  assert.match(migrated, /id: dsh-px-qq[\s\S]*disabled: true/)
  assert.equal(await provisionNativeComposition(f), 'unchanged')
})

test('upgrade to 0.14 retires PX-owned schedules, artifacts and @xmanrui/dsh-im while preserving user overrides', async (t) => {
  const base = fixture(t)
  const communityEntries = [
    { name: '@deepseek-ai/dsh-im-bundle', version: '0.3.0-rc.4' },
    { name: '@deepseek-ai/dsh-feishu', version: '0.3.0-rc.4' }
  ]
  const distribution = JSON.parse(readFileSync(join(base.directory, 'distribution.json'), 'utf8'))
  distribution.schemaVersion = 2
  distribution.community = communityEntries.map((item) => {
    const file = `distribution/${encodeURIComponent(item.name)}-${item.version}.tgz`
    const bytes = Buffer.from(`official-${item.name}-${item.version}`)
    writeFileSync(join(base.directory, file), bytes)
    return {
      name: item.name,
      version: item.version,
      file,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64')
    }
  })
  writeFileSync(join(base.directory, 'distribution.json'), JSON.stringify(distribution))
  const f = {
    ...base,
    install: async () => {
      await base.install()
      for (const item of communityEntries) {
        if (base.manifest().dependencies[item.name]?.startsWith('file:')) {
          mkdirSync(join(base.profile, 'node_modules', item.name), { recursive: true })
          writeFileSync(
            join(base.profile, 'node_modules', item.name, 'package.json'),
            JSON.stringify({ name: item.name, version: item.version })
          )
        }
      }
    }
  }
  await provisionNativeComposition(f)
  const receiptPath = join(f.profile, '.dsh-px/composition-state.json')
  const state = JSON.parse(readFileSync(receiptPath, 'utf8'))
  const oldSchedSpec =
    'file:' + join(f.profile, '.dsh-px', 'dsh-px-schedules-' + '1'.repeat(64) + '.tgz').replaceAll('\\', '/')
  const oldArtSpec =
    'file:' + join(f.profile, '.dsh-px', 'dsh-px-artifacts-' + '2'.repeat(64) + '.tgz').replaceAll('\\', '/')
  const oldImSpec =
    'file:' +
    join(f.profile, '.dsh-px', '%40xmanrui%2Fdsh-im-' + '3'.repeat(64) + '.tgz').replaceAll('\\', '/')
  state.version = '0.13.0-alpha.1'
  state.seenFeatures = state.seenFeatures
    .filter((n: string) => !['@deepseek-ai/dsh-im-bundle', '@deepseek-ai/dsh-feishu'].includes(n))
    .concat(['dsh-px-schedules', 'dsh-px-artifacts', '@xmanrui/dsh-im'])
  delete state.specs['@deepseek-ai/dsh-im-bundle']
  delete state.specs['@deepseek-ai/dsh-feishu']
  state.specs['dsh-px-schedules'] = oldSchedSpec
  state.specs['dsh-px-artifacts'] = oldArtSpec
  state.specs['@xmanrui/dsh-im'] = oldImSpec
  writeFileSync(receiptPath, JSON.stringify(state))
  const m = f.manifest()
  delete m.dependencies['@deepseek-ai/dsh-im-bundle']
  delete m.dependencies['@deepseek-ai/dsh-feishu']
  m.dependencies['dsh-px-schedules'] = oldSchedSpec
  m.dependencies['dsh-px-artifacts'] = oldArtSpec
  m.dependencies['@xmanrui/dsh-im'] = oldImSpec
  m.dsh.profile.bundles = m.dsh.profile.bundles
    .filter((n: string) => !['@deepseek-ai/dsh-im-bundle', '@deepseek-ai/dsh-feishu'].includes(n))
    .concat(['dsh-px-schedules', 'dsh-px-artifacts', '@xmanrui/dsh-im'])
  f.save(m)
  const patchPath = join(f.profile, 'cordis.patch.yml')
  writeFileSync(
    patchPath,
    '- id: dsh-px-schedules\n  disabled: true\n- id: dsh-px-artifacts\n  disabled: true\n- id: custom-row\n  disabled: true\n'
  )
  assert.equal(await provisionNativeComposition(f), 'installed')
  const updated = f.manifest()
  assert.equal(updated.dependencies['dsh-px-schedules'], undefined)
  assert.equal(updated.dependencies['dsh-px-artifacts'], undefined)
  assert.equal(updated.dependencies['@xmanrui/dsh-im'], undefined)
  assert.ok(!updated.dsh.profile.bundles.includes('dsh-px-schedules'))
  assert.ok(!updated.dsh.profile.bundles.includes('dsh-px-artifacts'))
  assert.ok(!updated.dsh.profile.bundles.includes('@xmanrui/dsh-im'))
  assert.ok(updated.dependencies['@deepseek-ai/dsh-im-bundle'])
  assert.ok(updated.dependencies['@deepseek-ai/dsh-feishu'])
  assert.ok(updated.dsh.profile.bundles.includes('@deepseek-ai/dsh-im-bundle'))
  assert.ok(updated.dsh.profile.bundles.includes('@deepseek-ai/dsh-feishu'))
  const nextPatch = readFileSync(patchPath, 'utf8')
  assert.ok(!nextPatch.includes('dsh-px-schedules'))
  assert.ok(!nextPatch.includes('dsh-px-artifacts'))
  assert.ok(nextPatch.includes('custom-row'))
  assert.equal(await provisionNativeComposition(f), 'unchanged')
})

test('provisionNativeComposition writes pnpm-workspace.yaml build policy, preserves user choice, and recovers legacy 4-key rollback', async (t) => {
  const f = fixture(t)
  assert.equal(await provisionNativeComposition(f), 'installed')
  const workspacePath = join(f.profile, 'pnpm-workspace.yaml')
  assert.ok(existsSync(workspacePath))
  const firstPolicy = readFileSync(workspacePath, 'utf8')
  assert.match(firstPolicy, /allowBuilds:/)
  assert.match(firstPolicy, /@larksuite\/cli['"]?:\s*false/)
  assert.equal(await provisionNativeComposition(f), 'unchanged')

  // User explicitly approves @larksuite/cli and adds another workspace key: provision preserves both.
  const customWorkspace = 'packages:\n  - .\nallowBuilds:\n  "@larksuite/cli": true\n  esbuild: true\n'
  writeFileSync(workspacePath, customWorkspace)
  assert.equal(await provisionNativeComposition(f), 'unchanged')
  assert.equal(readFileSync(workspacePath, 'utf8'), customWorkspace)

  // Simulate an interrupted legacy 0.12 rollback containing only the original 4 tracked files (no pnpm-workspace.yaml).
  const own = join(f.profile, '.dsh-px')
  const statePath = join(own, 'composition-state.json')
  const backupPath = join(own, 'composition-rollback.json')
  const priorState = JSON.parse(readFileSync(statePath, 'utf8'))
  writeFileSync(
    backupPath,
    JSON.stringify({
      previousState: priorState,
      files: {
        'package.json': readFileSync(join(f.profile, 'package.json')).toString('base64'),
        'pnpm-lock.yaml': null,
        'cordis.patch.yml': readFileSync(join(f.profile, 'cordis.patch.yml')).toString('base64'),
        'cordis.yml': null
      }
    })
  )
  writeFileSync(statePath, JSON.stringify({ ...priorState, phase: 'pending' }))
  assert.equal(await provisionNativeComposition(f), 'unchanged')
  assert.equal(readFileSync(workspacePath, 'utf8'), customWorkspace)
})
