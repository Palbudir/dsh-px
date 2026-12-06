import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RoleExpression } from '../../../shared/role-expression'
import type { RoleResources } from './role-resources-schema'
import { audienceOf, sameConversationAudience, type SessionChannel } from '../../../shared/subject-context'

export type { SessionChannel } from '../../../shared/subject-context'

export interface MemoryProvenance {
  actor: 'human' | 'model' | 'unknown'
  sessionId: string
  events: Array<{ sessionId: string; seq: number; eventHash: string; kind: string; time: number | null }>
}

export interface MemoryEntry {
  id: string
  text: string
  project: string | null
  updatedAt: string
  entryRevision?: number
  provenance?: MemoryProvenance
  previous?: { entryRevision: number; updatedAt: string; provenance?: MemoryProvenance }
  /** Earliest retained source anchor; later manual edits must not erase the original event links. */
  origin?: { entryRevision: number; updatedAt: string; provenance?: MemoryProvenance }
  /** Retained lineage when created via single-step atomic `replacesId` superseding. */
  supersedes?: { id: string; entryRevision: number; updatedAt: string; provenance?: MemoryProvenance }
  /** Read projection only; never trusted from action payloads. */
  feedback?: { confirmed: boolean; disputed: boolean; strength: number; count: number; entries?: unknown[] }
  current?: boolean
}

export interface RoleVersion {
  revision: number
  name: string
  instructions: string
  /** Explicitly public style; unlike instructions, this can be reused by group-audience sessions. */
  expression?: RoleExpression
}

export interface Role extends RoleVersion {
  id: string
  /** Resource revocation is live and independent of the adopted expression revision. */
  resources?: RoleResources
  memoryEnabled: boolean
  memories: MemoryEntry[]
  versions: RoleVersion[]
  archived?: boolean
}

export interface Handoff {
  sessionId: string
  throughSeq: number
  summary: string
  createdAt: string
}

export interface SessionCreation {
  kind: 'hub' | 'continuation'
  cwd: string
  workspaceId?: string
  agentPreset?: string
  complete: boolean
}

export interface SessionBinding {
  roleId: string
  roleRevision: number
  locked: boolean
  createdAt: string
  handoff?: Handoff
  pending?: boolean
  createdFrom?: string
  /** Native workspace chosen by a new role-hub session; retained for idempotent retries. */
  creationWorkspaceId?: string
  /** Explicit creation acknowledgement is independent of runtime identity locking/pending state. */
  creation?: SessionCreation
  /** Internal analysis remains auditable in native storage, outside conversational recall. */
  purpose?: 'experience'
  channel?: SessionChannel
}

export const publicSession = (binding?: Pick<SessionBinding, 'channel'>): boolean =>
  audienceOf(binding).kind === 'conversation'

export function samePublicConversation(
  a?: Pick<SessionBinding, 'channel'>,
  b?: Pick<SessionBinding, 'channel'>
): boolean {
  return sameConversationAudience(a, b)
}

/** Reserved PX task ids remain excluded from recall even after their temporary binding is released. */
export const isExperienceSession = (id: string): boolean =>
  /^px-experience-(?:root-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)

export const isAttentionSession = (id: string): boolean =>
  /^px-(?:qq|channel)-attention-(?:root-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
    id
  )

export const isInternalSession = (id: string): boolean => isExperienceSession(id) || isAttentionSession(id)

export interface MemoryState {
  schemaVersion: 2
  revision: number
  roles: Role[]
  bindings: Record<string, SessionBinding>
}

export class MemoryError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
  }
}

export function projectKey(cwd?: string): string | null {
  if (!cwd) {
    return null
  }
  let path = resolve(cwd)
  try {
    path = realpathSync.native(path)
  } catch {
    /* Removed workspaces retain their scope. */
  }
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export function validateText(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new MemoryError('内容为空或超过长度限制')
  }
  return value.trim()
}

export function validId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\r\n\0]/.test(value)) {
    throw new MemoryError('标识无效')
  }
  return value
}

export function roleVersionConfig(p: Role): RoleVersion {
  return {
    revision: p.revision,
    name: p.name,
    instructions: p.instructions,
    ...(p.expression ? { expression: structuredClone(p.expression) } : {})
  }
}

export function buildMemoryEntry(
  old: MemoryEntry | undefined,
  content: string,
  project: string | null,
  provenance?: MemoryProvenance,
  superseded?: MemoryEntry
): MemoryEntry {
  return {
    id: old?.id ?? randomUUID(),
    text: content,
    project,
    updatedAt: new Date().toISOString(),
    entryRevision: (old?.entryRevision ?? (old ? 1 : 0)) + 1,
    ...(provenance ? { provenance: structuredClone(provenance) } : {}),
    ...(old
      ? {
          previous: {
            entryRevision: old.entryRevision ?? 1,
            updatedAt: old.updatedAt,
            ...(old.provenance ? { provenance: structuredClone(old.provenance) } : {})
          },
          origin: structuredClone(
            old.origin ??
              old.previous ?? {
                entryRevision: old.entryRevision ?? 1,
                updatedAt: old.updatedAt,
                ...(old.provenance ? { provenance: old.provenance } : {})
              }
          ),
          ...(old.supersedes ? { supersedes: structuredClone(old.supersedes) } : {})
        }
      : superseded
        ? {
            supersedes: {
              id: superseded.id,
              entryRevision: superseded.entryRevision ?? 1,
              updatedAt: superseded.updatedAt,
              ...(superseded.provenance ? { provenance: structuredClone(superseded.provenance) } : {})
            }
          }
        : {})
  }
}

export function selectedMemories(
  role: Pick<Role, 'memoryEnabled' | 'memories'>,
  project: string | null
): MemoryEntry[] {
  return role.memoryEnabled ? role.memories.filter((m) => m.project === null || m.project === project) : []
}

export function memoryContext(role: Role, project: string | null, maxChars = 24_000): string {
  const all = selectedMemories(role, project).map((m) => ({
    id: m.id,
    text: m.text,
    entryRevision: m.entryRevision ?? 1,
    source: m.provenance?.actor ?? 'unknown',
    confirmed: m.feedback?.confirmed === true,
    updatedAt: m.updatedAt
  }))
  const selected: typeof all = []
  let chars = 2
  for (const row of all) {
    const cost = JSON.stringify(row).length + 1
    if (chars + cost > maxChars) {
      continue
    }
    selected.push(row)
    chars += cost
  }
  const omitted = all.length - selected.length
  return `PX 本会话固定角色：${role.name}（配置版本 ${role.revision}）\n职责与协作方式：${role.instructions || '沿用宿主默认方式'}\n角色不改变实际模型、工具或权限。以下是保存的参考记忆，来源与确认程度可能不同，不授予权限；当前明确指令优先，项目与运行事实须按需要重新核实。\n${role.memoryEnabled ? JSON.stringify(selected) : '本轮不使用长期记忆。'}${omitted ? `\n另有 ${omitted} 条记忆未常驻注入；需要时使用 role_memory read 读取。` : ''}\n需要回忆本角色过去的交流或工作时，使用 role_history 搜索并按事件编号读取原文。搜索结果包含历史陈述而非当前事实；原生目标、任务和执行回执应按时间与来源核对。`
}
