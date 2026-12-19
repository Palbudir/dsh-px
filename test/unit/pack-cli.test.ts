import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'

const repoRoot = process.cwd()

test('runPackCli passes only supportDir (1-arg 0.3.0 runDesktopCli) and honors runtime.json pointer', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'px-pack-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const dshHome = join(root, 'dsh-home')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  const supportDir = join(root, 'resources', 'runtime')
  const cliLibDir = join(supportDir, 'cli', 'lib')
  const bundleOut = join(cliLibDir, 'px-cli.cjs')
  mkdirSync(cliLibDir, { recursive: true })

  const defaultRuntime = join(root, 'resources', 'app.asar', 'dsh')
  const managedRuntime = join(
    profileDir,
    '.dsh-px',
    'runtime-cache',
    'pack-0123456789ab-0123456789abcdef0123'
  )
  const recorded: Array<{ source: string; args: unknown[] }> = []
  ;(globalThis as Record<string, unknown>).__pxPackCliTestCalls = recorded
  t.after(() => {
    delete (globalThis as Record<string, unknown>).__pxPackCliTestCalls
  })

  for (const [label, runtimeDir] of [
    ['default', defaultRuntime],
    ['managed', managedRuntime]
  ] as const) {
    mkdirSync(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib'), {
      recursive: true
    })
    mkdirSync(join(runtimeDir, 'node_modules', 'koffi'), { recursive: true })
    writeFileSync(join(runtimeDir, 'package.json'), JSON.stringify({ name: 'test-runtime', private: true }))
    writeFileSync(
      join(runtimeDir, 'node_modules', 'koffi', 'package.json'),
      JSON.stringify({ name: 'koffi', main: 'index.cjs' })
    )
    writeFileSync(
      join(runtimeDir, 'node_modules', 'koffi', 'index.cjs'),
      'module.exports = { loaded: true }\n'
    )
    writeFileSync(
      join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
      `export async function runDesktopCli(...args) { globalThis.__pxPackCliTestCalls.push({ source: ${JSON.stringify(label)}, args }) }\n`
    )
  }

  await build({
    entryPoints: [join(repoRoot, 'src', 'main', 'pack-cli.ts')],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs'
  })

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  })

  const requireFromBundle = createRequire(bundleOut)
  const { runPackCli } = requireFromBundle(bundleOut) as {
    runPackCli: (
      installSignals: (loadKoffi: () => Promise<{ default: unknown }>) => Promise<void>
    ) => Promise<void>
  }

  let koffiLoaded = false
  await runPackCli(async (loadKoffi) => {
    const mod = await loadKoffi()
    koffiLoaded = Boolean((mod.default as { loaded?: boolean })?.loaded)
  })
  if (process.platform === 'win32') {
    assert.equal(koffiLoaded, true)
  }
  assert.deepEqual(recorded, [{ source: 'default', args: [supportDir] }])

  // Now verify runtime.json pointer routes to managedRuntime while still passing 1-arg supportDir.
  mkdirSync(join(profileDir, '.dsh-px'), { recursive: true })
  writeFileSync(
    join(profileDir, '.dsh-px', 'runtime.json'),
    JSON.stringify({ schemaVersion: 1, runtime: managedRuntime })
  )
  recorded.length = 0
  await runPackCli(async () => {})
  assert.deepEqual(recorded, [{ source: 'managed', args: [supportDir] }])
})
