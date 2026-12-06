import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { roleSkillDirectory, RoleSkillFiles } from '../packages/dsh-px-memory/src/skills/role-skills'
import { findRepoRoot } from './types'

interface SecretScannerModule {
  maskSecrets: (text: string) => string
  scanText: (path: string, text: string) => Array<{ path: string; line: number; rule: string }>
}

let cachedScanner: Promise<SecretScannerModule> | undefined
function loadSecretScanner(): Promise<SecretScannerModule> {
  if (!cachedScanner) {
    const root = findRepoRoot(dirname(fileURLToPath(import.meta.url)))
    const url = pathToFileURL(join(root, 'scripts', 'check-secrets.mjs')).href
    cachedScanner = import(url) as Promise<SecretScannerModule>
  }
  return cachedScanner
}
import {
  initialMemoryState,
  readMemoryStateFile,
  writeMemoryStateFile
} from '../packages/dsh-px-memory/src/role/store-persistence'
import {
  runCheck,
  type EngineReport,
  type ReproBundle,
  type ReproExtractOptions,
  type SkillFrontmatterDiagnostic,
  type SqliteFileReport
} from './types'

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return []
  }
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(full))
    } else if (entry.isFile()) {
      results.push(full)
    }
  }
  return results
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sanitizeText(raw: string, dshHome: string, mask: (text: string) => string): string {
  let out = raw
  const home = homedir()
  if (dshHome) {
    const normalized = dshHome.replace(/\\/g, '/')
    out = out.replace(new RegExp(escapeRegExp(dshHome), 'gi'), '<DSH_HOME>')
    out = out.replace(new RegExp(escapeRegExp(normalized), 'gi'), '<DSH_HOME>')
  }
  if (home) {
    const normalized = home.replace(/\\/g, '/')
    out = out.replace(new RegExp(escapeRegExp(home), 'gi'), '<USER_HOME>')
    out = out.replace(new RegExp(escapeRegExp(normalized), 'gi'), '<USER_HOME>')
  }
  return mask(out)
}

function sanitizeDeep<T>(value: T, dshHome: string, mask: (text: string) => string): T {
  if (typeof value === 'string') {
    return sanitizeText(value, dshHome, mask) as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeep(item, dshHome, mask)) as T
  }
  if (value && typeof value === 'object') {
    const next: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      next[key] = sanitizeDeep(item, dshHome, mask)
    }
    return next as T
  }
  return value
}

function inspectSqliteReadOnly(file: string, dshHome: string): SqliteFileReport {
  const relativePath = relative(dshHome, file).replace(/\\/g, '/')
  const bytes = statSync(file).size
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 2000 })
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name?: string }>
    const tables: Array<{ table: string; rows: number }> = []
    for (const row of tableRows) {
      const tableName = row.name
      if (!tableName || !/^[A-Za-z0-9_]+$/.test(tableName)) {
        continue
      }
      try {
        const countRow = db.prepare(`SELECT count(*) AS n FROM "${tableName}"`).get() as
          { n?: number } | undefined
        tables.push({ table: tableName, rows: Number(countRow?.n ?? 0) })
      } catch {
        tables.push({ table: tableName, rows: -1 })
      }
    }
    return {
      relativePath,
      bytes,
      quickCheck: check?.quick_check ?? 'unknown',
      tables
    }
  } catch (error: unknown) {
    return {
      relativePath,
      bytes,
      quickCheck: 'error',
      tables: [],
      error: error instanceof Error ? error.message : String(error)
    }
  } finally {
    db?.close()
  }
}

async function inspectRoleSkillsReadOnly(
  dshHome: string,
  roleIds: string[]
): Promise<SkillFrontmatterDiagnostic[]> {
  const results: SkillFrontmatterDiagnostic[] = []
  const root = join(dshHome, 'storages', 'dsh-px-role-skills')
  if (!existsSync(root)) {
    return results
  }
  const files = new RoleSkillFiles(dshHome)
  const hashToRole = new Map<string, string>()
  for (const roleId of roleIds) {
    const dirName = relative(root, roleSkillDirectory(dshHome, roleId)).replace(/\\/g, '/')
    hashToRole.set(dirName, roleId)
  }
  for (const roleDir of readdirSync(root, { withFileTypes: true })) {
    if (!roleDir.isDirectory()) {
      continue
    }
    const roleHash = roleDir.name
    const roleId = hashToRole.get(roleHash)
    const fullRoleDir = join(root, roleHash)
    for (const skillDir of readdirSync(fullRoleDir, { withFileTypes: true })) {
      if (!skillDir.isDirectory()) {
        continue
      }
      if (!roleId) {
        results.push({
          roleHash,
          skillName: skillDir.name,
          valid: false,
          error: 'orphan role skill directory (no matching roleId in memory.json)'
        })
        continue
      }
      try {
        const loaded = await files.read(roleId, skillDir.name)
        results.push({
          roleHash,
          skillName: skillDir.name,
          valid: Boolean(loaded),
          ...(loaded ? {} : { error: 'SKILL.md missing' })
        })
      } catch (error: unknown) {
        results.push({
          roleHash,
          skillName: skillDir.name,
          valid: false,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }
  return results
}

function renderReproMarkdown(bundle: ReproBundle): string {
  const lines: string[] = [
    '# DSH-PX Sanitized Diagnostic Repro Report',
    '',
    `- Extracted At: \`${bundle.extractedAt}\``,
    `- Platform: \`${bundle.platform}\` · Node: \`${bundle.nodeVersion}\``,
    `- Target Session: \`${bundle.sessionId ?? '(none specified)'}\``,
    `- Leftover .tmp Files: \`${bundle.leftoverTmpFiles.length}\``,
    `- SQLite Databases: \`${bundle.sqliteReports.length}\``,
    ''
  ]
  if (bundle.memorySummary) {
    lines.push(
      '## Role & Memory Store',
      '',
      `- Revision: \`${bundle.memorySummary.revision}\` · Roles: \`${bundle.memorySummary.roleCount}\` · Bindings: \`${bundle.memorySummary.bindingCount}\``,
      ''
    )
    if (bundle.memorySummary.targetBinding) {
      const tb = bundle.memorySummary.targetBinding
      lines.push(
        `- Target Binding: role=\`${tb.roleId}\` rev=\`${tb.roleRevision}\` locked=\`${tb.locked}\` handoff=\`${tb.hasHandoff}\`${tb.channel ? ` channel=\`${tb.channel.provider}:${tb.channel.access}\`` : ''}`,
        ''
      )
    }
  }
  if (bundle.workspaceSummary) {
    lines.push(
      '## Workspace Store',
      '',
      `- Annotations: \`${bundle.workspaceSummary.annotationCount}\` · Schedules: \`${bundle.workspaceSummary.scheduleCount}\` · Interrupted: \`${bundle.workspaceSummary.interruptedDispatches}\` · Snapshots: \`${bundle.workspaceSummary.snapshotCount}\``,
      ''
    )
  }
  if (bundle.sqliteReports.length) {
    lines.push(
      '## SQLite Health',
      '',
      '| File | Size (B) | Quick Check | Tables |',
      '| :--- | ---: | :---: | :--- |'
    )
    for (const db of bundle.sqliteReports) {
      const tables = db.tables.map((t) => `${t.table}(${t.rows})`).join(', ') || '-'
      lines.push(`| \`${db.relativePath}\` | ${db.bytes} | \`${db.quickCheck}\` | ${tables} |`)
    }
    lines.push('')
  }
  if (bundle.skillDiagnostics.length) {
    lines.push(
      '## Role Skills Diagnostics',
      '',
      '| Role Hash | Skill | Valid | Detail |',
      '| :--- | :--- | :---: | :--- |'
    )
    for (const skill of bundle.skillDiagnostics) {
      lines.push(
        `| \`${skill.roleHash.slice(0, 12)}\` | \`${skill.skillName}\` | ${skill.valid ? 'yes' : 'no'} | ${skill.error ?? 'ok'} |`
      )
    }
    lines.push('')
  }
  if (bundle.warnings.length) {
    lines.push('## Warnings', '')
    for (const warning of bundle.warnings) {
      lines.push(`- ${warning}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export async function extractSessionRepro(
  options: ReproExtractOptions
): Promise<{ bundle: ReproBundle; bundlePath: string; reportPath: string }> {
  if (!existsSync(options.dshHome)) {
    throw new Error(`DSH_HOME does not exist: ${options.dshHome}`)
  }
  const warnings: string[] = []
  const allFiles = walkFiles(options.dshHome)
  const leftoverTmpFiles = allFiles
    .filter((f) => /\.tmp(?:$|-)/i.test(f))
    .map((f) => relative(options.dshHome, f).replace(/\\/g, '/'))

  let memorySummary: ReproBundle['memorySummary']
  const roleIds: string[] = []
  const memoryPath = join(options.dshHome, 'storages', 'dsh-px-memory', 'memory.json')
  if (existsSync(memoryPath)) {
    try {
      const state = readMemoryStateFile(memoryPath)
      for (const role of state.roles) {
        roleIds.push(role.id)
      }
      const target = options.sessionId ? state.bindings[options.sessionId] : undefined
      memorySummary = {
        revision: state.revision,
        roleCount: state.roles.length,
        bindingCount: Object.keys(state.bindings).length,
        ...(target
          ? {
              targetBinding: {
                roleId: target.roleId,
                roleRevision: target.roleRevision,
                locked: target.locked,
                pending: target.pending,
                purpose: target.purpose,
                hasHandoff: Boolean(target.handoff),
                handoffThroughSeq: target.handoff?.throughSeq,
                ...(target.channel
                  ? {
                      channel: {
                        provider: target.channel.provider,
                        access: target.channel.access,
                        accountId: target.channel.accountId,
                        conversationId: target.channel.conversationId,
                        hasTask: Boolean(target.channel.task)
                      }
                    }
                  : {})
              }
            }
          : {}),
        roles: state.roles.map((r) => ({
          id: r.id,
          name: r.name,
          revision: r.revision,
          memoryEnabled: r.memoryEnabled,
          archived: r.archived,
          memoryCount: r.memories.length,
          hasExpression: Boolean(r.expression),
          hasResourcePolicy: Boolean(r.resources)
        }))
      }
    } catch (error: unknown) {
      warnings.push(`memory.json read error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let workspaceSummary: ReproBundle['workspaceSummary']
  const workspacePath = join(options.dshHome, 'storages', 'dsh-px-workspace', 'workspace.json')
  if (existsSync(workspacePath)) {
    try {
      const parsed = JSON.parse(readFileSync(workspacePath, 'utf8')) as {
        annotations?: unknown[]
        schedules?: Array<{ history?: Array<{ status?: string }> }>
      }
      const schedules = Array.isArray(parsed.schedules) ? parsed.schedules : []
      const interrupted = schedules.reduce(
        (sum, item) => sum + (item.history?.filter((h) => h.status === 'uncertain').length ?? 0),
        0
      )
      const snapshotDir = join(options.dshHome, 'storages', 'dsh-px-workspace', 'snapshots')
      const snapshotCount = existsSync(snapshotDir)
        ? readdirSync(snapshotDir).filter((n) => n.endsWith('.json')).length
        : 0
      workspaceSummary = {
        annotationCount: Array.isArray(parsed.annotations) ? parsed.annotations.length : 0,
        scheduleCount: schedules.length,
        interruptedDispatches: interrupted,
        snapshotCount
      }
    } catch (error: unknown) {
      warnings.push(`workspace.json read error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const sqliteReports = allFiles
    .filter((f) => f.endsWith('.sqlite'))
    .map((f) => inspectSqliteReadOnly(f, options.dshHome))
  const skillDiagnostics = await inspectRoleSkillsReadOnly(options.dshHome, roleIds)

  const rawBundle: ReproBundle = {
    schemaVersion: 1,
    extractedAt: new Date().toISOString(),
    platform: process.platform,
    nodeVersion: process.version,
    sessionId: options.sessionId,
    memorySummary,
    workspaceSummary,
    leftoverTmpFiles,
    sqliteReports,
    skillDiagnostics,
    warnings
  }
  const scanner = await loadSecretScanner()
  const bundle = sanitizeDeep(rawBundle, options.dshHome, scanner.maskSecrets)
  mkdirSync(options.outDir, { recursive: true })
  const bundlePath = join(options.outDir, 'repro-bundle.json')
  const reportPath = join(options.outDir, 'repro-report.md')
  writeFileSync(bundlePath, JSON.stringify(bundle, null, 2) + '\n', 'utf8')
  writeFileSync(reportPath, renderReproMarkdown(bundle), 'utf8')
  return { bundle, bundlePath, reportPath }
}

export async function runReproExtractorEngine(workRoot: string): Promise<EngineReport> {
  const started = performance.now()
  const checks = [
    await runCheck(
      'repro-extractor',
      'repro-extractor/sanitized-bundle-self-test',
      'Read-only session repro extractor captures storage/SQLite/skill diagnostics and scrubs secrets & paths',
      async () => {
        const fakeHome = join(workRoot, 'repro-source-home')
        const outDir = join(workRoot, 'repro-output')
        mkdirSync(join(fakeHome, 'storages', 'dsh-px-memory'), { recursive: true })
        const state = initialMemoryState()
        const syntheticSecret = ['s', 'k-live99887766554433221100aabbccddeeff00'].join('')
        const syntheticPath = ['C:', '\\', 'Users', '\\', 'AliceDev', '\\', 'secret.txt'].join('')
        state.roles[0].name = `诊断 ${syntheticSecret}`
        state.roles[0].versions[0].name = state.roles[0].name
        state.roles.push({
          id: 'role-path-check',
          name: `路径 ${syntheticPath}`,
          instructions: '',
          memoryEnabled: true,
          memories: [],
          revision: 1,
          versions: [{ revision: 1, name: `路径 ${syntheticPath}`, instructions: '' }]
        })
        state.bindings['sess-repro-01'] = {
          roleId: state.roles[0].id,
          roleRevision: 1,
          locked: true,
          createdAt: new Date().toISOString()
        }
        writeMemoryStateFile(join(fakeHome, 'storages', 'dsh-px-memory', 'memory.json'), state)

        const dbPath = join(fakeHome, 'storages', 'dsh-px-memory', 'sample.sqlite')
        const db = new DatabaseSync(dbPath)
        try {
          db.exec(
            "CREATE TABLE items (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO items(note) VALUES ('ok');"
          )
        } finally {
          db.close()
        }

        const skillDir = join(roleSkillDirectory(fakeHome, state.roles[0].id), 'broken-skill')
        mkdirSync(skillDir, { recursive: true })
        writeFileSync(join(skillDir, 'SKILL.md'), 'not-frontmatter-content\n', 'utf8')

        const extracted = await extractSessionRepro({
          dshHome: fakeHome,
          sessionId: 'sess-repro-01',
          outDir
        })

        const scanner = await loadSecretScanner()
        const jsonRaw = readFileSync(extracted.bundlePath, 'utf8')
        const mdRaw = readFileSync(extracted.reportPath, 'utf8')
        const jsonFindings = scanner.scanText('repro-bundle.json', jsonRaw)
        const mdFindings = scanner.scanText('repro-report.md', mdRaw)
        assert.equal(
          jsonFindings.length,
          0,
          `Unredacted secrets in repro-bundle.json: ${JSON.stringify(jsonFindings)}`
        )
        assert.equal(
          mdFindings.length,
          0,
          `Unredacted secrets in repro-report.md: ${JSON.stringify(mdFindings)}`
        )
        assert.ok(!jsonRaw.includes(syntheticSecret), 'Synthetic secret must be masked')
        assert.ok(!jsonRaw.includes('AliceDev'), 'Synthetic Windows user name must be masked')
        assert.equal(extracted.bundle.memorySummary?.targetBinding?.roleId, state.roles[0].id)
        assert.equal(extracted.bundle.sqliteReports.length, 1)
        assert.equal(extracted.bundle.sqliteReports[0].quickCheck, 'ok')
        assert.equal(extracted.bundle.skillDiagnostics.length, 1)
        assert.equal(extracted.bundle.skillDiagnostics[0].valid, false)

        rmSync(fakeHome, { recursive: true, force: false })
        rmSync(outDir, { recursive: true, force: false })
        return {
          metrics: {
            secretScanFindings: 0,
            sqliteInspected: extracted.bundle.sqliteReports.length,
            invalidSkillsDetected: extracted.bundle.skillDiagnostics.filter((s) => !s.valid).length
          },
          details: 'Verified read-only SQLite/memory/skill inspection and 0-finding secret/path redaction'
        }
      }
    )
  ]

  return {
    suite: 'repro-extractor',
    passed: checks.every((c) => c.passed),
    durationMs: Math.round(performance.now() - started),
    checks
  }
}
