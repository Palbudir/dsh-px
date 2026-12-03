import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  analyzeFileMetrics,
  analyzeRepository,
  evaluateCodeHealth,
  stripCommentsAndStrings
} from '../../scripts/check-code-health.mjs'

function writeRepoFile(root: string, relPath: string, content: string): void {
  const full = join(root, relPath)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

test('stripCommentsAndStrings masks comments and string literals but keeps template expressions', () => {
  const source = [
    '// const ignored: any = 1',
    '/* const blockIgnored = x as any */',
    'const text = "value: any and x as any"',
    "const single = 'also: any'",
    'const tmpl = `prefix: any ${(value as any).id} suffix: any`',
    'const real: any = 42'
  ].join('\n')

  const stripped = stripCommentsAndStrings(source)
  assert.equal(stripped.split('\n').length, source.split('\n').length)
  assert.equal(analyzeFileMetrics(source).anyCount, 2)
})

test('code health ratchet enforces cross-package edges, shared ownership, size, and any limits', () => {
  const root = mkdtempSync(join(tmpdir(), 'dshpx-code-health-'))
  try {
    writeRepoFile(root, 'packages/shared/common.ts', 'export const ok = 1\n')
    writeRepoFile(
      root,
      'packages/pkg-a/src/index.ts',
      "import { ok } from '../../shared/common'\nexport const a = ok\n"
    )
    writeRepoFile(
      root,
      'packages/pkg-b/src/index.ts',
      "import { ok } from '../../shared/common'\nexport const b = ok\n"
    )
    writeRepoFile(root, 'src/main/entry.ts', 'export const main = true\n')

    const baseline = analyzeRepository(root)
    assert.deepEqual(evaluateCodeHealth(baseline, baseline), [])
    assert.equal(baseline.summary.singleConsumerSharedCount, 0)
    assert.equal(baseline.summary.crossEdgeCount, 0)

    // 1. Adding an unauthorized cross-package import fails
    writeRepoFile(
      root,
      'packages/pkg-a/src/leak.ts',
      "import { b } from '../../pkg-b/src/index'\nimport { main } from '../../../src/main/entry'\nexport const leak = [b, main]\n"
    )
    let violations = evaluateCodeHealth(analyzeRepository(root), baseline)
    assert.ok(violations.some((v) => v.includes('pkg-a -> pkg-b')))
    assert.ok(violations.some((v) => v.includes('pkg-a -> src/')))
    rmSync(join(root, 'packages/pkg-a/src/leak.ts'))

    // 2. Adding a single-consumer module in packages/shared/ fails
    writeRepoFile(root, 'packages/shared/only-a.ts', 'export const onlyA = 1\n')
    writeRepoFile(
      root,
      'packages/pkg-a/src/use-only-a.ts',
      "import { onlyA } from '../../shared/only-a'\nexport const v = onlyA\n"
    )
    violations = evaluateCodeHealth(analyzeRepository(root), baseline)
    assert.ok(violations.some((v) => v.includes('only-a')))
    rmSync(join(root, 'packages/shared/only-a.ts'))
    rmSync(join(root, 'packages/pkg-a/src/use-only-a.ts'))

    // 3. Oversized new file (> 450 lines) fails
    writeRepoFile(root, 'packages/pkg-a/src/huge.ts', 'export const x = 1\n'.repeat(455))
    violations = evaluateCodeHealth(analyzeRepository(root), baseline)
    assert.ok(violations.some((v) => v.includes('packages/pkg-a/src/huge.ts') && v.includes('lines')))
    rmSync(join(root, 'packages/pkg-a/src/huge.ts'))

    // 4. New any usage fails
    writeRepoFile(root, 'packages/pkg-a/src/escape.ts', 'export const x: any = 1\n')
    violations = evaluateCodeHealth(analyzeRepository(root), baseline)
    assert.ok(violations.some((v) => v.includes('packages/pkg-a/src/escape.ts') && v.includes('any')))
    rmSync(join(root, 'packages/pkg-a/src/escape.ts'))

    // 5. Improvements below baseline pass cleanly
    const stricterBaseline = {
      ...baseline,
      anyByFile: { 'packages/pkg-a/src/index.ts': 3 },
      oversizedFiles: { 'packages/pkg-a/src/index.ts': 600 }
    }
    assert.deepEqual(evaluateCodeHealth(analyzeRepository(root), stricterBaseline), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
