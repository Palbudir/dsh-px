import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomic } from '../../shared/atomic-fs'
import {
  isValidDropzoneBox,
  isValidDropzoneFileName,
  type RoleVmDropzoneEntry,
  type RoleVmDropzoneListing,
  type RoleVmHostStatus
} from '../../shared/role-vm-contract'

export interface WslCommandOptions {
  input?: Buffer
  signal?: AbortSignal
  timeoutMs?: number
  utf16Output?: boolean
  maxCaptureBytes?: number
}

export interface WslCommandOutput {
  code: number
  stdout: string
  stderr: string
  truncated?: boolean
}

export type WslCommandRunner = (args: string[], options?: WslCommandOptions) => Promise<WslCommandOutput>

export const ROLE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/
export const MAX_EXEC_OUTPUT_BYTES = 64 * 1024
export const MAX_STREAM_CAPTURE_BYTES = MAX_EXEC_OUTPUT_BYTES * 2 + 1024
export const MAX_DROPZONE_BYTES = 4 * 1024 * 1024
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000
export const MAX_EXEC_TIMEOUT_MS = 120_000

export const ISOLATED_WSL_CONF =
  '[automount]\nenabled = false\n[interop]\nenabled = false\nappendWindowsPath = false\n'

function looksLikeUtf16Le(buf: Buffer): boolean {
  if (buf.length < 2) {
    return false
  }
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    return true
  }
  if (buf.length % 2 !== 0) {
    return false
  }
  const sample = Math.min(buf.length, 64)
  let oddZeros = 0
  let pairs = 0
  for (let i = 0; i + 1 < sample; i += 2) {
    pairs++
    if (buf[i + 1] === 0) {
      oddZeros++
    }
  }
  return pairs > 0 && oddZeros / pairs >= 0.5
}

export function decodeWslBuffer(buf: Buffer, allowUtf16 = false): string {
  if ((buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) || (allowUtf16 && looksLikeUtf16Le(buf))) {
    return buf.toString('utf16le').replace(/^\uFEFF/, '')
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '')
}

export function defaultWslRunner(args: string[], options: WslCommandOptions = {}): Promise<WslCommandOutput> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error('虚拟空间命令已取消'))
      return
    }
    const child = spawn('wsl.exe', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let streamTruncated = false
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const killChild = () => {
      try {
        child.kill()
      } catch {
        /* process may already have exited */
      }
    }
    const onAbort = () => {
      killChild()
      finish(() => reject(options.signal?.reason ?? new Error('虚拟空间命令已取消')))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timeoutMs = Math.min(
      Math.max(1000, options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS),
      MAX_EXEC_TIMEOUT_MS
    )
    const timer = setTimeout(() => {
      killChild()
      finish(() => reject(new Error(`虚拟空间命令执行超时（${timeoutMs}ms）`)))
    }, timeoutMs)
    timer.unref()

    const captureLimit = Math.max(
      MAX_STREAM_CAPTURE_BYTES,
      options.maxCaptureBytes ?? MAX_STREAM_CAPTURE_BYTES
    )
    const capture = (chunks: Buffer[], current: number, chunk: Buffer): number => {
      if (current >= captureLimit) {
        streamTruncated = true
        return current
      }
      const remaining = captureLimit - current
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining))
        streamTruncated = true
        return captureLimit
      }
      chunks.push(chunk)
      return current + chunk.length
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes = capture(stdoutChunks, stdoutBytes, chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes = capture(stderrChunks, stderrBytes, chunk)
    })
    child.stdin.on('error', () => {
      /* ignore EPIPE when child exits before consuming stdin */
    })
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => {
      const allowUtf16 = options.utf16Output === true
      finish(() =>
        resolve({
          code: code ?? 1,
          stdout: decodeWslBuffer(Buffer.concat(stdoutChunks), allowUtf16),
          stderr: decodeWslBuffer(Buffer.concat(stderrChunks), allowUtf16),
          truncated: streamTruncated
        })
      )
    })
    if (options.input) {
      child.stdin.write(options.input)
    }
    child.stdin.end()
  })
}

export function validRoleId(roleId: string): string {
  if (typeof roleId !== 'string' || !ROLE_ID_PATTERN.test(roleId)) {
    throw new Error('角色标识无效')
  }
  return roleId
}

export function roleVmDistroName(roleId: string): string {
  const digest = createHash('sha256').update(validRoleId(roleId)).digest('hex').slice(0, 12)
  return `px-vm-${digest}`
}

export function roleVmStorageDir(rootDir: string, roleId: string): string {
  const digest = createHash('sha256').update(validRoleId(roleId)).digest('hex').slice(0, 16)
  return join(rootDir, digest)
}

function assertNotSymlink(targetPath: string, message: string): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(message)
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return
    }
    throw error
  }
}

function resolveDropzonePath(
  rootDir: string,
  roleId: string,
  box: 'inbox' | 'outbox',
  fileName?: string,
  createDir = false
): string {
  if (!isValidDropzoneBox(box)) {
    throw new Error('交换区目录无效（仅允许 inbox 或 outbox）')
  }
  const baseDir = roleVmStorageDir(rootDir, validRoleId(roleId))
  const dropzoneRoot = join(baseDir, 'dropzone')
  const dir = join(dropzoneRoot, box)
  assertNotSymlink(baseDir, '交换区路径禁止符号链接')
  assertNotSymlink(dropzoneRoot, '交换区路径禁止符号链接')
  assertNotSymlink(dir, '交换区路径禁止符号链接')
  if (createDir) {
    mkdirSync(dir, { recursive: true })
  }
  if (fileName === undefined) {
    return dir
  }
  if (!isValidDropzoneFileName(fileName)) {
    throw new Error('交换区文件名无效（仅允许单层常规文件名）')
  }
  const full = join(dir, fileName)
  assertNotSymlink(full, '交换区禁止读取或写入符号链接')
  return full
}

export function writeDropzoneFile(
  rootDir: string,
  roleId: string,
  box: 'inbox' | 'outbox',
  fileName: string,
  content: string
): RoleVmDropzoneEntry {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_DROPZONE_BYTES) {
    throw new Error('交换区文件超过 4 MB 限制')
  }
  const target = resolveDropzonePath(rootDir, roleId, box, fileName, true)
  writeAtomic(target, content)
  const stat = statSync(target)
  return { name: fileName, bytes: stat.size, updatedAt: stat.mtime.toISOString() }
}

export function listDropzoneFiles(rootDir: string, roleId: string): RoleVmDropzoneListing {
  const scan = (box: 'inbox' | 'outbox'): RoleVmDropzoneEntry[] => {
    const dir = resolveDropzonePath(rootDir, roleId, box, undefined, false)
    if (!existsSync(dir)) {
      return []
    }
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isValidDropzoneFileName(entry.name))
      .map((entry) => {
        const st = statSync(join(dir, entry.name))
        return { name: entry.name, bytes: st.size, updatedAt: st.mtime.toISOString() }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }
  return { inbox: scan('inbox'), outbox: scan('outbox') }
}

export function readDropzoneFile(
  rootDir: string,
  roleId: string,
  box: 'inbox' | 'outbox',
  fileName: string
): { name: string; content: string; bytes: number } {
  const target = resolveDropzonePath(rootDir, roleId, box, fileName, false)
  if (!existsSync(target)) {
    throw new Error(`交换区文件不存在：${fileName}`)
  }
  const st = lstatSync(target)
  if (!st.isFile()) {
    throw new Error('交换区目标不是常规文件')
  }
  if (st.size > MAX_DROPZONE_BYTES) {
    throw new Error('交换区文件超过读取大小限制')
  }
  return { name: fileName, content: readFileSync(target, 'utf8'), bytes: st.size }
}

export function fallbackWslHostStatus(platform: NodeJS.Platform): RoleVmHostStatus {
  if (platform !== 'win32') {
    return {
      platformSupported: false,
      wslInstalled: false,
      detail: '角色专属虚拟空间（WSL2）仅支持 Windows 宿主'
    }
  }
  return {
    platformSupported: true,
    wslInstalled: false,
    detail: '尚未完成 WSL2 宿主检测'
  }
}

export async function enforceWslIsolationConfig(runner: WslCommandRunner, distroName: string): Promise<void> {
  const res = await runner(
    ['-d', distroName, '-u', 'root', '--', 'sh', '-lc', 'rm -f /etc/wsl.conf && cat > /etc/wsl.conf'],
    {
      input: Buffer.from(ISOLATED_WSL_CONF, 'utf8'),
      timeoutMs: 15_000
    }
  )
  if (res.code !== 0) {
    throw new Error(`写入虚拟空间隔离配置失败：${res.stderr.trim() || res.stdout.trim()}`)
  }
  const terminated = await runner(['--terminate', distroName], {
    timeoutMs: 15_000,
    utf16Output: true
  })
  if (terminated.code !== 0) {
    throw new Error(`重载虚拟空间隔离配置失败：${terminated.stderr.trim() || terminated.stdout.trim()}`)
  }
}

export async function probeWslHostStatus(
  runner: WslCommandRunner,
  platform: NodeJS.Platform
): Promise<RoleVmHostStatus> {
  if (platform !== 'win32') {
    return {
      platformSupported: false,
      wslInstalled: false,
      detail: '角色专属虚拟空间（WSL2）仅支持 Windows 宿主'
    }
  }
  try {
    const res = await runner(['--version'], {
      timeoutMs: 8000,
      utf16Output: true
    })
    const firstLine = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
    if (res.code === 0) {
      return {
        platformSupported: true,
        wslInstalled: true,
        wslVersion: firstLine ?? 'WSL 2',
        detail: 'WSL2 虚拟化宿主已就绪，可按角色导入隔离根镜像'
      }
    }
    return {
      platformSupported: true,
      wslInstalled: false,
      detail: res.stderr.trim() || 'WSL2 尚未就绪'
    }
  } catch (error: unknown) {
    return {
      platformSupported: true,
      wslInstalled: false,
      detail: error instanceof Error ? error.message : '无法探测 WSL2 运行时'
    }
  }
}
