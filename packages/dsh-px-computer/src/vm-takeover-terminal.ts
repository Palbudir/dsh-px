import { spawn } from 'node:child_process'

export const STRICT_DISTRO_RE = /^px-vm-[a-f0-9]{12}$/

export type TakeoverTerminalLauncher = (
  distroName: string,
  title: string
) => Promise<{ launched: boolean; detail: string }>

function spawnDetached(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean) => {
      if (!settled) {
        settled = true
        resolve(ok)
      }
    }
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
      child.once('error', () => done(false))
      child.once('spawn', () => {
        child.unref()
        done(true)
      })
    } catch {
      done(false)
    }
  })
}

export async function defaultTakeoverTerminalLauncher(
  distroName: string,
  title: string
): Promise<{ launched: boolean; detail: string }> {
  const cleanTitle = title.replace(/[\r\n"<>|&^]/g, '').slice(0, 64) || 'DSH-PX Role VM'
  const wtOk = await spawnDetached('wt.exe', [
    '-w',
    '0',
    'nt',
    '--title',
    cleanTitle,
    'wsl.exe',
    '-d',
    distroName,
    '--cd',
    '~'
  ])
  if (wtOk) {
    return { launched: true, detail: `已通过 Windows Terminal 打开接管终端（${distroName}）` }
  }
  const cmdOk = await spawnDetached('cmd.exe', [
    '/c',
    'start',
    cleanTitle,
    'wsl.exe',
    '-d',
    distroName,
    '--cd',
    '~'
  ])
  if (cmdOk) {
    return { launched: true, detail: `已通过系统控制台打开接管终端（${distroName}）` }
  }
  return { launched: false, detail: '无法启动 Windows 终端窗口，请手动运行 wsl.exe -d ' + distroName }
}

export async function launchTakeoverTerminal(
  distroName: string,
  roleId: string,
  platform: NodeJS.Platform = process.platform,
  launcher: TakeoverTerminalLauncher = defaultTakeoverTerminalLauncher
): Promise<{ launched: boolean; detail: string }> {
  if (platform !== 'win32') {
    throw new Error('交互式接管终端仅支持 Windows 宿主环境')
  }
  if (!STRICT_DISTRO_RE.test(distroName)) {
    throw new Error('虚拟空间发行版名称无效，已拒绝打开接管终端')
  }
  const title = `DSH-PX VM ${roleId.slice(0, 20)}`
  return launcher(distroName, title)
}
