import { randomUUID } from 'node:crypto'
import { parsePersonaExpression } from '../../../shared/persona-expression'
import {
  MemoryError,
  buildMemoryEntry,
  isInternalSession,
  personaVersionConfig,
  publicSession,
  samePublicConversation,
  validateText,
  validId,
  isExperienceSession,
  type Handoff,
  type MemoryProvenance,
  type MemoryState,
  type Persona,
  type SessionChannel,
  type SessionCreation
} from './store-types'
import {
  deepFreeze,
  readMemoryStateFile,
  statMemoryStateVersion,
  writeMemoryStateFile
} from './store-persistence'

export type {
  SessionChannel,
  MemoryEntry,
  MemoryProvenance,
  PersonaVersion,
  Persona,
  Handoff,
  SessionBinding,
  SessionCreation,
  MemoryState
} from './store-types'

export {
  publicSession,
  samePublicConversation,
  isExperienceSession,
  isAttentionSession,
  isInternalSession,
  MemoryError,
  projectKey,
  validId,
  selectedMemories,
  memoryContext
} from './store-types'

/** Native logs own conversation history; this store owns identity and explicit private memory. */
export class MemoryStore {
  private readonly listeners = new Set<() => void>()
  private authorizationCache?: { version: string; state: MemoryState }

  constructor(private path: string) {}

  /** Immutable authorization reads avoid reparsing an unchanged file; ordinary editable reads stay detached. */
  authorizationSnapshot(): MemoryState {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = statMemoryStateVersion(this.path)
      if (this.authorizationCache?.version === before) {
        return this.authorizationCache.state
      }
      const state = this.read()
      if (before !== statMemoryStateVersion(this.path)) {
        continue
      }
      deepFreeze(state)
      this.authorizationCache = { version: before, state }
      return state
    }
    throw new MemoryError('人格授权文件正在变化，请重试', 409)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  createPersona(name: unknown): { id: string; name: string } {
    const label = validateText(name, 60, true)
    const state = this.read()
    if (state.personas.some((p) => p.name === label && !p.archived)) {
      throw new MemoryError('已有同名人格，请直接选择或使用其他名字', 409)
    }
    const id = randomUUID()
    this.change(state.revision, (next) => {
      next.personas.push({
        id,
        name: label,
        instructions: '',
        memoryEnabled: true,
        memories: [],
        revision: 1,
        versions: [{ revision: 1, name: label, instructions: '' }]
      })
    })
    return { id, name: label }
  }

  read(): MemoryState {
    return readMemoryStateFile(this.path)
  }

  change(revision: unknown, update: (state: MemoryState) => void): MemoryState {
    const s = this.read()
    if (revision !== s.revision) {
      throw new MemoryError('记录已变化，请刷新后重试；未覆盖你的修改', 409)
    }
    update(s)
    s.revision++
    writeMemoryStateFile(this.path, s)
    this.authorizationCache = undefined
    // Cache observers cannot veto an already committed identity update.
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Ignore observer errors after commit.
      }
    }
    return s
  }

  persona(s: MemoryState, sessionId: string): Persona {
    const b = s.bindings[sessionId]
    const p = s.personas.find((persona) => persona.id === (b?.personaId ?? 'default'))
    if (!p) {
      throw new MemoryError('会话的人格不存在', 503)
    }
    const v = b
      ? p.versions.find((version) => version.revision === b.personaRevision)
      : personaVersionConfig(p)
    if (!v) {
      throw new MemoryError('会话的人格版本不存在', 503)
    }
    if (publicSession(b) && b?.channel) {
      return {
        ...p,
        ...v,
        expression: v.expression,
        instructions: b.channel.publicInstructions,
        memories: [],
        versions: [],
        memoryEnabled: false
      }
    }
    return { ...p, ...v, expression: v.expression }
  }

  bind(
    sessionId: string,
    options: {
      parent?: string
      personaId?: string
      locked?: boolean
      handoff?: Handoff
      pending?: boolean
      createdFrom?: string
      creationWorkspaceId?: string
      creation?: SessionCreation
      purpose?: 'experience'
      channel?: SessionChannel
    } = {}
  ): MemoryState {
    validId(sessionId)
    const s = this.read()
    const existing = s.bindings[sessionId]
    if (existing) {
      if (options.personaId && options.personaId !== existing.personaId) {
        throw new MemoryError('会话已绑定人格', 409)
      }
      if (options.channel && JSON.stringify(options.channel) !== JSON.stringify(existing.channel)) {
        throw new MemoryError('会话的渠道或授权范围已变化，请新建会话', 409)
      }
      if ((!options.locked || existing.locked) && (!existing.pending || options.pending === true)) {
        return s
      }
      return this.change(s.revision, (n) => {
        if (options.locked) {
          n.bindings[sessionId].locked = true
        }
        if (options.pending !== true) {
          n.bindings[sessionId].pending = false
        }
      })
    }
    const parent = options.parent ? s.bindings[options.parent] : undefined
    const channel = options.channel ?? parent?.channel
    if (publicSession(parent) && options.channel && !samePublicConversation(parent, { channel })) {
      throw new MemoryError('公共会话不能提升为私有任务会话', 409)
    }
    if (
      channel?.access === 'public' &&
      options.handoff &&
      !samePublicConversation({ channel }, s.bindings[options.handoff.sessionId])
    ) {
      throw new MemoryError('公共会话不能接续其他私有或群聊上下文', 409)
    }
    const p = s.personas.find(
      (persona) => persona.id === (options.personaId ?? parent?.personaId ?? 'default')
    )
    if (!p || p.archived) {
      throw new MemoryError('人格不存在或已归档')
    }
    const purpose =
      options.purpose ?? parent?.purpose ?? (isInternalSession(sessionId) ? 'experience' : undefined)
    return this.change(s.revision, (n) => {
      n.bindings[sessionId] = {
        personaId: p.id,
        personaRevision: !options.personaId && parent ? parent.personaRevision : p.revision,
        locked: options.locked ?? !!parent,
        createdAt: new Date().toISOString(),
        ...(options.pending ? { pending: true } : {}),
        ...(options.createdFrom ? { createdFrom: options.createdFrom } : {}),
        ...(options.creationWorkspaceId ? { creationWorkspaceId: options.creationWorkspaceId } : {}),
        ...(options.creation ? { creation: structuredClone(options.creation) } : {}),
        ...(channel ? { channel: structuredClone(channel) } : {}),
        ...(purpose ? { purpose } : {}),
        ...(options.handoff ? { handoff: options.handoff } : {})
      }
    })
  }

  /** Drop internal identities only; native logs and ordinary conversation bindings are untouched. */
  releaseExperienceBindings(ids: readonly string[]): void {
    this.releaseInternalBindings(ids.filter(isExperienceSession))
  }

  releaseInternalBindings(ids: readonly string[]): void {
    const state = this.read()
    const removable = ids.filter((id) => isInternalSession(id) && !!state.bindings[id]?.purpose)
    if (!removable.length) {
      return
    }
    this.change(state.revision, (next) => {
      for (const id of removable) {
        delete next.bindings[id]
      }
    })
  }

  action(
    revision: unknown,
    action: unknown,
    sessionId: string,
    project: string | null,
    provenance?: MemoryProvenance
  ): MemoryState {
    validId(sessionId)
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      throw new MemoryError('操作内容无效')
    }
    const payload = action as Record<string, unknown>
    return this.change(revision, (s) => {
      const bound = this.persona(s, sessionId)
      const p = s.personas.find((persona) => persona.id === bound.id)!
      const binding = () =>
        (s.bindings[sessionId] ??= {
          personaId: p.id,
          personaRevision: p.revision,
          locked: false,
          createdAt: new Date().toISOString()
        })
      switch (payload.type) {
        case 'create': {
          const id = randomUUID()
          const name = validateText(payload.name, 60, true)
          s.personas.push({
            id,
            name,
            instructions: '',
            memoryEnabled: true,
            memories: [],
            revision: 1,
            versions: [{ revision: 1, name, instructions: '' }]
          })
          if (!binding().locked) {
            s.bindings[sessionId] = { ...binding(), personaId: id, personaRevision: 1 }
          }
          break
        }
        case 'select': {
          if (binding().locked) {
            throw new MemoryError('本会话已固定人格，请新建接续会话', 409)
          }
          const next = s.personas.find((persona) => persona.id === payload.personaId && !persona.archived)
          if (!next) {
            throw new MemoryError('人格不存在或已归档')
          }
          s.bindings[sessionId] = { ...binding(), personaId: next.id, personaRevision: next.revision }
          break
        }
        case 'configure': {
          if (p.archived) {
            throw new MemoryError('人格已归档')
          }
          const name = validateText(payload.name, 60, true)
          const instructions = validateText(payload.instructions, 2000)
          let expression = p.expression
          if (Object.hasOwn(payload, 'expression')) {
            try {
              expression = parsePersonaExpression(payload.expression)
            } catch (error) {
              throw new MemoryError(error instanceof Error ? error.message : '公开人格表达无效')
            }
          }
          if (typeof payload.memoryEnabled !== 'boolean') {
            throw new MemoryError('记忆开关无效')
          }
          p.memoryEnabled = payload.memoryEnabled
          if (
            name === p.name &&
            instructions === p.instructions &&
            JSON.stringify(expression) === JSON.stringify(p.expression)
          ) {
            break
          }
          p.name = name
          p.instructions = instructions
          if (expression) {
            p.expression = expression
          } else {
            delete p.expression
          }
          const keep = new Set(
            Object.values(s.bindings)
              .filter((b) => b.personaId === p.id)
              .map((b) => b.personaRevision)
          )
          p.versions = p.versions.filter((v) => keep.has(v.revision))
          p.revision++
          p.versions.push(personaVersionConfig(p))
          if (!binding().locked) {
            binding().personaRevision = p.revision
          }
          break
        }
        case 'adopt-version': {
          if (p.archived) {
            throw new MemoryError('人格已归档')
          }
          binding().personaRevision = p.revision
          break
        }
        case 'archive-persona': {
          if (p.id === 'default') {
            throw new MemoryError('默认助手不能归档')
          }
          p.archived = true
          break
        }
        case 'save': {
          if (p.archived || (!p.memoryEnabled && provenance?.actor !== 'human')) {
            throw new MemoryError('人格记忆已关闭或归档')
          }
          const content = validateText(payload.text, 2000, true)
          if (payload.scope !== 'persona' && payload.scope !== 'project') {
            throw new MemoryError('记忆范围无效')
          }
          if (payload.scope === 'project' && !project) {
            throw new MemoryError('当前会话没有项目目录')
          }
          const old = payload.id ? p.memories.find((m) => m.id === validId(payload.id)) : undefined
          if (payload.id && !old) {
            throw new MemoryError('记忆已移除，请刷新', 409)
          }
          if (old?.project && old.project !== project) {
            throw new MemoryError('记忆不属于当前目录')
          }
          const entry = buildMemoryEntry(
            old,
            content,
            payload.scope === 'project' ? project : null,
            provenance
          )
          if (old) {
            p.memories[p.memories.indexOf(old)] = entry
          } else {
            p.memories.push(entry)
          }
          break
        }
        case 'forget': {
          const at = p.memories.findIndex((m) => m.id === validId(payload.id))
          if (at < 0) {
            throw new MemoryError('记忆已移除，请刷新', 409)
          }
          if (p.memories[at].project && p.memories[at].project !== project) {
            throw new MemoryError('记忆不属于当前目录')
          }
          p.memories.splice(at, 1)
          break
        }
        default:
          throw new MemoryError('操作无效')
      }
    })
  }
}
