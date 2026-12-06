import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HarnessReport } from './types'

export function renderHarnessMarkdown(report: HarnessReport): string {
  const lines: string[] = [
    '# DSH-PX Dev Verification & Soak Report',
    '',
    `- Status: **${report.passed ? 'PASS' : 'FAIL'}**`,
    `- Started: \`${report.startedAt}\` · Duration: \`${report.durationMs}ms\``,
    `- Platform: \`${report.platform}\` · Node: \`${report.nodeVersion}\` · GC Exposed: \`${report.gcExposed}\``,
    `- Checks: \`${report.summary.passedChecks}/${report.summary.totalChecks}\` passed (\`${report.summary.failedChecks}\` failed)`,
    '',
    '## Suite Summary',
    '',
    '| Suite | Status | Passed / Total | Duration |',
    '| :--- | :---: | :---: | ---: |'
  ]
  for (const engine of report.engines) {
    const passed = engine.checks.filter((c) => c.passed).length
    lines.push(
      `| \`${engine.suite}\` | ${engine.passed ? 'PASS' : 'FAIL'} | ${passed}/${engine.checks.length} | ${engine.durationMs}ms |`
    )
  }
  lines.push('', '## Detailed Check Results', '')
  for (const engine of report.engines) {
    lines.push(`### ${engine.suite}`, '')
    for (const check of engine.checks) {
      lines.push(
        `- **${check.passed ? 'PASS' : 'FAIL'}** \`${check.id}\` (${check.durationMs}ms) — ${check.title}`
      )
      if (check.details) {
        lines.push(`  - Details: ${check.details}`)
      }
      if (check.metrics && Object.keys(check.metrics).length > 0) {
        const pairs = Object.entries(check.metrics)
          .map(([k, v]) => `\`${k}=${String(v)}\``)
          .join(', ')
        lines.push(`  - Metrics: ${pairs}`)
      }
      if (check.error) {
        lines.push(`  - Error: \`${check.error}\``)
      }
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function writeHarnessReport(report: HarnessReport): { jsonPath: string; markdownPath: string } {
  mkdirSync(report.outputDir, { recursive: true })
  const jsonPath = join(report.outputDir, 'report.json')
  const markdownPath = join(report.outputDir, 'report.md')
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  writeFileSync(markdownPath, renderHarnessMarkdown(report), 'utf8')
  return { jsonPath, markdownPath }
}

export function printHarnessSummary(
  report: HarnessReport,
  paths: { jsonPath: string; markdownPath: string }
): void {
  const status = report.passed ? 'PASS' : 'FAIL'
  process.stdout.write(
    `\nDSH-PX Dev Verification [${status}] ${report.summary.passedChecks}/${report.summary.totalChecks} checks (${report.durationMs}ms, gc=${report.gcExposed})\n`
  )
  for (const engine of report.engines) {
    process.stdout.write(`  [${engine.passed ? 'PASS' : 'FAIL'}] ${engine.suite} (${engine.durationMs}ms)\n`)
    for (const check of engine.checks) {
      process.stdout.write(`    - ${check.passed ? 'OK' : 'FAIL'} ${check.id} (${check.durationMs}ms)\n`)
      if (check.error) {
        process.stdout.write(`      error: ${check.error}\n`)
      }
    }
  }
  process.stdout.write(`Reports:\n  - ${paths.markdownPath}\n  - ${paths.jsonPath}\n`)
}
