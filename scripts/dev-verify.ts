import { resolve } from 'node:path'
import { ALL_HARNESS_SUITES, type HarnessSuiteName } from '../dev-harness/types'
import { runDevHarness } from '../dev-harness/index'

function parseArg(prefix: string): string | undefined {
  const arg = process.argv.slice(2).find((item) => item.startsWith(prefix))
  return arg ? arg.slice(prefix.length) : undefined
}

async function main(): Promise<void> {
  const suiteArg = parseArg('--suite=')
  let suites: HarnessSuiteName[] | undefined
  const validSuites: readonly HarnessSuiteName[] = [...ALL_HARNESS_SUITES, 'live-eval']
  if (suiteArg) {
    const requested = suiteArg
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const item of requested) {
      if (!validSuites.includes(item as HarnessSuiteName)) {
        throw new Error(`Unknown suite "${item}". Valid suites: ${validSuites.join(', ')}`)
      }
    }
    suites = requested as HarnessSuiteName[]
  }

  const sessionsArg = parseArg('--sessions=')
  const sessions = sessionsArg ? Number(sessionsArg) : undefined
  if (sessions !== undefined && (!Number.isInteger(sessions) || sessions < 1 || sessions > 5000)) {
    throw new Error('--sessions must be an integer between 1 and 5000')
  }

  const outArg = parseArg('--out=')
  const jsonOutput = process.argv.slice(2).includes('--json')
  const live = process.argv.slice(2).includes('--live')
  const report = await runDevHarness({
    suites,
    sessions,
    outDir: outArg ? resolve(outArg) : undefined,
    quiet: jsonOutput,
    live
  })
  if (jsonOutput) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  }
  process.exitCode = report.passed ? 0 : 1
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
