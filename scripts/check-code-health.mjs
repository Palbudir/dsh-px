import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_RULES = {
  maxFileLines: 450,
  maxDenseConstructs: 20
}

const EXCLUDED_DIRS = new Set(['node_modules', 'lib', '.git', 'build-test', 'output', 'dist', 'out'])
const SOURCE_EXTENSIONS = ['.ts', '.tsx']
const SCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs']

function toPosix(p) {
  return p.replaceAll('\\', '/')
}

function walkFiles(baseDir, extensions, rootDir) {
  const results = []
  const start = join(rootDir, baseDir)
  if (!existsSync(start)) return results
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) visit(join(dir, entry.name))
        continue
      }
      if (extensions.some((ext) => entry.name.endsWith(ext))) {
        const full = join(dir, entry.name)
        results.push(toPosix(full.slice(rootDir.length + 1)))
      }
    }
  }
  visit(start)
  return results.sort()
}

/**
 * Lexically mask comments and optionally string literal contents while preserving line breaks.
 * Template `${...}` interpolation code remains unmasked so type escapes inside templates are checked.
 */
export function scanLexical(source, { stripStrings = true } = {}) {
  let out = ''
  const len = source.length
  let i = 0
  let inTemplateExprDepth = 0
  const templateBraceStack = []
  let prevSignificant = ''

  const updatePrev = (ch) => {
    if (!/\s/.test(ch)) prevSignificant = ch
  }

  const canStartRegex = () => {
    if (!prevSignificant) return true
    return '=(,[!:;?{}+-*/%&|^~<>'.includes(prevSignificant)
  }

  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '/' && next === '/') {
      out += '  '
      i += 2
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
        out += ' '
        i++
      }
      continue
    }

    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' || source[i] === '\r' ? source[i] : ' '
        i++
      }
      if (i < len) {
        out += '  '
        i += 2
      }
      continue
    }

    if (ch === '/' && canStartRegex()) {
      out += stripStrings ? ' ' : '/'
      i++
      let inClass = false
      while (i < len) {
        const c = source[i]
        if (c === '\n' || c === '\r') break
        if (c === '\\' && i + 1 < len) {
          out += stripStrings ? '  ' : c + source[i + 1]
          i += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          out += stripStrings ? ' ' : '/'
          i++
          while (i < len && /[a-z]/i.test(source[i])) {
            out += stripStrings ? ' ' : source[i]
            i++
          }
          break
        }
        out += stripStrings ? ' ' : c
        i++
      }
      prevSignificant = ')'
      continue
    }

    if (ch === "'" || ch === '"') {
      const quote = ch
      out += stripStrings ? quote : ch
      i++
      while (i < len) {
        const c = source[i]
        if (c === '\n' || c === '\r') break
        if (c === '\\' && i + 1 < len) {
          out += stripStrings ? '  ' : c + source[i + 1]
          i += 2
          continue
        }
        if (c === quote) {
          out += stripStrings ? quote : c
          i++
          break
        }
        out += stripStrings ? ' ' : c
        i++
      }
      prevSignificant = quote
      continue
    }

    if (ch === '`') {
      out += '`'
      i++
      while (i < len) {
        const c = source[i]
        if (c === '\\' && i + 1 < len) {
          out += stripStrings
            ? source[i + 1] === '\n' || source[i + 1] === '\r'
              ? '\\' + source[i + 1]
              : '  '
            : c + source[i + 1]
          i += 2
          continue
        }
        if (c === '$' && source[i + 1] === '{') {
          out += '${'
          i += 2
          templateBraceStack.push(inTemplateExprDepth)
          inTemplateExprDepth = 1
          prevSignificant = '{'
          break
        }
        if (c === '`') {
          out += '`'
          i++
          prevSignificant = '`'
          break
        }
        out += c === '\n' || c === '\r' ? c : stripStrings ? ' ' : c
        i++
      }
      continue
    }

    if (inTemplateExprDepth > 0) {
      if (ch === '{') {
        inTemplateExprDepth++
      } else if (ch === '}') {
        inTemplateExprDepth--
        if (inTemplateExprDepth === 0) {
          out += '}'
          i++
          inTemplateExprDepth = templateBraceStack.pop() ?? 0
          while (i < len) {
            const c = source[i]
            if (c === '\\' && i + 1 < len) {
              out += stripStrings
                ? source[i + 1] === '\n' || source[i + 1] === '\r'
                  ? '\\' + source[i + 1]
                  : '  '
                : c + source[i + 1]
              i += 2
              continue
            }
            if (c === '$' && source[i + 1] === '{') {
              out += '${'
              i += 2
              templateBraceStack.push(inTemplateExprDepth)
              inTemplateExprDepth = 1
              prevSignificant = '{'
              break
            }
            if (c === '`') {
              out += '`'
              i++
              prevSignificant = '`'
              break
            }
            out += c === '\n' || c === '\r' ? c : stripStrings ? ' ' : c
            i++
          }
          continue
        }
      }
    }

    out += ch
    updatePrev(ch)
    i++
  }

  return out
}

export function stripCommentsAndStrings(source) {
  return scanLexical(source, { stripStrings: true })
}

export function extractRelativeSpecifiers(commentFreeSource) {
  const specs = []
  const staticRe = /(?:from|import)\s*['"](\.[^'"]+)['"]/g
  const dynamicRe = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g
  for (const re of [staticRe, dynamicRe]) {
    let match
    while ((match = re.exec(commentFreeSource))) specs.push(match[1])
  }
  return specs
}

function packageOwnerOf(relPath) {
  if (relPath.startsWith('packages/')) return relPath.split('/')[1]
  if (relPath.startsWith('src/')) return 'src'
  if (relPath.startsWith('scripts/')) return 'scripts'
  return 'other'
}

export function analyzeFileMetrics(source) {
  const lines = source.split(/\r?\n/)
  const stripped = stripCommentsAndStrings(source)
  const strippedLines = stripped.split(/\r?\n/)
  const anyMatches = stripped.match(/\bas\s+any\b|:\s*any\b/g)
  const anyCount = anyMatches ? anyMatches.length : 0

  let bracelessCount = 0
  let commaDeclCount = 0
  for (const line of strippedLines) {
    if (/^\s*(?:if|for|while)\s*\([^)]*\)\s+[^{]/.test(line)) bracelessCount++
    if (/^\s*(?:const|let)\s+\w+\s*=.*,/.test(line)) commaDeclCount++
  }

  return {
    lines: lines.length,
    anyCount,
    denseCount: bracelessCount + commaDeclCount
  }
}

export function analyzeRepository(repoRoot, rules = DEFAULT_RULES) {
  const sourceFiles = [
    ...walkFiles('packages', SOURCE_EXTENSIONS, repoRoot),
    ...walkFiles('src', SOURCE_EXTENSIONS, repoRoot)
  ]
  const scriptFiles = walkFiles('scripts', SCRIPT_EXTENSIONS, repoRoot)

  const sharedModules = walkFiles('packages/shared', SOURCE_EXTENSIONS, repoRoot)
    .map((rel) => rel.slice('packages/shared/'.length).replace(/\.(?:ts|tsx)$/, ''))
    .sort()
  const sharedConsumers = Object.fromEntries(sharedModules.map((mod) => [mod, new Set()]))
  const sharedDeps = Object.fromEntries(sharedModules.map((mod) => [mod, new Set()]))

  const crossPackageEdges = {}
  const oversizedFiles = {}
  const anyByFile = {}
  const denseByFile = {}

  let totalLines = 0
  let totalAny = 0

  for (const relPath of sourceFiles) {
    const raw = readFileSync(join(repoRoot, relPath), 'utf8')
    const metrics = analyzeFileMetrics(raw)
    totalLines += metrics.lines
    totalAny += metrics.anyCount

    if (metrics.lines > rules.maxFileLines) oversizedFiles[relPath] = metrics.lines
    if (metrics.anyCount > 0) anyByFile[relPath] = metrics.anyCount
    if (metrics.denseCount >= rules.maxDenseConstructs) denseByFile[relPath] = metrics.denseCount

    const owner = packageOwnerOf(relPath)
    const commentFree = scanLexical(raw, { stripStrings: false })
    for (const spec of extractRelativeSpecifiers(commentFree)) {
      const resolved = toPosix(normalize(join(dirname(relPath), spec)))
      if (resolved.startsWith('packages/shared/')) {
        const mod = resolved.slice('packages/shared/'.length).replace(/\.(?:ts|tsx)$/, '')
        if (owner !== 'shared' && sharedConsumers[mod]) {
          sharedConsumers[mod].add(owner)
        } else if (owner === 'shared' && sharedDeps[mod]) {
          const selfMod = relPath.slice('packages/shared/'.length).replace(/\.(?:ts|tsx)$/, '')
          if (selfMod !== mod) sharedDeps[selfMod]?.add(mod)
        }
      }

      if (relPath.startsWith('packages/')) {
        let targetOwner = null
        if (resolved.startsWith('packages/')) {
          const targetPkg = resolved.split('/')[1]
          if (owner === 'shared') {
            if (targetPkg && targetPkg !== 'shared') targetOwner = targetPkg
          } else if (targetPkg && targetPkg !== 'shared' && targetPkg !== owner) {
            targetOwner = targetPkg
          }
        } else if (resolved.startsWith('src/')) {
          targetOwner = 'src/'
        }
        if (targetOwner) {
          const edge = `${owner} -> ${targetOwner}`
          crossPackageEdges[edge] = (crossPackageEdges[edge] || 0) + 1
        }
      }
    }
  }

  for (const relPath of scriptFiles) {
    const raw = readFileSync(join(repoRoot, relPath), 'utf8')
    const commentFree = scanLexical(raw, { stripStrings: false })
    for (const spec of extractRelativeSpecifiers(commentFree)) {
      const resolved = toPosix(normalize(join(dirname(relPath), spec)))
      if (resolved.startsWith('packages/shared/')) {
        const mod = resolved.slice('packages/shared/'.length).replace(/\.(?:ts|tsx)$/, '')
        if (sharedConsumers[mod]) sharedConsumers[mod].add('scripts')
      }
    }
    for (const match of commentFree.matchAll(/packages\/shared\/([A-Za-z0-9_.-]+)/g)) {
      const mod = match[1].replace(/\.(?:ts|tsx)$/, '')
      if (sharedConsumers[mod]) sharedConsumers[mod].add('scripts')
    }
  }

  let propagated = true
  while (propagated) {
    propagated = false
    for (const mod of sharedModules) {
      for (const dep of sharedDeps[mod]) {
        for (const consumer of sharedConsumers[mod]) {
          if (!sharedConsumers[dep].has(consumer)) {
            sharedConsumers[dep].add(consumer)
            propagated = true
          }
        }
      }
    }
  }

  const singleConsumerShared = {}
  for (const mod of sharedModules) {
    const consumers = [...sharedConsumers[mod]].sort()
    if (consumers.length <= 1) singleConsumerShared[mod] = consumers
  }

  const sortObject = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)))

  return {
    schemaVersion: 1,
    rules: { ...rules },
    summary: {
      sourceFiles: sourceFiles.length,
      totalLines,
      totalAny,
      oversizedCount: Object.keys(oversizedFiles).length,
      denseCount: Object.keys(denseByFile).length,
      crossEdgeCount: Object.keys(crossPackageEdges).length,
      singleConsumerSharedCount: Object.keys(singleConsumerShared).length
    },
    crossPackageEdges: sortObject(crossPackageEdges),
    singleConsumerShared: sortObject(singleConsumerShared),
    oversizedFiles: sortObject(oversizedFiles),
    anyByFile: sortObject(anyByFile),
    denseByFile: sortObject(denseByFile)
  }
}

export function evaluateCodeHealth(current, baseline) {
  const violations = []
  const rules = baseline.rules ?? DEFAULT_RULES

  for (const [edge, count] of Object.entries(current.crossPackageEdges)) {
    const allowed = baseline.crossPackageEdges?.[edge] ?? 0
    if (count > allowed) {
      violations.push(
        allowed === 0
          ? `Disallowed cross-package dependency "${edge}" (${count} import(s))`
          : `Cross-package dependency "${edge}" grew from ${allowed} to ${count}`
      )
    }
  }

  for (const [mod, consumers] of Object.entries(current.singleConsumerShared)) {
    if (!Object.prototype.hasOwnProperty.call(baseline.singleConsumerShared ?? {}, mod)) {
      violations.push(
        `New single/zero-consumer module in packages/shared/: "${mod}" (used by: ${consumers.join(', ') || 'none'}). Place module in its owning package instead.`
      )
    }
  }

  for (const [file, lines] of Object.entries(current.oversizedFiles)) {
    const allowed = Math.max(rules.maxFileLines, baseline.oversizedFiles?.[file] ?? 0)
    if (lines > allowed) {
      violations.push(
        baseline.oversizedFiles?.[file]
          ? `Oversized file "${file}" grew from ${allowed} to ${lines} lines`
          : `New or previously bounded file "${file}" has ${lines} lines (limit: ${rules.maxFileLines})`
      )
    }
  }

  for (const [file, count] of Object.entries(current.anyByFile)) {
    const allowed = baseline.anyByFile?.[file] ?? 0
    if (count > allowed) {
      violations.push(
        allowed === 0
          ? `New type escape(s) in "${file}": ${count} "any" usage(s) (baseline allows 0)`
          : `Type escapes in "${file}" grew from ${allowed} to ${count}`
      )
    }
  }

  for (const [file, count] of Object.entries(current.denseByFile)) {
    const allowed = Math.max(rules.maxDenseConstructs - 1, baseline.denseByFile?.[file] ?? 0)
    if (count > allowed) {
      violations.push(
        baseline.denseByFile?.[file]
          ? `Dense braceless/comma-decl constructs in "${file}" grew from ${allowed} to ${count}`
          : `File "${file}" reached ${count} dense braceless/comma-decl constructs (limit: < ${rules.maxDenseConstructs})`
      )
    }
  }

  return violations
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const baselinePath = join(root, 'config/code-health-baseline.json')
  const writeBaseline = process.argv.includes('--write-baseline')

  if (writeBaseline) {
    const report = analyzeRepository(root, DEFAULT_RULES)
    mkdirSync(dirname(baselinePath), { recursive: true })
    writeFileSync(baselinePath, JSON.stringify(report, null, 2) + '\n')
    console.log(`Code health baseline written: ${JSON.stringify(report.summary)}`)
    return
  }

  if (!existsSync(baselinePath)) {
    throw new Error('Missing config/code-health-baseline.json')
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  const current = analyzeRepository(root, baseline.rules ?? DEFAULT_RULES)
  const violations = evaluateCodeHealth(current, baseline)

  if (violations.length) {
    process.stderr.write('Code health ratchet failed:\n')
    for (const v of violations) process.stderr.write(`  - ${v}\n`)
    process.exitCode = 1
    return
  }

  const s = current.summary
  console.log(
    `Code health: ${s.sourceFiles} files, ${s.totalLines} lines, ${s.totalAny} any, ${s.oversizedCount} oversized, ${s.crossEdgeCount} cross-edges, ${s.singleConsumerSharedCount} single-use shared (within baseline)`
  )
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
  basename(fileURLToPath(import.meta.url)) === 'check-code-health.mjs'
) {
  main()
}
