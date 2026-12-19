import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const recovery = readFileSync(new URL('./installer-recovery.nsh', import.meta.url), 'utf8')

/** Patch private copies of the pinned scripts, retaining native extraction and directory rollback. */
export function prepareInstallerRecovery(app, output) {
  mkdirSync(join(output, 'scripts'), { recursive: true })
  cpSync(join(app, 'installer'), join(output, 'installer'), {
    recursive: true,
    filter: (p) => !p.endsWith('.cpp') && !p.endsWith('.h') && !p.includes('assets')
  })
  let main = readFileSync(join(app, 'scripts/installer.nsh'), 'utf8').replaceAll('\r\n', '\n')
  if (main.split('${If} $R1 >= 40').length !== 2) throw Error('Installer process-wait anchor changed')
  const running = 'MessageBox MB_OK|MB_ICONINFORMATION "$(INSTALLER_RUNNING)" /SD IDOK'
  if (main.split(running).length !== 2) throw Error('Installer running-app message anchor changed')
  main = '!include "${__FILEDIR__}\\px-recovery.nsh"\n' + main
  main = main
    .replace('${If} $R1 >= 40', '${If} $R1 >= 240')
    // Record why a silent update stopped; the uninstaller build has no $InstallerError.
    .replace(
      running,
      `!ifndef BUILD_UNINSTALLER\n        StrCpy $InstallerError "$(INSTALLER_RUNNING)"\n      !endif\n      ${running}`
    )
    .replace('!macro customInit\n', '!macro customInit\n  !insertmacro PxInstallerTrace "init"\n')
    .replace(
      '    Function InstallerCheckAppRunning',
      '    !insertmacro PxInstallerRecoveryFunctions\n    Function InstallerCheckAppRunning'
    )
    .replace(
      '!macro customCheckAppRunning\n',
      '!macro customCheckAppRunning\n  !insertmacro PxInstallerTrace "wait-for-exit"\n'
    )
  const auxiliaryScripts = readdirSync(join(app, 'scripts'))
    .filter(
      (name) => name.endsWith('.nsh') && name !== 'installer.nsh' && name !== 'installer-directories.nsh'
    )
    .map((name) => [`scripts/${name}`, readFileSync(join(app, 'scripts', name), 'utf8')])
  for (const [relative, initial] of [
    ['scripts/installer.nsh', main],
    [
      'scripts/installer-directories.nsh',
      readFileSync(join(app, 'scripts/installer-directories.nsh'), 'utf8')
    ],
    ...auxiliaryScripts,
    ['installer/lifecycle.nsh', readFileSync(join(app, 'installer/lifecycle.nsh'), 'utf8')]
  ]) {
    let text = initial
      .replaceAll('\r\n', '\n')
      .replace(/SetErrorLevel 2\n\s*Quit/g, '!insertmacro PxInstallerFail')
    if (relative.endsWith('installer-directories.nsh'))
      text = text
        .replace(/Call dshRollbackDirectories(\n\s+SetErrors\n\s+Return)/g, 'Call PxRecoverInstallFailure$1')
        .replace(
          '!macro dshStageApplication\n',
          '!macro dshStageApplication\n  !insertmacro PxInstallerTrace "extract"\n'
        )
        .replace(
          'Function dshPromoteDirectories\n',
          'Function dshPromoteDirectories\n  !insertmacro PxInstallerTrace "promote"\n'
        )
        .replace(
          '!macro dshFinishDirectories\n',
          '!macro dshFinishDirectories\n  !insertmacro PxInstallerTrace "installed"\n'
        )
    writeFileSync(join(output, relative), text)
  }
  writeFileSync(join(output, 'scripts/px-recovery.nsh'), recovery)
  stageAndVerifyNsisReferences(app, output)
  return join(output, 'scripts/installer.nsh')
}

function withinRoot(root, candidate) {
  const rel = relative(root, candidate)
  if (
    !rel ||
    rel === '..' ||
    rel.startsWith('..' + sep) ||
    isAbsolute(rel) ||
    resolve(root, rel) !== candidate
  ) {
    throw Error(`Installer reference escapes staging root: ${candidate}`)
  }
  return rel
}

function stageAndVerifyNsisReferences(app, output) {
  const appRoot = resolve(app)
  const outputRoot = resolve(output)
  const installerDir = join(outputRoot, 'installer')
  const files = [
    ...readdirSync(join(outputRoot, 'scripts'))
      .filter((name) => name.endsWith('.nsh'))
      .map((name) => join(outputRoot, 'scripts', name)),
    ...readdirSync(installerDir)
      .filter((name) => name.endsWith('.nsh'))
      .map((name) => join(installerDir, name))
  ]
  const filePattern = /^\s*File\b[^\r\n]*?"(\$\{__FILEDIR__\}|\$\{INSTALLER_SOURCE_DIR\})\\([^"\r\n]+)"/gm
  const includePattern = /^\s*!include\s+"(\$\{__FILEDIR__\}|\$\{INSTALLER_SOURCE_DIR\})\\([^"\r\n]+)"/gm
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    for (const match of content.matchAll(filePattern)) {
      const base = match[1] === '${__FILEDIR__}' ? dirname(file) : installerDir
      const stagedTarget = resolve(base, ...match[2].split(/[\\/]+/))
      const rel = withinRoot(outputRoot, stagedTarget)
      if (!existsSync(stagedTarget)) {
        const sourceTarget = resolve(appRoot, rel)
        withinRoot(appRoot, sourceTarget)
        if (!existsSync(sourceTarget)) {
          throw Error(`Staged installer script ${file} references missing file: ${match[2]}`)
        }
        mkdirSync(dirname(stagedTarget), { recursive: true })
        cpSync(sourceTarget, stagedTarget)
      }
    }
  }
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    for (const match of content.matchAll(includePattern)) {
      const base = match[1] === '${__FILEDIR__}' ? dirname(file) : installerDir
      const target = resolve(base, ...match[2].split(/[\\/]+/))
      withinRoot(outputRoot, target)
      if (!existsSync(target)) {
        throw Error(`Staged installer script ${file} references missing include: ${match[2]}`)
      }
    }
    for (const match of content.matchAll(filePattern)) {
      const base = match[1] === '${__FILEDIR__}' ? dirname(file) : installerDir
      const target = resolve(base, ...match[2].split(/[\\/]+/))
      withinRoot(outputRoot, target)
      if (!existsSync(target)) {
        throw Error(`Staged installer script ${file} references missing file: ${match[2]}`)
      }
    }
  }
}
