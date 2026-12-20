import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type {
  PxRoleVmService,
  RoleVmBgJob,
  RoleVmBgOutput,
  RoleVmDropzoneEntry,
  RoleVmDropzoneListing,
  RoleVmExecResult,
  RoleVmHostStatus,
  RoleVmPresetId,
  RoleVmPresetInfo,
  RoleVmSummary,
  VmSpaceEvent,
  VmSpaceEventKind
} from '../../shared/role-vm-contract'
import { ComputerUseRefusal } from './runtime'
import { RoleVmBackgroundJobs } from './vm-background-jobs'
import { RoleVmDropzoneSync } from './vm-dropzone-sync'
import {
  ensureRootfsPreset,
  listRoleVmPresets,
  seedAlpineGuestBaseline,
  type RootfsFetcher
} from './vm-rootfs-bootstrap'
import { launchTakeoverTerminal, type TakeoverTerminalLauncher } from './vm-takeover-terminal'
import {
  defaultWslRunner,
  fallbackWslHostStatus,
  listDropzoneFiles,
  MAX_EXEC_OUTPUT_BYTES,
  probeWslHostStatus,
  readDropzoneFile,
  roleVmStorageDir,
  validRoleId,
  writeDropzoneFile,
  type WslCommandRunner
} from './vm-wsl-runner'
import {
  buildRoleVmSummary,
  exportVmSnapshot,
  importVmSnapshot,
  loadPersistedVmRecords,
  persistVmRecord,
  provisionVmDistro,
  type PersistedVmRecord
} from './vm-wsl-state'

export {
  defaultWslRunner,
  roleVmDistroName,
  roleVmStorageDir,
  type WslCommandOptions,
  type WslCommandOutput,
  type WslCommandRunner
} from './vm-wsl-runner'

export interface RoleVmManagerOptions {
  fetcher?: RootfsFetcher
  terminalLauncher?: TakeoverTerminalLauncher
}

export class RoleVmManager implements PxRoleVmService {
  readonly version = 1 as const
  private readonly listeners = new Set<(event: VmSpaceEvent) => void>()
  private readonly records: Map<string, PersistedVmRecord>
  private readonly bgJobs: RoleVmBackgroundJobs
  private readonly dropzoneSync: RoleVmDropzoneSync
  private hostStatusCache?: { value: RoleVmHostStatus; at: number }
  private hostStatusPending?: Promise<RoleVmHostStatus>
  private toolEnabled = false

  constructor(
    private readonly rootDir: string,
    private readonly runner: WslCommandRunner = defaultWslRunner,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly options: RoleVmManagerOptions = {}
  ) {
    mkdirSync(rootDir, { recursive: true })
    this.bgJobs = new RoleVmBackgroundJobs(this.runner)
    this.dropzoneSync = new RoleVmDropzoneSync(this.rootDir, this.runner)
    this.records = loadPersistedVmRecords(rootDir)
  }

  setToolEnabled(enabled: boolean): void {
    this.toolEnabled = enabled
  }

  isToolEnabled(): boolean {
    return this.toolEnabled
  }

  private requireRecord(roleId: string): { valid: string; saved: PersistedVmRecord } {
    const valid = validRoleId(roleId)
    const saved = this.records.get(valid)
    if (!saved) {
      throw new Error('该角色尚未初始化专属虚拟空间')
    }
    return { valid, saved }
  }

  private async ensureRunnable(roleId: string): Promise<PersistedVmRecord> {
    const valid = validRoleId(roleId)
    const saved = this.records.get(valid)
    if (!saved || saved.state === 'unprovisioned') {
      throw new ComputerUseRefusal('该角色尚未配置专属虚拟空间，请先一键初始化 Alpine 轻量环境或导入根镜像。')
    }
    if (saved.state === 'taken-over') {
      throw new ComputerUseRefusal('用户正在接管此角色的专属虚拟空间，请等待交还后再继续操作。')
    }
    if (saved.state === 'stopped') {
      await this.start(valid)
    }
    const latest = this.records.get(valid)
    if (!latest || latest.state === 'taken-over') {
      throw new ComputerUseRefusal('用户正在接管此角色的专属虚拟空间，请等待交还后再继续操作。')
    }
    return latest
  }

  private saveRecord(record: PersistedVmRecord): void {
    persistVmRecord(this.rootDir, record)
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
    return buildRoleVmSummary(this.rootDir, this.records, roleId)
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

  listPresets(): RoleVmPresetInfo[] {
    return listRoleVmPresets(this.rootDir)
  }

  async provision(roleId: string, rootfsArchivePath: string): Promise<RoleVmSummary> {
    const valid = validRoleId(roleId)
    const distroName = await provisionVmDistro(this.runner, this.rootDir, valid, rootfsArchivePath)
    this.dropzoneSync.resetRole(valid)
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

  async bootstrapProvision(roleId: string, presetId?: RoleVmPresetId): Promise<RoleVmSummary> {
    const valid = validRoleId(roleId)
    const archivePath = await ensureRootfsPreset(this.rootDir, presetId, this.options.fetcher)
    const summary = await this.provision(valid, archivePath)
    await seedAlpineGuestBaseline(this.runner, summary.distroName, valid).catch(() => {})
    return summary
  }

  async start(roleId: string): Promise<RoleVmSummary> {
    const { valid, saved } = this.requireRecord(roleId)
    if (saved.state === 'taken-over') {
      throw new ComputerUseRefusal('当前虚拟空间处于人工接管状态，请先交还控制权后再启动。')
    }
    const res = await this.runner(['-d', saved.distroName, '--', 'true'], { timeoutMs: 15_000 })
    if (res.code !== 0) {
      throw new Error(`启动角色虚拟空间失败：${res.stderr.trim() || res.stdout.trim()}`)
    }
    if (this.records.get(valid)?.state === 'taken-over') {
      throw new ComputerUseRefusal('用户正在接管此角色的专属虚拟空间，已取消启动切换。')
    }
    await this.dropzoneSync.pushInbox(valid, saved.distroName).catch(() => {})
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
    await this.bgJobs.stopAllForRole(valid)
    this.dropzoneSync.resetRole(valid)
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
    const latest = await this.ensureRunnable(roleId)
    if (typeof command !== 'string' || !command.trim() || command.length > 8000) {
      throw new Error('虚拟空间命令无效或超过长度限制')
    }
    if (
      options.cwd !== undefined &&
      (typeof options.cwd !== 'string' ||
        !options.cwd.startsWith('/') ||
        options.cwd.length > 512 ||
        /[\x00-\x1f\x7f]/.test(options.cwd))
    ) {
      throw new Error('虚拟空间工作目录必须是合法的 Linux 绝对路径')
    }
    await this.dropzoneSync.pushInbox(latest.roleId, latest.distroName)
    const args = [
      '-d',
      latest.distroName,
      ...(options.cwd ? ['--cd', options.cwd] : []),
      '--',
      'sh',
      '-lc',
      command
    ]
    const out = await this.runner(args, { signal: options.signal, timeoutMs: options.timeoutMs })
    await this.pullGuestOutboxAndNotify(latest.roleId, latest.distroName).catch(() => {})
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

  async execBackground(roleId: string, command: string, options?: { cwd?: string }): Promise<RoleVmBgJob> {
    const latest = await this.ensureRunnable(roleId)
    await this.dropzoneSync.pushInbox(latest.roleId, latest.distroName)
    return this.bgJobs.execBackground(latest.distroName, latest.roleId, command, options)
  }

  async listBackground(roleId: string): Promise<RoleVmBgJob[]> {
    return this.bgJobs.listBackground(this.requireRecord(roleId).valid)
  }

  async readBackground(roleId: string, jobId: string, tailChars?: number): Promise<RoleVmBgOutput> {
    return this.bgJobs.readBackground(this.requireRecord(roleId).valid, jobId, tailChars)
  }

  async stopBackground(roleId: string, jobId: string): Promise<RoleVmBgJob> {
    return this.bgJobs.stopBackground(this.requireRecord(roleId).valid, jobId)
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
    void this.bgJobs.stopAllForRole(valid)
    this.emitEvent(valid, 'takeover-requested', note)
    return this.toSummary(valid)
  }

  async openTakeoverTerminal(
    roleId: string,
    reason?: string
  ): Promise<{ launched: boolean; summary: RoleVmSummary; detail: string }> {
    if (this.platform !== 'win32') {
      throw new Error('交互式接管终端仅支持 Windows 宿主环境')
    }
    const { valid, saved } = this.requireRecord(roleId)
    const summary =
      saved.state === 'taken-over'
        ? this.toSummary(valid)
        : this.requestTakeover(valid, reason?.trim() || '用户打开交互式接管终端')
    await this.dropzoneSync.pushInbox(valid, summary.distroName).catch(() => {})
    const res = await launchTakeoverTerminal(
      summary.distroName,
      valid,
      this.platform,
      this.options.terminalLauncher
    )
    return { launched: res.launched, summary, detail: res.detail }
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

  private async pullGuestOutboxAndNotify(roleId: string, distroName: string): Promise<void> {
    const arrived = await this.dropzoneSync.pullOutbox(roleId, distroName)
    for (const entry of arrived) {
      this.emitEvent(
        roleId,
        'dropzone-arrival',
        `虚拟空间发件箱收到产出文件：${entry.name}（${entry.bytes} 字节）`,
        entry.name
      )
    }
  }

  dropFile(roleId: string, box: 'inbox' | 'outbox', fileName: string, content: string): RoleVmDropzoneEntry {
    const valid = validRoleId(roleId)
    const entry = writeDropzoneFile(this.rootDir, valid, box, fileName, content)
    if (box === 'inbox') {
      this.emitEvent(
        valid,
        'dropzone-arrival',
        `新文件已投递至交换区收件箱：${fileName}（${entry.bytes} 字节）`,
        fileName
      )
      const saved = this.records.get(valid)
      if (saved && (saved.state === 'running' || saved.state === 'taken-over')) {
        void this.dropzoneSync.pushInbox(valid, saved.distroName).catch(() => {})
      }
    }
    return entry
  }

  async syncDropzone(roleId: string): Promise<RoleVmDropzoneListing> {
    const valid = validRoleId(roleId)
    const saved = this.records.get(valid)
    if (saved && (saved.state === 'running' || saved.state === 'taken-over')) {
      await this.dropzoneSync.pushInbox(valid, saved.distroName)
      await this.pullGuestOutboxAndNotify(valid, saved.distroName)
    }
    return listDropzoneFiles(this.rootDir, valid)
  }

  listDropzone(roleId: string): RoleVmDropzoneListing {
    return listDropzoneFiles(this.rootDir, roleId)
  }

  readDropzone(roleId: string, box: 'inbox' | 'outbox', fileName: string) {
    return readDropzoneFile(this.rootDir, roleId, box, fileName)
  }

  async snapshot(roleId: string): Promise<RoleVmSummary> {
    const { valid, saved } = this.requireRecord(roleId)
    await exportVmSnapshot(this.runner, roleVmStorageDir(this.rootDir, valid), saved.distroName)
    this.saveRecord({ ...saved, updatedAt: new Date().toISOString() })
    return this.toSummary(valid)
  }

  async restoreSnapshot(roleId: string): Promise<RoleVmSummary> {
    const { valid, saved } = this.requireRecord(roleId)
    await this.bgJobs.stopAllForRole(valid)
    this.dropzoneSync.resetRole(valid)
    await importVmSnapshot(this.runner, roleVmStorageDir(this.rootDir, valid), saved.distroName)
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
    await this.bgJobs.stopAll()
    this.dropzoneSync.clearAll()
    this.listeners.clear()
  }
}
