import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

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
  verifyStagedNsisIncludes(output)
  return join(output, 'scripts/installer.nsh')
}

function verifyStagedNsisIncludes(output) {
  const installerDir = join(output, 'installer')
  const files = [
    ...readdirSync(join(output, 'scripts'))
      .filter((name) => name.endsWith('.nsh'))
      .map((name) => join(output, 'scripts', name)),
    ...readdirSync(installerDir)
      .filter((name) => name.endsWith('.nsh'))
      .map((name) => join(installerDir, name))
  ]
  const includePattern = /^\s*!include\s+"(\$\{__FILEDIR__\}|\$\{INSTALLER_SOURCE_DIR\})\\([^"\r\n]+)"/gm
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    for (const match of content.matchAll(includePattern)) {
      const base = match[1] === '${__FILEDIR__}' ? dirname(file) : installerDir
      const target = join(base, ...match[2].split(/[\\/]+/))
      if (!existsSync(target)) {
        throw Error(`Staged installer script ${file} references missing include: ${match[2]}`)
      }
    }
  }
}
