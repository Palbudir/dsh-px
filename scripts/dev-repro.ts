import { join, resolve } from 'node:path'
import { repoRoot } from './paths'
import { extractSessionRepro } from '../dev-harness/repro-extractor'

function parseArg(prefix: string): string | undefined {
  const arg = process.argv.slice(2).find((item) => item.startsWith(prefix))
  return arg ? arg.slice(prefix.length) : undefined
}

async function main(): Promise<void> {
  const dshHome = parseArg('--dsh-home=') ?? process.env.DSH_HOME
  if (!dshHome) {
    process.stderr.write(
      'Usage: npm run dev:repro -- --dsh-home=<path> [--session=<sessionId>] [--out=<dir>]\n'
    )
    process.exitCode = 2
    return
  }
  const sessionId = parseArg('--session=')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const outArg = parseArg('--out=')
  const outDir = outArg ? resolve(outArg) : join(repoRoot(), 'build-test', 'dev-harness', `repro-${stamp}`)
  const result = await extractSessionRepro({
    dshHome: resolve(dshHome),
    sessionId,
    outDir
  })
  process.stdout.write(`Sanitized repro bundle generated (read-only source inspection):\n`)
  process.stdout.write(`  - ${result.reportPath}\n`)
  process.stdout.write(`  - ${result.bundlePath}\n`)
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
