import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export type HarnessSuiteName =
  'soak' | 'capabilities' | 'role-lifecycle' | 'role-eval' | 'repro-extractor' | 'live-eval'

export function findRepoRoot(startDir: string): string {
  const injected = (globalThis as { __DSH_REPO__?: string }).__DSH_REPO__
  if (injected) {
    return injected
  }
  for (const seed of [resolve(startDir), process.cwd()]) {
    let dir = seed
    for (let i = 0; i < 8; i++) {
      if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'config', 'plugins.json'))) {
        return dir
      }
      const parent = dirname(dir)
      if (parent === dir) {
        break
      }
      dir = parent
    }
  }
  return process.cwd()
}

export const ALL_HARNESS_SUITES: readonly HarnessSuiteName[] = [
  'soak',
  'capabilities',
  'role-lifecycle',
  'role-eval',
  'repro-extractor'
]

export interface CheckResult {
  id: string
  suite: HarnessSuiteName
  title: string
  passed: boolean
  durationMs: number
  metrics?: Record<string, number | string | boolean>
  details?: string
  error?: string
}

export interface EngineReport {
  suite: HarnessSuiteName
  passed: boolean
  durationMs: number
  checks: CheckResult[]
}

export interface HarnessReport {
  schemaVersion: 1
  startedAt: string
  finishedAt: string
  durationMs: number
  platform: string
  nodeVersion: string
  gcExposed: boolean
  passed: boolean
  outputDir: string
  summary: {
    totalChecks: number
    passedChecks: number
    failedChecks: number
  }
  engines: EngineReport[]
}

export interface HarnessRunOptions {
  suites?: HarnessSuiteName[]
  sessions?: number
  outDir?: string
  quiet?: boolean
  live?: boolean
}

export interface ReproExtractOptions {
  dshHome: string
  sessionId?: string
  outDir: string
}

export interface SqliteTableStat {
  table: string
  rows: number
}

export interface SqliteFileReport {
  relativePath: string
  bytes: number
  quickCheck: string
  tables: SqliteTableStat[]
  error?: string
}

export interface SkillFrontmatterDiagnostic {
  roleHash: string
  skillName: string
  valid: boolean
  error?: string
}

export interface ReproBundle {
  schemaVersion: 1
  extractedAt: string
  platform: string
  nodeVersion: string
  sessionId?: string
  memorySummary?: {
    revision: number
    roleCount: number
    bindingCount: number
    targetBinding?: {
      roleId: string
      roleRevision: number
      locked: boolean
      pending?: boolean
      purpose?: string
      hasHandoff: boolean
      handoffThroughSeq?: number
      channel?: {
        provider: string
        access: string
        accountId: string
        conversationId: string
        hasTask: boolean
      }
    }
    roles: Array<{
      id: string
      name: string
      revision: number
      memoryEnabled: boolean
      archived?: boolean
      memoryCount: number
      hasExpression: boolean
      hasResourcePolicy: boolean
    }>
  }
  workspaceSummary?: {
    annotationCount: number
    scheduleCount: number
    interruptedDispatches: number
    snapshotCount: number
  }
  leftoverTmpFiles: string[]
  sqliteReports: SqliteFileReport[]
  skillDiagnostics: SkillFrontmatterDiagnostic[]
  warnings: string[]
}

export async function runCheck(
  suite: HarnessSuiteName,
  id: string,
  title: string,
  fn: () => Promise<{ metrics?: Record<string, number | string | boolean>; details?: string }>
): Promise<CheckResult> {
  const started = performance.now()
  try {
    const outcome = await fn()
    return {
      id,
      suite,
      title,
      passed: true,
      durationMs: Math.round(performance.now() - started),
      metrics: outcome.metrics,
      details: outcome.details
    }
  } catch (error: unknown) {
    return {
      id,
      suite,
      title,
      passed: false,
      durationMs: Math.round(performance.now() - started),
      error: error instanceof Error ? `${error.message}` : String(error)
    }
  }
}
