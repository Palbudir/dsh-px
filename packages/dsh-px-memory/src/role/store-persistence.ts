import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeAtomic, type AtomicOperations } from '../../../shared/atomic-fs'
import { parseRoleExpression } from '../../../shared/role-expression'
import { parseRoleResources } from './role-resources-schema'
import { validateSessionChannel } from '../../../shared/subject-context'
import {
  MemoryError,
  roleVersionConfig,
  validateText,
  validId,
  type MemoryProvenance,
  type MemoryState,
  type Role
} from './store-types'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): unknown {
  if (!error || typeof error !== 'object') {
    return undefined
  }
  return (error as { code?: unknown }).code
}

export function validateMemoryProvenance(source: MemoryProvenance): void {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new MemoryError('记忆来源格式无效', 503)
  }
  validId(source.sessionId)
  if (
    !['human', 'model', 'unknown'].includes(source.actor) ||
    !Array.isArray(source.events) ||
    source.events.length > 6
  ) {
    throw new MemoryError('记忆来源无效', 503)
  }
  for (const ref of source.events) {
    if (!ref) {
      throw new MemoryError('记忆事件来源无效', 503)
    }
    validId(ref.sessionId)
    if (
      !Number.isSafeInteger(ref.seq) ||
      ref.seq < 0 ||
      !/^[a-f0-9]{64}$/.test(ref.eventHash) ||
      !['user', 'assistant', 'tool-result', 'native-state', 'ledger'].includes(ref.kind) ||
      (ref.time !== null && !Number.isFinite(ref.time))
    ) {
      throw new MemoryError('记忆事件来源无效', 503)
    }
  }
}

export function initialMemoryState(): MemoryState {
  const p: Role = {
    id: 'default',
    name: '默认助手',
    instructions: '',
    memoryEnabled: true,
    memories: [],
    revision: 1,
    versions: []
  }
  p.versions = [roleVersionConfig(p)]
  return { schemaVersion: 2, revision: 0, roles: [p], bindings: Object.create(null) }
}

export function validateMemoryState(s: MemoryState): void {
  if (
    !s ||
    s.schemaVersion !== 2 ||
    !Number.isSafeInteger(s.revision) ||
    s.revision < 0 ||
    !Array.isArray(s.roles) ||
    s.roles.length > 30 ||
    !s.bindings ||
    typeof s.bindings !== 'object' ||
    Array.isArray(s.bindings)
  ) {
    throw new MemoryError('角色配置格式无效', 503)
  }
  const ids = new Set<string>()
  for (const p of s.roles) {
    validId(p.id)
    validateText(p.name, 60, true)
    validateText(p.instructions, 2000)
    parseRoleExpression(p.expression)
    parseRoleResources(p.resources)
    if (
      ids.has(p.id) ||
      typeof p.memoryEnabled !== 'boolean' ||
      (p.archived !== undefined && typeof p.archived !== 'boolean') ||
      !Array.isArray(p.memories) ||
      p.memories.length > 40 ||
      !Number.isSafeInteger(p.revision) ||
      p.revision < 1 ||
      !Array.isArray(p.versions) ||
      p.versions.length > 100
    ) {
      throw new MemoryError('角色配置无效', 503)
    }
    ids.add(p.id)
    const revisions = new Set<number>()
    const entries = new Set<string>()
    for (const v of p.versions) {
      if (
        !Number.isSafeInteger(v.revision) ||
        v.revision < 1 ||
        v.revision > p.revision ||
        revisions.has(v.revision)
      ) {
        throw new MemoryError('角色版本无效', 503)
      }
      validateText(v.name, 60, true)
      validateText(v.instructions, 2000)
      parseRoleExpression(v.expression)
      revisions.add(v.revision)
    }
    if (!revisions.has(p.revision)) {
      throw new MemoryError('缺少当前角色版本', 503)
    }
    for (const m of p.memories) {
      validId(m.id)
      validateText(m.text, 2000, true)
      if (
        entries.has(m.id) ||
        (m.project !== null && typeof m.project !== 'string') ||
        !Number.isFinite(Date.parse(m.updatedAt)) ||
        (m.entryRevision !== undefined && (!Number.isSafeInteger(m.entryRevision) || m.entryRevision < 1))
      ) {
        throw new MemoryError('记忆条目无效', 503)
      }
      if (m.provenance !== undefined) {
        validateMemoryProvenance(m.provenance)
      }
      if (m.previous !== undefined) {
        if (
          !m.previous ||
          m.previous.entryRevision !== (m.entryRevision ?? 1) - 1 ||
          !Number.isFinite(Date.parse(m.previous.updatedAt))
        ) {
          throw new MemoryError('约定的前一版来源无效', 503)
        }
        if (m.previous.provenance) {
          validateMemoryProvenance(m.previous.provenance)
        }
      }
      if (m.origin !== undefined) {
        if (
          !m.origin ||
          !Number.isSafeInteger(m.origin.entryRevision) ||
          m.origin.entryRevision < 1 ||
          m.origin.entryRevision >= (m.entryRevision ?? 1) ||
          !Number.isFinite(Date.parse(m.origin.updatedAt))
        ) {
          throw new MemoryError('记忆初始来源无效', 503)
        }
        if (m.origin.provenance) {
          validateMemoryProvenance(m.origin.provenance)
        }
      }
      if (m.supersedes !== undefined) {
        if (
          !m.supersedes ||
          typeof m.supersedes !== 'object' ||
          validId(m.supersedes.id) === m.id ||
          !Number.isSafeInteger(m.supersedes.entryRevision) ||
          m.supersedes.entryRevision < 1 ||
          !Number.isFinite(Date.parse(m.supersedes.updatedAt))
        ) {
          throw new MemoryError('记忆替换链路无效', 503)
        }
        if (m.supersedes.provenance) {
          validateMemoryProvenance(m.supersedes.provenance)
        }
      }
      entries.add(m.id)
    }
    if (p.memories.reduce((n, m) => n + m.text.length, 0) > 8000) {
      throw new MemoryError('每个角色的记忆合计最多 8000 字，请精简后保存')
    }
  }
  if (!ids.has('default') || Object.keys(s.bindings).length > 20000) {
    throw new MemoryError('角色或会话绑定无效', 503)
  }
  for (const [id, b] of Object.entries(s.bindings)) {
    validId(id)
    if (b.creationWorkspaceId !== undefined) {
      validId(b.creationWorkspaceId)
    }
    if (b.creation !== undefined) {
      const c = b.creation
      if (!c || !['hub', 'continuation'].includes(c.kind) || typeof c.complete !== 'boolean') {
        throw new MemoryError('会话创建回执无效', 503)
      }
      validateText(c.cwd, 4096, true)
      if (c.workspaceId !== undefined) {
        validId(c.workspaceId)
      }
      if (c.agentPreset !== undefined) {
        validId(c.agentPreset)
      }
      if (
        (c.kind === 'hub' &&
          (!c.workspaceId ||
            c.workspaceId !== b.creationWorkspaceId ||
            b.createdFrom ||
            b.channel ||
            b.handoff)) ||
        (c.kind === 'continuation' && !b.createdFrom)
      ) {
        throw new MemoryError('会话创建回执与归属不一致', 503)
      }
    }
    if (b.channel) {
      try {
        validateSessionChannel(b.channel)
      } catch (error) {
        throw new MemoryError(error instanceof Error ? error.message : '会话渠道边界无效', 503)
      }
    }
    if (b.purpose !== undefined && b.purpose !== 'experience') {
      throw new MemoryError('会话用途无效', 503)
    }
    if (b.createdFrom !== undefined) {
      validId(b.createdFrom)
      if (b.createdFrom === id) {
        throw new MemoryError('会话创建来源无效', 503)
      }
    }
    const p = s.roles.find((role) => role.id === b.roleId)
    if (
      !p?.versions.some((v) => v.revision === b.roleRevision) ||
      typeof b.locked !== 'boolean' ||
      (b.pending !== undefined && typeof b.pending !== 'boolean') ||
      !Number.isFinite(Date.parse(b.createdAt))
    ) {
      throw new MemoryError('会话角色绑定无效', 503)
    }
    if (b.handoff) {
      validId(b.handoff.sessionId)
      validateText(b.handoff.summary, 12000)
      if (
        b.handoff.sessionId === id ||
        !Number.isSafeInteger(b.handoff.throughSeq) ||
        b.handoff.throughSeq < 0 ||
        !Number.isFinite(Date.parse(b.handoff.createdAt))
      ) {
        throw new MemoryError('交接范围无效', 503)
      }
    }
  }
}

export function statMemoryStateVersion(path: string): string {
  try {
    const s = statSync(path, { bigint: true })
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') {
      return 'missing'
    }
    throw error
  }
}

export function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child)
  }
  Object.freeze(value)
}

export function readMemoryStateFile(path: string): MemoryState {
  if (!existsSync(path)) {
    return initialMemoryState()
  }
  const raw = readFileSync(path, 'utf8')
  if (raw.length > 12_000_000) {
    throw new MemoryError('角色配置超过容量限制', 503)
  }
  let parsed: unknown = JSON.parse(raw)
  if (
    isRecord(parsed) &&
    parsed.schemaVersion === 1 &&
    Array.isArray(parsed.roles) &&
    parsed.sessions &&
    typeof parsed.sessions === 'object'
  ) {
    parsed = {
      schemaVersion: 2,
      revision: parsed.revision,
      roles: parsed.roles.map((item) => {
        const p = item as Record<string, unknown>
        return {
          ...p,
          revision: 1,
          versions: [{ revision: 1, name: p.name, instructions: p.instructions }]
        }
      }),
      bindings: Object.fromEntries(
        Object.entries(parsed.sessions as Record<string, unknown>).map(([id, roleId]) => [
          id,
          { roleId, roleRevision: 1, locked: true, createdAt: new Date(0).toISOString() }
        ])
      )
    }
  }
  if (isRecord(parsed) && isRecord(parsed.bindings)) {
    Object.setPrototypeOf(parsed.bindings, null)
  }
  const state = parsed as MemoryState
  validateMemoryState(state)
  return state
}

export function writeMemoryStateFile(path: string, state: MemoryState, operations?: AtomicOperations): void {
  validateMemoryState(state)
  const serialized = JSON.stringify(state, null, 2)
  if (serialized.length > 12_000_000) {
    throw new MemoryError('角色配置已达到容量限制')
  }
  mkdirSync(dirname(path), { recursive: true })
  writeAtomic(path, serialized, operations)
}
