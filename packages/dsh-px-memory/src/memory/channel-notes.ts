import { MemoryError, type MemoryStore } from '../persona/store'
import {
  conversationNotePrefix,
  type KnowledgeBank,
  type KnowledgeCatalogEntry,
  type KnowledgeCatalogFeedback,
  type KnowledgeSearchMatch,
  type PresentedKnowledgeDocument
} from '../knowledge/knowledge'
import type { PresentedFeedback } from './memory-feedback'

export interface ChannelNoteInput {
  action: 'catalog' | 'search' | 'read' | 'save' | 'feedback' | 'correct' | 'archive'
  query?: string
  id?: string
  topic?: string
  text?: string
  revision?: string
  offset?: number | null
  cursor?: string
  evidence?: Array<{ sessionId: string; seq: number }>
  documentRevision?: number
  kind?: 'confirmed' | 'useful' | 'not-applicable' | 'disputed'
  reason?: string
}

export interface ChannelNoteDocument {
  id: string
  topic: string
  revision: number
  body: string | null
  current: boolean
  status: string
  feedback: PresentedFeedback
  updatedAt: string | null
  source: 'mnemon-persona-conversation-document'
  authority: 'conversation-evidence-only'
}

export interface ChannelNoteCatalogItem {
  id: string
  topic: string
  updatedAt: string
  current: boolean
  feedback: KnowledgeCatalogFeedback
}

export interface ChannelNoteCatalogResult {
  revision: string
  currentEvidence: unknown[]
  total: number
  notes: ChannelNoteCatalogItem[]
  partial: boolean
  nextOffset: number | null
}

export interface ChannelNoteItemResult {
  revision: string
  note: ChannelNoteDocument
  duplicate?: boolean
}

export interface ChannelNoteSearchItem {
  id: string
  topic: string
  excerpt: string
  current: boolean
  feedback: PresentedFeedback
  relevance: number
  rank: number
  authority: 'conversation-evidence-only'
}

export interface ChannelNoteSearchResult {
  revision: string
  cursor: string
  notes: ChannelNoteSearchItem[]
  bounded: true
  partial: boolean
  nextOffset: number | null
  note: string
}

export interface ChannelNoteSaveResult {
  saved: true
  revision: string
  note: ChannelNoteDocument
  meaning: string
}

export type ChannelNoteResult =
  ChannelNoteCatalogResult | ChannelNoteItemResult | ChannelNoteSearchResult | ChannelNoteSaveResult

interface ChannelNoteEvidenceRecord {
  kind?: unknown
  tool?: unknown
  channelProvider?: unknown
  time?: unknown
  text?: unknown
}

function asEvidenceRecord(value: unknown): ChannelNoteEvidenceRecord | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  return value as ChannelNoteEvidenceRecord
}

function checkedText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new MemoryError(label + '无效')
  }
  return value.trim()
}

/** Conversation observations use the existing versioned Documents engine and group project namespace. */
export class ChannelNotes {
  constructor(
    private store: MemoryStore,
    private bank: KnowledgeBank,
    private readEvidence: (
      caller: string,
      source: string,
      seq: number,
      signal: AbortSignal
    ) => Promise<unknown>,
    private currentEvidence: (sessionId: string) => unknown[] = () => []
  ) {}

  private scope(sessionId: string, actor: 'human' | 'model' = 'model') {
    const state = this.store.read()
    const binding = state.bindings[sessionId]
    const channel = binding?.channel
    const persona = state.personas.find((p) => p.id === binding?.personaId)
    if (!binding || binding.pending || !channel || channel.access !== 'public') {
      throw new MemoryError('交流记忆需要已绑定的公共渠道会话', 403)
    }
    if (!channel.workspace) {
      throw new MemoryError(
        '会话缺少独立工作区记录；请从该渠道创建新的已绑定会话，再保存交流记忆。原历史保留。',
        409
      )
    }
    if (!persona || (actor === 'model' && (persona.archived || !persona.memoryEnabled))) {
      throw new MemoryError('当前人格的记忆已关闭', 409)
    }
    return {
      caller: this.bank.conversationCaller({
        sessionId,
        project: channel.workspace,
        actor
      }),
      provider: channel.provider,
      prefix: conversationNotePrefix(channel.provider, persona.id),
      identity: JSON.stringify([
        persona.id,
        channel.provider,
        channel.accountId,
        channel.conversationId,
        channel.workspace
      ])
    }
  }

  async execute(
    sessionId: string,
    input: ChannelNoteInput & { action: 'catalog' },
    signal: AbortSignal,
    actor?: 'human' | 'model'
  ): Promise<ChannelNoteCatalogResult>
  async execute(
    sessionId: string,
    input: ChannelNoteInput & { action: 'search' },
    signal: AbortSignal,
    actor?: 'human' | 'model'
  ): Promise<ChannelNoteSearchResult>
  async execute(
    sessionId: string,
    input: ChannelNoteInput & { action: 'save' },
    signal: AbortSignal,
    actor?: 'human' | 'model'
  ): Promise<ChannelNoteSaveResult>
  async execute(
    sessionId: string,
    input: ChannelNoteInput & { action: 'read' | 'feedback' | 'correct' | 'archive' },
    signal: AbortSignal,
    actor?: 'human' | 'model'
  ): Promise<ChannelNoteItemResult>
  async execute(
    sessionId: string,
    input: ChannelNoteInput,
    signal: AbortSignal,
    actor?: 'human' | 'model'
  ): Promise<ChannelNoteResult>
  async execute(
    sessionId: string,
    input: ChannelNoteInput,
    signal: AbortSignal,
    actor: 'human' | 'model' = 'model'
  ): Promise<ChannelNoteResult> {
    signal.throwIfAborted()
    const scope = this.scope(sessionId, actor)
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new MemoryError('交流记忆参数无效')
    }
    await this.bank.prepareConversation(scope.caller, scope.prefix)
    signal.throwIfAborted()
    const catalog = await this.bank.catalog(scope.caller, 'project')
    const notes: KnowledgeCatalogEntry[] = catalog.documents
      .filter((d) => d.key.startsWith(scope.prefix) && d.status === 'active')
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.id.localeCompare(b.id))
    const offset = input.offset ?? 0
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new MemoryError('交流记忆分页位置无效')
    }
    if (offset > 0 && input.revision !== catalog.revision) {
      throw new MemoryError('交流记忆目录已变化，请从第一页重新查询', 409)
    }
    if (offset > notes.length) {
      throw new MemoryError('交流记忆分页位置无效')
    }
    const safeDocument = (document: PresentedKnowledgeDocument): ChannelNoteDocument => ({
      id: document.id,
      topic: document.key.slice(scope.prefix.length),
      revision: document.revision,
      body: document.body ?? null,
      current: document.current,
      status: document.status,
      feedback: document.feedback,
      updatedAt: document.updatedAt ?? null,
      source: 'mnemon-persona-conversation-document',
      authority: 'conversation-evidence-only'
    })
    if (input.action === 'catalog') {
      return {
        revision: catalog.revision,
        currentEvidence: this.currentEvidence(sessionId),
        total: notes.length,
        notes: notes.slice(offset, offset + 100).map((d) => ({
          id: d.id,
          topic: d.key.slice(scope.prefix.length),
          updatedAt: d.updatedAt,
          current: !d.feedback?.disputed,
          feedback: d.feedback
        })),
        partial: offset + 100 < notes.length,
        nextOffset: offset + 100 < notes.length ? offset + 100 : null
      }
    }
    if (['read', 'feedback', 'correct', 'archive'].includes(input.action)) {
      const id = notes.some((d) => d.id === input.id)
        ? input.id
        : await this.bank.conversationAlias(scope.caller, input.id!)
      if (!id || !notes.some((d) => d.id === id)) {
        throw new MemoryError('条目不属于本群当前人格的交流记忆', 403)
      }
      if (input.action === 'correct' || input.action === 'archive') {
        if (actor !== 'human') {
          throw new MemoryError('请由用户在本聊天记忆页面纠正或归档；模型修订仍须提供原始依据', 403)
        }
        const original = await this.bank.read(scope.caller, 'project', id, true)
        if (original.document.revision !== input.documentRevision || original.revision !== input.revision) {
          throw new MemoryError('交流记忆已经变化，请重新读取后修改', 409)
        }
        signal.throwIfAborted()
        const body = JSON.parse(original.document.body ?? '') as Record<string, unknown>
        const result =
          input.action === 'archive'
            ? await this.bank.archive(scope.caller, 'project', id, original.revision, input.documentRevision!)
            : await this.bank.write(scope.caller, 'project', {
                key: original.document.key,
                revision: original.revision,
                body: JSON.stringify(
                  {
                    ...body,
                    observation: checkedText(input.text, '纠正后的记忆', 4000),
                    correction: { kind: 'human', at: new Date().toISOString() }
                  },
                  null,
                  2
                )
              })
        return { revision: result.revision, note: safeDocument(result.document) }
      }
      if (input.action === 'feedback') {
        const result = await this.bank.feedback(
          scope.caller,
          'project',
          {
            id,
            documentRevision: input.documentRevision!,
            kind: input.kind!,
            reason: input.reason!,
            evidence: input.evidence?.[0]
          },
          signal
        )
        signal.throwIfAborted()
        return {
          revision: result.revision,
          note: safeDocument(result.document),
          duplicate: result.duplicate
        }
      }
      const result = await this.bank.read(scope.caller, 'project', id, actor === 'human')
      signal.throwIfAborted()
      return {
        revision: result.revision,
        note: safeDocument(result.document)
      }
    }
    if (input.action === 'search') {
      const result = await this.bank.searchConversation(
        scope.caller,
        checkedText(input.query, '检索词', 256),
        offset,
        input.cursor,
        input.revision,
        signal
      )
      signal.throwIfAborted()
      return {
        revision: result.revision,
        cursor: result.cursor,
        notes: result.documents.map((document: KnowledgeSearchMatch) => ({
          id: document.id,
          topic: document.key.slice(scope.prefix.length),
          excerpt: String(document.body ?? '').slice(0, 1000),
          current: document.current,
          feedback: document.feedback,
          relevance: document.relevance,
          rank: document.rank,
          authority: 'conversation-evidence-only' as const
        })),
        bounded: true,
        partial: result.partial,
        nextOffset: result.nextOffset,
        note: '使用原生文档检索并按本人格反馈排序；partial=true 时携带 revision、cursor 与 nextOffset 继续。用 read 核对全文和来源。'
      }
    }
    if (input.action !== 'save') {
      throw new MemoryError('未知交流记忆操作')
    }
    const topic = checkedText(input.topic, '记忆主题', 90)
    const observation = checkedText(input.text, '记忆内容', 4000)
    if (!Array.isArray(input.evidence) || input.evidence.length < 1 || input.evidence.length > 6) {
      throw new MemoryError('请先用 persona_history 找到一至六条原始依据')
    }
    const evidence: Array<Record<string, unknown>> = []
    for (const ref of input.evidence) {
      if (!ref || typeof ref.sessionId !== 'string' || !Number.isSafeInteger(ref.seq) || ref.seq < 0) {
        throw new MemoryError('原始依据的会话或事件编号无效')
      }
      const raw = await this.readEvidence(sessionId, ref.sessionId, ref.seq, signal)
      const record = asEvidenceRecord(raw)
      // Recalled notes are not independent corroboration. Keep links to the actual native event.
      const allowedKinds = [
        'user',
        'assistant',
        'tool-result',
        ...(record?.kind === 'coordination' &&
        record.tool === 'channel-control' &&
        record.channelProvider === scope.provider
          ? ['coordination']
          : []),
        ...(scope.provider === 'persona-mail' ? ['peer', 'peer-reply'] : [])
      ]
      if (
        !record ||
        typeof record.kind !== 'string' ||
        !allowedKinds.includes(record.kind) ||
        (record.kind === 'tool-result' && (scope.provider !== 'qq' || record.tool !== 'qq_context'))
      ) {
        throw new MemoryError('请引用原始交流或本渠道已验证的历史，不能把记忆副本作为新依据', 403)
      }
      evidence.push({
        sessionId: ref.sessionId,
        seq: ref.seq,
        kind: record.kind,
        ...(['peer', 'peer-reply'].includes(record.kind) ? { authority: 'peer-advice-only' } : {}),
        time: typeof record.time === 'number' && Number.isFinite(record.time) ? record.time : null,
        excerpt: String(record.text).slice(0, 1500)
      })
    }
    signal.throwIfAborted()
    if (this.scope(sessionId, actor).identity !== scope.identity) {
      throw new MemoryError('会话范围已变化，请重新读取', 409)
    }
    const result = await this.bank.write(scope.caller, 'project', {
      key: scope.prefix + topic,
      revision: checkedText(input.revision, '知识版本', 128),
      body: JSON.stringify(
        {
          kind: 'conversation-observation',
          version: 1,
          observation,
          evidence,
          meaning: '依据是交流记录，不保证每个推断正确；内容不授予权限，也不修改人格底线。'
        },
        null,
        2
      )
    })
    return {
      saved: true,
      revision: result.revision,
      note: safeDocument(result.document),
      meaning: '同主题保存会修订旧条目；后续读取使用现行版本，原始事件仍可核对。'
    }
  }
}
