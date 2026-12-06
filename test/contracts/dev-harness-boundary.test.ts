import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(process.cwd())

function walkTextFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'lib' || entry.name === 'node_modules') {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkTextFiles(full))
    } else if (/\.(?:ts|tsx|js|mjs|cjs|json)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

test('dev-harness is strictly repo-internal and never referenced by shipped config or runtime packages', () => {
  const buildScripts = readdirSync(join(ROOT, 'scripts'))
    .filter((name) => /^build-.*\.(?:ts|mjs|js)$/.test(name))
    .map((name) => join('scripts', name))
  assert.ok(buildScripts.length >= 2, 'Expected build scripts under scripts/')

  for (const rel of [
    'config/plugins.json',
    'config/products.json',
    'config/native-pack.json',
    'config/community-plugins.json',
    ...buildScripts
  ]) {
    const content = readFileSync(join(ROOT, rel), 'utf8')
    assert.ok(!content.includes('dev-harness'), `${rel} must not reference dev-harness`)
  }

  for (const dir of ['packages', 'src']) {
    for (const file of walkTextFiles(join(ROOT, dir))) {
      const content = readFileSync(file, 'utf8')
      assert.ok(
        !content.includes('dev-harness'),
        `Runtime source ${file} must not import or reference dev-harness`
      )
    }
  }
})
