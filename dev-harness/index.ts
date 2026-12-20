import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_HARNESS_SUITES,
  findRepoRoot,
  type EngineReport,
  type HarnessReport,
  type HarnessRunOptions,
  type HarnessSuiteName
} from './types'
import { runSoakEngine } from './soak-engine'
import { runCapabilityEngine } from './capability-engine'
import { runRoleLifecycleEngine } from './role-lifecycle-engine'
import { runEvalBenchmarkEngine } from './eval-benchmark-engine'
import { runReproExtractorEngine } from './repro-extractor'
import { runLiveEvalEngine } from './live-eval-engine'
import { printHarnessSummary, writeHarnessReport } from './report'

function defaultRepoRoot(): string {
  return findRepoRoot(dirname(fileURLToPath(import.meta.url)))
}

export async function runDevHarness(options: HarnessRunOptions = {}): Promise<HarnessReport> {
  const startedIso = new Date().toISOString()
  const startedMs = performance.now()
  const suites: HarnessSuiteName[] =
    options.suites && options.suites.length > 0
      ? [...options.suites]
      : [...ALL_HARNESS_SUITES, ...(options.live ? (['live-eval'] as const) : [])]
  if (options.live && !suites.includes('live-eval')) {
    suites.push('live-eval')
  }
  const stamp = startedIso.replace(/[:.]/g, '-')
  const shortId = randomUUID().slice(0, 8)
  const outputDir =
    options.outDir ?? join(defaultRepoRoot(), 'build-test', 'dev-harness', `run-${stamp}-${shortId}`)
  const workRoot = join(outputDir, '_work')
  mkdirSync(workRoot, { recursive: true })

  const engines: EngineReport[] = []
  try {
    for (const suite of suites) {
      const suiteDir = join(workRoot, suite)
      mkdirSync(suiteDir, { recursive: true })
      if (suite === 'soak') {
        engines.push(await runSoakEngine(suiteDir, options.sessions ?? 60))
      } else if (suite === 'capabilities') {
        engines.push(await runCapabilityEngine(suiteDir))
      } else if (suite === 'role-lifecycle') {
        engines.push(await runRoleLifecycleEngine(suiteDir))
      } else if (suite === 'role-eval') {
        engines.push(await runEvalBenchmarkEngine(suiteDir))
      } else if (suite === 'repro-extractor') {
        engines.push(await runReproExtractorEngine(suiteDir))
      } else if (suite === 'live-eval') {
        engines.push(await runLiveEvalEngine(suiteDir))
      }
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }

  const allChecks = engines.flatMap((e) => e.checks)
  const passedChecks = allChecks.filter((c) => c.passed).length
  const failedChecks = allChecks.length - passedChecks
  const report: HarnessReport = {
    schemaVersion: 1,
    startedAt: startedIso,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - startedMs),
    platform: process.platform,
    nodeVersion: process.version,
    gcExposed: typeof (globalThis as { gc?: unknown }).gc === 'function',
    passed: failedChecks === 0,
    outputDir,
    summary: {
      totalChecks: allChecks.length,
      passedChecks,
      failedChecks
    },
    engines
  }

  const paths = writeHarnessReport(report)
  if (!options.quiet) {
    printHarnessSummary(report, paths)
  }
  return report
}
