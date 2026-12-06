import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runDevHarness } from '../../dev-harness/index'

const ROOT = resolve(process.cwd())

test('dev-harness runs all 4 verification engines cleanly in isolated build-test output', async () => {
  const outDir = join(ROOT, 'build-test', 'dev-harness', `integration-${randomUUID()}`)
  try {
    const report = await runDevHarness({
      sessions: 20,
      outDir,
      quiet: true
    })
    assert.equal(report.passed, true, JSON.stringify(report.engines, null, 2))
    assert.equal(report.engines.length, 4)
    assert.equal(report.summary.failedChecks, 0)
    assert.ok(existsSync(join(outDir, 'report.json')))
    assert.ok(existsSync(join(outDir, 'report.md')))
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})
