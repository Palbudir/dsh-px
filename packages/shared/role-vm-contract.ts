/**
 * Shared contract between dsh-px-computer (WSL2 Role VM host), dsh-px-channels (px-vm-channel),
 * and dsh-px-memory (role environment self-awareness).
 */
export type RoleVmState = 'unprovisioned' | 'stopped' | 'running' | 'taken-over'

export type VmSpaceEventKind = 'dropzone-arrival' | 'takeover-requested' | 'takeover-returned' | 'vm-alert'

export type RoleVmPresetId = 'alpine-3.21-x86_64'

export interface RoleVmPresetInfo {
  id: RoleVmPresetId
  label: string
  version: string
  arch: 'x86_64'
  cached: boolean
  cachePath: string
  sha256: string
}

export interface RoleVmBgJob {
  jobId: string
  roleId: string
  command: string
  startedAt: string
  status: 'running' | 'exited'
  exitCode?: number
}

export interface RoleVmBgOutput extends RoleVmBgJob {
  output: string
  truncated: boolean
}

export interface RoleVmHostStatus {
  platformSupported: boolean
  wslInstalled: boolean
  wslVersion?: string
  detail: string
}

export interface RoleVmSummary {
  roleId: string
  distroName: string
  state: RoleVmState
  storageDir: string
  autonomousInVm: boolean
  takeoverNote?: string
  snapshotAvailable: boolean
  updatedAt: string
}

export interface RoleVmExecResult {
  code: number
  stdout: string
  stderr: string
  truncated: boolean
}

export interface RoleVmDropzoneEntry {
  name: string
  bytes: number
  updatedAt: string
}

export interface RoleVmDropzoneListing {
  inbox: RoleVmDropzoneEntry[]
  outbox: RoleVmDropzoneEntry[]
}

export interface VmSpaceEvent {
  eventId: string
  roleId: string
  kind: VmSpaceEventKind
  text: string
  at: string
  fileName?: string
}

export interface PxRoleVmService {
  readonly version: 1
  isToolEnabled(): boolean
  hostStatus(): Promise<RoleVmHostStatus>
  list(): RoleVmSummary[]
  inspect(roleId: string): RoleVmSummary
  listPresets?(): RoleVmPresetInfo[]
  provision(roleId: string, rootfsArchivePath: string): Promise<RoleVmSummary>
  bootstrapProvision?(roleId: string, presetId?: RoleVmPresetId): Promise<RoleVmSummary>
  start(roleId: string): Promise<RoleVmSummary>
  stop(roleId: string): Promise<RoleVmSummary>
  exec(
    roleId: string,
    command: string,
    options?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<RoleVmExecResult>
  execBackground?(roleId: string, command: string, options?: { cwd?: string }): Promise<RoleVmBgJob>
  listBackground?(roleId: string): Promise<RoleVmBgJob[]>
  readBackground?(roleId: string, jobId: string, tailChars?: number): Promise<RoleVmBgOutput>
  stopBackground?(roleId: string, jobId: string): Promise<RoleVmBgJob>
  requestTakeover(roleId: string, reason: string): RoleVmSummary
  openTakeoverTerminal?(
    roleId: string,
    reason?: string
  ): Promise<{ launched: boolean; summary: RoleVmSummary; detail: string }>
  returnControl(roleId: string, note?: string): RoleVmSummary
  dropFile(roleId: string, box: 'inbox' | 'outbox', fileName: string, content: string): RoleVmDropzoneEntry
  listDropzone(roleId: string): RoleVmDropzoneListing
  readDropzone(
    roleId: string,
    box: 'inbox' | 'outbox',
    fileName: string
  ): { name: string; content: string; bytes: number }
  syncDropzone?(roleId: string): Promise<RoleVmDropzoneListing>
  snapshot(roleId: string): Promise<RoleVmSummary>
  restoreSnapshot(roleId: string): Promise<RoleVmSummary>
  subscribeEvents(listener: (event: VmSpaceEvent) => void): () => void
}

const SAFE_DROPZONE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

export function isValidDropzoneBox(box: unknown): box is 'inbox' | 'outbox' {
  return box === 'inbox' || box === 'outbox'
}

export function isValidDropzoneFileName(name: string): boolean {
  return (
    typeof name === 'string' &&
    SAFE_DROPZONE_NAME.test(name) &&
    !WINDOWS_RESERVED_NAME.test(name) &&
    !name.includes('..') &&
    !name.includes('/') &&
    !name.includes('\\')
  )
}
