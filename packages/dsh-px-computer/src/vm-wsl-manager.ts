import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomic } from '../../shared/atomic-fs'
import type {
  PxRoleVmService,
  RoleVmDropzoneEntry,
  RoleVmDropzoneListing,
  RoleVmExecResult,
  RoleVmHostStatus,
  RoleVmState,
  RoleVmSummary,
  VmSpaceEvent,
  VmSpaceEventKind
} from '../../shared/role-vm-contract'
import { ComputerUseRefusal } from './runtime'
import {
  defaultWslRunner,
  enforceWslIsolationConfig,
  fallbackWslHostStatus,
  listDropzoneFiles,
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_TIMEOUT_MS,
  probeWslHostStatus,
  readDropzoneFile,
  ROLE_ID_PATTERN,
  roleVmDistroName,
  roleVmStorageDir,
  validRoleId,
  writeDropzoneFile,
  type WslCommandRunner
} from './vm-wsl-runner'

export {
  defaultWslRunner,
  roleVmDistroName,
  roleVmStorageDir,
  type WslCommandOptions,
  type WslCommandOutput,
  type WslCommandRunner
} from './vm-wsl-runner'

interface PersistedVmRecord {
  schemaVersion: 1
  roleId: string
  distroName: string
  state: RoleVmState
  autonomousInVm: boolean
  takeoverNote?: string
  updatedAt: string
}

export class RoleVmManager implements PxRoleVmService {
  readonly version = 1 as const
  private readonly listeners = new Set<(event: VmSpaceEvent) => void>()
  private readonly records = new Map<string, PersistedVmRecord>()
  private hostStatusCache?: { value: RoleVmHostStatus; at: number }
  private hostStatusPending?: Promise<RoleVmHostStatus>
  private toolEnabled = false

  setToolEnabled(enabled: boolean): void {
    this.toolEnabled = enabled
  }

  isToolEnabled(): boolean {
    return this.toolEnabled
  }

  constructor(
    private readonly rootDir: string,
    private readonly runner: WslCommandRunner = defaultWslRunner,
    private readonly platform: NodeJS.Platform = process.platform
  ) {
    mkdirSync(rootDir, { recursive: true })
    this.loadExisting()
  }

  private loadExisting(): void {
    if (!existsSync(this.rootDir)) {
      return
    }
    for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue
      }
      const stateFile = join(this.rootDir, entry.name, 'vm-state.json')
      if (!existsSync(stateFile)) {
        continue
      }
      try {
        const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as PersistedVmRecord
        if (parsed?.schemaVersion === 1 && ROLE_ID_PATTERN.test(parsed.roleId ?? '')) {
          this.records.set(parsed.roleId, parsed)
        }
      } catch {
        /* ignore corrupt individual VM metadata; inspect() reports unprovisioned */
      }
    }
  }

  private dirOf(roleId: string): string {
    return roleVmStorageDir(this.rootDir, roleId)
  }

  private snapPath(dir: string): string {
    return join(dir, 'snapshots', 'clean.tar')
  }

  private requireRecord(roleId: string): { valid: string; saved: PersistedVmRecord } {
    const valid = validRoleId(roleId)
    const saved = this.records.get(valid)
    if (!saved) {
      throw new Error('该角色尚未初始化专属虚拟空间')
    }
    return { valid, saved }
  }

  private saveRecord(record: PersistedVmRecord): void {
    const dir = this.dirOf(record.roleId)
    mkdirSync(dir, { recursive: true })
    writeAtomic(join(dir, 'vm-state.json'), JSON.stringify(record, null, 2) + '\n')
    this.records.set(record.roleId, record)
  }

  private emitEvent(roleId: string, kind: VmSpaceEventKind, text: string, fileName?: string): void {
    const event: VmSpaceEvent = {
      eventId: randomUUID(),
      roleId,
      kind,
      text,
      at: new Date().toISOString(),
      ...(fileName ? { fileName } : {})
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        /* listener isolation */
      }
    }
  }

  private toSummary(roleId: string): RoleVmSummary {
    const valid = validRoleId(roleId)
    const dir = this.dirOf(valid)
    const snap = this.snapPath(dir)
    const saved = this.records.get(valid)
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

  cachedHostStatus(): RoleVmHostStatus {
    return this.hostStatusCache?.value ?? fallbackWslHostStatus(this.platform)
  }

  async hostStatus(force = false): Promise<RoleVmHostStatus> {
    if (!force && this.hostStatusCache && Date.now() - this.hostStatusCache.at < 60_000) {
      return this.hostStatusCache.value
    }
    if (!force && this.hostStatusPending) {
      return this.hostStatusPending
    }
    const probe = probeWslHostStatus(this.runner, this.platform)
      .then((result) => {
        this.hostStatusCache = { value: result, at: Date.now() }
        return result
      })
      .finally(() => {
        this.hostStatusPending = undefined
      })
    this.hostStatusPending = probe
    return probe
  }

  list(): RoleVmSummary[] {
    return [...this.records.keys()].sort().map((id) => this.toSummary(id))
  }

  inspect(roleId: string): RoleVmSummary {
    return this.toSummary(roleId)
  }

  private enforceIsolationConfig(distroName: string): Promise<void> {
    return enforceWslIsolationConfig(this.runner, distroName)
  }

  async provision(roleId: string, rootfsArchivePath: string): Promise<RoleVmSummary> {
    const valid = validRoleId(roleId)
    if (!rootfsArchivePath || !existsSync(rootfsArchivePath) || !lstatSync(rootfsArchivePath).isFile()) {
      throw new Error('根镜像压缩包不存在或不是常规文件')
    }
    const dir = this.dirOf(valid)
    const vhdxDir = join(dir, 'vhdx')
    mkdirSync(vhdxDir, { recursive: true })
    mkdirSync(join(dir, 'dropzone', 'inbox'), { recursive: true })
    mkdirSync(join(dir, 'dropzone', 'outbox'), { recursive: true })
    mkdirSync(join(dir, 'snapshots'), { recursive: true })

    const distroName = roleVmDistroName(valid)
    const imported = await this.runner(
      ['--import', distroName, vhdxDir, rootfsArchivePath, '--version', '2'],
      { timeoutMs: MAX_EXEC_TIMEOUT_MS, utf16Output: true }
    )
    if (imported.code !== 0) {
      throw new Error(`导入角色虚拟空间失败：${imported.stderr.trim() || imported.stdout.trim()}`)
    }
    try {
      await this.enforceIsolationConfig(distroName)
    } catch (error) {
      await this.runner(['--unregister', distroName], { timeoutMs: 30_000, utf16Output: true }).catch(
        () => {}
      )
      throw error
    }
    this.saveRecord({
      schemaVersion: 1,
      roleId: valid,
      distroName,
      state: 'stopped',
      autonomousInVm: true,
      updatedAt: new Date().toISOString()
    })
    return this.toSummary(valid)
  }

  async start(roleId: string): Promise<RoleVmSummary> {
    const { valid, saved } = this.requireRecord(roleId)
    if (saved.state === 'taken-over') {
      throw new ComputerUseRefusal('当前虚拟空间处于人工接管状态，请先交还控制权后再启动。')
    }
    const res = await this.runner(['-d', saved.distroName, '--', 'true'], {
      timeoutMs: 15_000
    })
    if (res.code !== 0) {
      throw new Error(`启动角色虚拟空间失败：${res.stderr.trim() || res.stdout.trim()}`)
    }
    const current = this.records.get(valid)
    if (current?.state === 'taken-over') {
      throw new ComputerUseRefusal('用户正在接管此角色的专属虚拟空间，已取消启动切换。')
    }
    this.saveRecord({
      ...saved,
      state: 'running',
      takeoverNote: undefined,
      updatedAt: new Date().toISOString()
    })
    return this.toSummary(valid)
  }

  async stop(roleId: string): Promise<RoleVmSummary> {
    const { valid, saved } = this.requireRecord(roleId)
    const terminated = await this.runner(['--terminate', saved.distroName], {
      timeoutMs: 15_000,
      utf16Output: true
    })
    if (terminated.code !== 0) {
      throw new Error(`停止角色虚拟空间失败：${terminated.stderr.trim() || terminated.stdout.trim()}`)
    }
    this.saveRecord({
      ...saved,
      state: 'stopped',
      takeoverNote: undefined,
      updatedAt: new Date().toISOString()
    })
    return this.toSummary(valid)
  }

  async exec(
    roleId: string,
    command: string,
    options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<RoleVmExecResult> {
    const valid = validRoleId(roleId)
    const saved = this.records.get(valid)
    if (!saved || saved.state === 'unprovisioned') {
      throw new ComputerUseRefusal('该角色尚未配置专属虚拟空间，请先在设置中导入隔离根镜像。')
    }
    if (saved.state === 'taken-over') {
      throw new ComputerUseRefusal('用户正在接管此角色的专属虚拟空间，请等待交还后再继续操作。')
    }
    if (typeof command !== 'string' || !command.trim() || command.length > 8000) {
      throw new Error('虚拟空间命令无效或超过长度限制')
    }
    if (options.cwd !== undefined) {
      if (
        typeof options.cwd !== 'string' ||
        !options.cwd.startsWith('/') ||
        options.cwd.length > 512 ||
        /[\x00-\x1f\x7f]/.test(options.cwd)
      ) {
        throw new Error('虚拟空间工作目录必须是合法的 Linux 绝对路径')
      }
    }
    if (saved.state === 'stopped') {
      await this.start(valid)
    }
    const latest = this.records.get(valid)
    if (!latest || latest.state === 'taken-over') {
      throw new ComputerUseRefusal('用户正在接管此角色的专属虚拟空间，请等待交还后再继续操作。')
    }
    const args: string[] = []
    args.push('-d', latest.distroName)
    if (options.cwd) {
      args.push('--cd', options.cwd)
    }
    args.push('--', 'sh', '-lc', command)
    const out = await this.runner(args, {
      signal: options.signal,
      timeoutMs: options.timeoutMs
    })
    const truncated =
      out.truncated === true ||
      out.stdout.length > MAX_EXEC_OUTPUT_BYTES ||
      out.stderr.length > MAX_EXEC_OUTPUT_BYTES
    return {
      code: out.code,
      stdout: out.stdout.slice(0, MAX_EXEC_OUTPUT_BYTES),
      stderr: out.stderr.slice(0, MAX_EXEC_OUTPUT_BYTES),
      truncated
    }
  }

  requestTakeover(roleId: string, reason: string): RoleVmSummary {
    const { valid, saved } = this.requireRecord(roleId)
    const note = (reason || '等待人工处理登录或验证').slice(0, 500)
    this.saveRecord({
      ...saved,
      state: 'taken-over',
      takeoverNote: note,
      updatedAt: new Date().toISOString()
    })
    this.emitEvent(valid, 'takeover-requested', note)
    return this.toSummary(valid)
  }

  returnControl(roleId: string, note = '人工接管已完成，交还给角色继续处理'): RoleVmSummary {
    const { valid, saved } = this.requireRecord(roleId)
    const cleanNote = note.slice(0, 500)
    this.saveRecord({
      ...saved,
      state: 'running',
      takeoverNote: undefined,
      updatedAt: new Date().toISOString()
    })
    this.emitEvent(valid, 'takeover-returned', cleanNote)
    return this.toSummary(valid)
  }

  dropFile(roleId: string, box: 'inbox' | 'outbox', fileName: string, content: string): RoleVmDropzoneEntry {
    const entry = writeDropzoneFile(this.rootDir, roleId, box, fileName, content)
    if (box === 'inbox') {
      this.emitEvent(
        roleId,
        'dropzone-arrival',
        `新文件已投递至交换区收件箱：${fileName}（${entry.bytes} 字节）`,
        fileName
      )
    }
    return entry
  }

  listDropzone(roleId: string): RoleVmDropzoneListing {
    return listDropzoneFiles(this.rootDir, roleId)
  }

  readDropzone(
    roleId: string,
    box: 'inbox' | 'outbox',
    fileName: string
  ): { name: string; content: string; bytes: number } {
    return readDropzoneFile(this.rootDir, roleId, box, fileName)
  }

  async snapshot(roleId: string): Promise<RoleVmSummary> {
    const { valid, saved } = this.requireRecord(roleId)
    const dir = this.dirOf(valid)
    const snapFile = this.snapPath(dir)
    mkdirSync(join(dir, 'snapshots'), { recursive: true })
    const res = await this.runner(['--export', saved.distroName, snapFile], {
      timeoutMs: MAX_EXEC_TIMEOUT_MS
    })
    if (res.code !== 0) {
      throw new Error(`导出虚拟空间快照失败：${res.stderr.trim() || res.stdout.trim()}`)
    }
    this.saveRecord({ ...saved, updatedAt: new Date().toISOString() })
    return this.toSummary(valid)
  }

  async restoreSnapshot(roleId: string): Promise<RoleVmSummary> {
    const { valid, saved } = this.requireRecord(roleId)
    const dir = this.dirOf(valid)
    const snapFile = this.snapPath(dir)
    if (!existsSync(snapFile)) {
      throw new Error('尚未创建可恢复的虚拟空间快照')
    }
    await this.runner(['--unregister', saved.distroName], { timeoutMs: 30_000 })
    const imported = await this.runner(
      ['--import', saved.distroName, join(dir, 'vhdx'), snapFile, '--version', '2'],
      { timeoutMs: MAX_EXEC_TIMEOUT_MS }
    )
    if (imported.code !== 0) {
      throw new Error(`恢复虚拟空间快照失败：${imported.stderr.trim() || imported.stdout.trim()}`)
    }
    await this.enforceIsolationConfig(saved.distroName)
    this.saveRecord({
      ...saved,
      state: 'stopped',
      takeoverNote: undefined,
      updatedAt: new Date().toISOString()
    })
    return this.toSummary(valid)
  }

  subscribeEvents(listener: (event: VmSpaceEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async dispose(): Promise<void> {
    this.listeners.clear()
  }
}
