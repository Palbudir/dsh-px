import { createHash, randomUUID } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import type { RoleVmPresetId, RoleVmPresetInfo } from '../../shared/role-vm-contract'
import type { WslCommandRunner } from './vm-wsl-runner'

export interface RootfsPresetSpec {
  id: RoleVmPresetId
  label: string
  version: string
  arch: 'x86_64'
  url: string
  sha256: string
  fileName: string
}

export const ALPINE_3_21_PRESET: RootfsPresetSpec = {
  id: 'alpine-3.21-x86_64',
  label: 'Alpine Linux 3.21.3 轻量环境 (x86_64, ~3.5 MB)',
  version: '3.21.3',
  arch: 'x86_64',
  url: 'https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-minirootfs-3.21.3-x86_64.tar.gz',
  sha256: '1a694899e406ce55d32334c47ac0b2efb6c06d7e878102d1840892ad44cd5239',
  fileName: 'alpine-minirootfs-3.21.3-x86_64.tar.gz'
}

export const ROLE_VM_PRESETS: readonly RootfsPresetSpec[] = [ALPINE_3_21_PRESET]
export const MAX_ROOTFS_BYTES = 64 * 1024 * 1024

export type RootfsFetcher = (url: string) => Promise<Uint8Array | AsyncIterable<Uint8Array>>

const inFlightDownloads = new Map<string, Promise<string>>()

export function resolvePreset(presetId?: string): RootfsPresetSpec {
  const id = presetId ?? ALPINE_3_21_PRESET.id
  const spec = ROLE_VM_PRESETS.find((item) => item.id === id)
  if (!spec) {
    throw new Error(`未知的虚拟空间预置镜像：${String(id)}`)
  }
  return spec
}

export function presetCachePath(rootDir: string, spec: RootfsPresetSpec): string {
  return join(rootDir, '_cache', spec.fileName)
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

export function listRoleVmPresets(rootDir: string): RoleVmPresetInfo[] {
  return ROLE_VM_PRESETS.map((spec) => {
    const cachePath = presetCachePath(rootDir, spec)
    let cached = false
    try {
      if (existsSync(cachePath)) {
        const st = lstatSync(cachePath)
        cached = st.isFile() && st.size <= MAX_ROOTFS_BYTES && sha256File(cachePath) === spec.sha256
      }
    } catch {
      cached = false
    }
    return {
      id: spec.id,
      label: spec.label,
      version: spec.version,
      arch: spec.arch,
      cached,
      cachePath,
      sha256: spec.sha256
    }
  })
}

async function defaultRootfsFetcher(url: string): Promise<AsyncIterable<Uint8Array>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!res.ok || !res.body) {
    throw new Error(`下载根镜像失败（HTTP ${res.status}）`)
  }
  return res.body as unknown as AsyncIterable<Uint8Array>
}

async function writeChunk(stream: ReturnType<typeof createWriteStream>, chunk: Uint8Array): Promise<void> {
  if (stream.write(chunk)) {
    return
  }
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const cleanup = () => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
  })
}

async function closeStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject)
    stream.end(() => resolve())
  })
}

async function downloadAndVerify(
  cacheDir: string,
  targetPath: string,
  spec: RootfsPresetSpec,
  fetcher: RootfsFetcher
): Promise<string> {
  mkdirSync(cacheDir, { recursive: true })
  const partPath = join(cacheDir, `${spec.fileName}.part-${randomUUID()}`)
  const hash = createHash('sha256')
  const stream = createWriteStream(partPath, { flags: 'wx' })
  let totalBytes = 0
  try {
    const source = await fetcher(spec.url)
    if (source instanceof Uint8Array) {
      totalBytes += source.byteLength
      if (totalBytes > MAX_ROOTFS_BYTES) {
        throw new Error('根镜像体积超过 64 MB 限制，已中止下载')
      }
      hash.update(source)
      await writeChunk(stream, source)
    } else {
      for await (const raw of source) {
        const chunk = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
        totalBytes += chunk.byteLength
        if (totalBytes > MAX_ROOTFS_BYTES) {
          throw new Error('根镜像体积超过 64 MB 限制，已中止下载')
        }
        hash.update(chunk)
        await writeChunk(stream, chunk)
      }
    }
    await closeStream(stream)
    const digest = hash.digest('hex')
    if (digest !== spec.sha256) {
      throw new Error(
        `根镜像 SHA-256 校验不匹配（期望 ${spec.sha256.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…）`
      )
    }
    renameSync(partPath, targetPath)
    return targetPath
  } catch (error) {
    try {
      stream.destroy()
    } catch {
      /* ignore stream teardown errors */
    }
    try {
      if (existsSync(partPath)) {
        unlinkSync(partPath)
      }
    } catch {
      /* ignore cleanup errors */
    }
    throw error
  }
}

export async function ensureRootfsPreset(
  rootDir: string,
  presetId?: RoleVmPresetId,
  fetcher: RootfsFetcher = defaultRootfsFetcher
): Promise<string> {
  const spec = resolvePreset(presetId)
  const cacheDir = join(rootDir, '_cache')
  const targetPath = presetCachePath(rootDir, spec)
  if (existsSync(targetPath)) {
    try {
      const st = lstatSync(targetPath)
      if (st.isFile() && st.size <= MAX_ROOTFS_BYTES && sha256File(targetPath) === spec.sha256) {
        return targetPath
      }
      unlinkSync(targetPath)
    } catch {
      try {
        unlinkSync(targetPath)
      } catch {
        /* proceed to fresh download */
      }
    }
  }
  const key = `${rootDir}::${spec.id}`
  const pending = inFlightDownloads.get(key)
  if (pending) {
    return pending
  }
  const run = downloadAndVerify(cacheDir, targetPath, spec, fetcher).finally(() => {
    inFlightDownloads.delete(key)
  })
  inFlightDownloads.set(key, run)
  return run
}

export async function seedAlpineGuestBaseline(
  runner: WslCommandRunner,
  distroName: string,
  roleId: string
): Promise<void> {
  const safeRole = roleId.replace(/[^A-Za-z0-9_.:-]/g, '_')
  const script = [
    'mkdir -p /root/dropzone/inbox /root/dropzone/outbox /etc/profile.d',
    'if [ ! -s /etc/resolv.conf ]; then printf "nameserver 223.5.5.5\\nnameserver 1.1.1.1\\n" > /etc/resolv.conf; fi',
    `printf 'export DSH_PX_ROLE_ID="%s"\\nexport DSH_PX_VM_DISTRO="%s"\\n' "${safeRole}" "${distroName}" > /etc/profile.d/px-role.sh`
  ].join(' && ')
  await runner(['-d', distroName, '--', 'sh', '-lc', script], { timeoutMs: 20_000 })
}
