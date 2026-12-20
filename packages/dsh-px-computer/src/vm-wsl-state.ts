import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomic } from '../../shared/atomic-fs'
import type { RoleVmState, RoleVmSummary } from '../../shared/role-vm-contract'
import {
  enforceWslIsolationConfig,
  MAX_EXEC_TIMEOUT_MS,
  ROLE_ID_PATTERN,
  roleVmDistroName,
  roleVmStorageDir,
  validRoleId,
  type WslCommandRunner
} from './vm-wsl-runner'

export interface PersistedVmRecord {
  schemaVersion: 1
  roleId: string
  distroName: string
  state: RoleVmState
  autonomousInVm: boolean
  takeoverNote?: string
  updatedAt: string
}

export function snapPathForDir(dir: string): string {
  return join(dir, 'snapshots', 'clean.tar')
}

export function loadPersistedVmRecords(rootDir: string): Map<string, PersistedVmRecord> {
  const records = new Map<string, PersistedVmRecord>()
  if (!existsSync(rootDir)) {
    return records
  }
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '_cache') {
      continue
    }
    const stateFile = join(rootDir, entry.name, 'vm-state.json')
    if (!existsSync(stateFile)) {
      continue
    }
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as PersistedVmRecord
      if (parsed?.schemaVersion === 1 && ROLE_ID_PATTERN.test(parsed.roleId ?? '')) {
        records.set(parsed.roleId, parsed)
      }
    } catch {
      /* ignore corrupt individual VM metadata; inspect() reports unprovisioned */
    }
  }
  return records
}

export function persistVmRecord(rootDir: string, record: PersistedVmRecord): void {
  const dir = roleVmStorageDir(rootDir, record.roleId)
  mkdirSync(dir, { recursive: true })
  writeAtomic(join(dir, 'vm-state.json'), JSON.stringify(record, null, 2) + '\n')
}

export function buildRoleVmSummary(
  rootDir: string,
  records: ReadonlyMap<string, PersistedVmRecord>,
  roleId: string
): RoleVmSummary {
  const valid = validRoleId(roleId)
  const dir = roleVmStorageDir(rootDir, valid)
  const snap = snapPathForDir(dir)
  const saved = records.get(valid)
  if (!saved) {
    return {
      roleId: valid,
      distroName: roleVmDistroName(valid),
      state: 'unprovisioned',
      storageDir: dir,
      autonomousInVm: true,
      snapshotAvailable: existsSync(snap),
      updatedAt: new Date(0).toISOString()
    }
  }
  return {
    roleId: saved.roleId,
    distroName: saved.distroName,
    state: saved.state,
    storageDir: dir,
    autonomousInVm: saved.autonomousInVm,
    takeoverNote: saved.takeoverNote,
    snapshotAvailable: existsSync(snap),
    updatedAt: saved.updatedAt
  }
}

export async function exportVmSnapshot(
  runner: WslCommandRunner,
  dir: string,
  distroName: string
): Promise<void> {
  const snapFile = snapPathForDir(dir)
  mkdirSync(join(dir, 'snapshots'), { recursive: true })
  const res = await runner(['--export', distroName, snapFile], { timeoutMs: MAX_EXEC_TIMEOUT_MS })
  if (res.code !== 0) {
    throw new Error(`导出虚拟空间快照失败：${res.stderr.trim() || res.stdout.trim()}`)
  }
}

export async function provisionVmDistro(
  runner: WslCommandRunner,
  rootDir: string,
  roleId: string,
  rootfsArchivePath: string
): Promise<string> {
  if (!rootfsArchivePath || !existsSync(rootfsArchivePath) || !lstatSync(rootfsArchivePath).isFile()) {
    throw new Error('根镜像压缩包不存在或不是常规文件')
  }
  const dir = roleVmStorageDir(rootDir, roleId)
  const vhdxDir = join(dir, 'vhdx')
  mkdirSync(vhdxDir, { recursive: true })
  mkdirSync(join(dir, 'dropzone', 'inbox'), { recursive: true })
  mkdirSync(join(dir, 'dropzone', 'outbox'), { recursive: true })
  mkdirSync(join(dir, 'snapshots'), { recursive: true })
  const distroName = roleVmDistroName(roleId)
  const imported = await runner(['--import', distroName, vhdxDir, rootfsArchivePath, '--version', '2'], {
    timeoutMs: MAX_EXEC_TIMEOUT_MS,
    utf16Output: true
  })
  if (imported.code !== 0) {
    throw new Error(`导入角色虚拟空间失败：${imported.stderr.trim() || imported.stdout.trim()}`)
  }
  try {
    await enforceWslIsolationConfig(runner, distroName)
  } catch (error) {
    await runner(['--unregister', distroName], { timeoutMs: 30_000, utf16Output: true }).catch(() => {})
    throw error
  }
  return distroName
}

export async function importVmSnapshot(
  runner: WslCommandRunner,
  dir: string,
  distroName: string
): Promise<void> {
  const snapFile = snapPathForDir(dir)
  if (!existsSync(snapFile)) {
    throw new Error('尚未创建可恢复的虚拟空间快照')
  }
  await runner(['--unregister', distroName], { timeoutMs: 30_000 })
  const imported = await runner(['--import', distroName, join(dir, 'vhdx'), snapFile, '--version', '2'], {
    timeoutMs: MAX_EXEC_TIMEOUT_MS
  })
  if (imported.code !== 0) {
    throw new Error(`恢复虚拟空间快照失败：${imported.stderr.trim() || imported.stdout.trim()}`)
  }
  await enforceWslIsolationConfig(runner, distroName)
}
