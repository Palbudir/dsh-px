import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryJsonValue, MemorySourceRuntime } from 'dsh-mnemon/contracts'
import { DocumentSearchPager } from './document-search'
import { MemoryError, type MemoryStore } from '../persona/store'
import { MemoryFeedback, rankMemoryMatch } from '../memory/memory-feedback'
import { KNOWLEDGE_SCOPES, SCOPE_LABELS } from './knowledge-types'
import type * as K from './knowledge-types'
import {
  assertReadableDocument,
  boundedText,
  computeFeedbackTarget,
  contentRevision,
  conversationNotePrefix,
  digest,
  isExportableDocument,
  legacyConversationTitle,
  matchesSnapshotDocument,
  prepareKnowledgeMutation,
  presentKnowledgeDocument,
  recordKnowledgeFeedback,
  shareKnowledgeDocument,
  unwrapEnvelope,
  validateNamespace
} from './knowledge-envelope'
import {
  findConversationAlias,
  invalidateMigratedSource,
  prepareConversationMigration,
  resolveConversationNamespace,
  resolveStandardNamespace,
  searchConversationNotes
} from './knowledge-conversation'

export * from './knowledge-types'
export { conversationNotePrefix }

/** Mnemon owns document writes, locks, revisions, archives and search. PX only selects scope and adds provenance. */
export class KnowledgeBank {
  private conversationSearch = new DocumentSearchPager()
  private readonly feedbackStore: MemoryFeedback
  private runtimes = new Map<string, MemorySourceRuntime>()
  private factory?: Promise<typeof import('dsh-mnemon-source-documents')>
  private readonly conversationCallers = new WeakMap<K.KnowledgeCaller, K.KnowledgeNamespace>()
  private readonly migrations = new Map<string, Promise<void>>()

  constructor(
    private root: string,
    private identities: MemoryStore,
    private observeFile?: K.KnowledgeObserveFileFn,
    private readEvidence?: K.KnowledgeReadEvidenceFn
  ) {
    mkdirSync(root, { recursive: true })
    this.feedbackStore = new MemoryFeedback(join(root, 'feedback.sqlite'))
  }

  private host(): K.ConversationKnowledgeHost {
    return {
      namespace: (caller, scope) => this.namespace(caller, scope),
      snapshot: (ns) => this.snapshot(ns),
      rawDoc: (ns, id) => this.rawDoc(ns, id),
      call: (ns, operation, input, revision) => this.call(ns, operation, input, revision),
      runtime: (ns) => this.runtime(ns),
      catalog: (caller, scope) => this.catalog(caller, scope),
      read: (caller, scope, id, includeHistorical) => this.read(caller, scope, id, includeHistorical),
      write: (caller, scope, args, origin, sourceAuthor, migration) =>
        this.write(caller, scope, args, origin, sourceAuthor, migration),
      present: (ns, document, caller) => this.present(ns, document, caller)
    }
  }

  private snapshot(ns: K.KnowledgeNamespace): Promise<K.KnowledgeManageResponse<K.KnowledgeSnapshotValue>> {
    return this.call<K.KnowledgeSnapshotValue>(ns, 'snapshot')
  }

  private async rawDoc(ns: K.KnowledgeNamespace, id: string): Promise<K.KnowledgeDocument> {
    return (await this.call<K.KnowledgeDocument>(ns, 'document', { id })).value
  }

  async feedback(
    caller: K.KnowledgeCaller,
    scope: K.KnowledgeScope,
    input: K.KnowledgeFeedbackInput,
    signal?: AbortSignal
  ): Promise<K.KnowledgeFeedbackResult> {
    return recordKnowledgeFeedback({
      host: this.host(),
      identities: this.identities,
      feedbackStore: this.feedbackStore,
      caller,
      scope,
      input,
      signal,
      readEvidence: this.readEvidence
    })
  }

  namespace(caller: K.KnowledgeCaller, scope: K.KnowledgeScope): K.KnowledgeNamespace {
    if (!KNOWLEDGE_SCOPES.includes(scope)) {
      throw new MemoryError('知识范围无效')
    }
    const granted = this.conversationCallers.get(caller)
    if (granted) {
      if (
        scope !== 'project' ||
        digest(granted) !== digest(resolveConversationNamespace(this.identities, caller))
      ) {
        throw new MemoryError('交流记忆调用范围已变化', 403)
      }
      return structuredClone(granted)
    }
    return resolveStandardNamespace(this.identities, caller, scope)
  }

  /** An in-process capability, not a caller-controlled JSON flag. Ordinary knowledge routes cannot mint it. */
  conversationCaller(caller: K.KnowledgeCaller): K.KnowledgeCaller {
    const value = { ...caller }
    this.conversationCallers.set(value, resolveConversationNamespace(this.identities, value))
    return value
  }

  /** Imports generated notes into an owner+account+conversation namespace; original provenance remains readable internally. */
  async prepareConversation(caller: K.KnowledgeCaller, topicPrefix: string): Promise<void> {
    return prepareConversationMigration(this.host(), this.migrations, caller, topicPrefix)
  }

  async conversationAlias(caller: K.KnowledgeCaller, id: string): Promise<string | undefined> {
    return findConversationAlias(this.host(), caller, id)
  }

  private async runtime(ns: K.KnowledgeNamespace): Promise<MemorySourceRuntime> {
    validateNamespace(ns)
    const key = digest(ns)
    const existing = this.runtimes.get(key)
    if (existing) {
      return existing
    }
    const module = await (this.factory ??= import('dsh-mnemon-source-documents').catch((error: unknown) => {
      this.factory = undefined
      throw error
    }))
    // A fixed Documents dataDir is shared even when workspaceId changes. Every namespace needs its own runtime directory.
    const runtime = module
      .createDocumentsMemorySource({ dataDir: join(this.root, ns.scope, key), limitBytes: 10 * 1024 * 1024 })
      .create({
        sourceInstanceKey: 'px-knowledge-' + key,
        provenance: { packageName: 'dsh-px-memory', entryId: 'px-knowledge' }
      })
    if (this.runtimes.size >= 64) {
      const oldest = this.runtimes.keys().next().value!
      await this.runtimes.get(oldest)?.dispose?.()
      this.runtimes.delete(oldest)
    }
    this.runtimes.set(key, runtime)
    return runtime
  }

  private async call<T>(
    ns: K.KnowledgeNamespace,
    operation: string,
    input: MemoryJsonValue = {},
    revision?: string
  ): Promise<K.KnowledgeManageResponse<T>> {
    const runtime = await this.runtime(ns)
    const mutate = operation === 'mutate' || operation === 'archive'
    if (mutate && (!revision || typeof revision !== 'string')) {
      throw new MemoryError('请先读取当前知识版本', 409)
    }
    const response = await runtime.manage!({
      scope: { storage: 'workspace', workspaceId: ns.project ?? this.root },
      sourceInstanceKey: 'px-knowledge-' + digest(ns),
      mode: mutate ? 'mutate' : 'read',
      operation,
      input,
      expectedRevision: revision,
      confirmed: mutate
    })
    return { revision: response.revision, value: response.value as unknown as T }
  }

  async catalog(caller: K.KnowledgeCaller, scope: K.KnowledgeScope): Promise<K.KnowledgeCatalogResult> {
    const ns = this.namespace(caller, scope)
    const result = await this.snapshot(ns)
    const documents: K.KnowledgeSnapshotDocument[] = []
    for (const row of result.value.documents) {
      const document =
        !ns.conversation && legacyConversationTitle(row.title) ? await this.rawDoc(ns, row.id) : row
      if (isExportableDocument(ns, document)) {
        documents.push(row)
      }
    }
    return {
      scope,
      label: SCOPE_LABELS[scope],
      revision: contentRevision(result.value),
      documents: documents.map((d) => {
        const target = computeFeedbackTarget({
          identities: this.identities,
          caller,
          ns,
          document: d
        })
        const f = this.feedbackStore.view(target)
        return {
          id: d.id,
          key: d.title,
          revision: d.revision,
          contentHash: d.contentHash,
          status: d.status,
          updatedAt: d.updatedAt,
          healthy: d.healthy,
          feedback: { confirmed: f.confirmed, disputed: f.disputed, strength: f.strength, count: f.count }
        }
      })
    }
  }

  private present(
    ns: K.KnowledgeNamespace,
    document: K.KnowledgeDocument,
    caller: K.KnowledgeCaller
  ): Promise<K.PresentedKnowledgeDocument> {
    return presentKnowledgeDocument({
      ns,
      document,
      caller,
      feedback: this.feedbackStore.view(
        computeFeedbackTarget({ identities: this.identities, caller, ns, document })
      ),
      readOrigin: (originNs, id) => this.rawDoc(originNs, id),
      observeFile: this.observeFile
    })
  }

  async read(
    caller: K.KnowledgeCaller,
    scope: K.KnowledgeScope,
    id: string,
    includeHistorical = false
  ): Promise<K.KnowledgeReadResult> {
    const ns = this.namespace(caller, scope)
    boundedText(id, '条目编号', 300)
    let raw: K.KnowledgeDocument
    try {
      raw = await this.rawDoc(ns, id)
    } catch (error) {
      if (error instanceof Error && error.message === `document not found: ${id}`) {
        throw new MemoryError('此知识条目不在当前可见范围内，或已不存在', 404)
      }
      throw error
    }
    const document = await this.present(ns, raw, caller)
    if (!document.current && !includeHistorical) {
      delete document.body
      document.requiresHistoricalRead = true
    }
    const snapshot = (await this.snapshot(ns)).value
    if (!matchesSnapshotDocument(snapshot, document)) {
      throw new MemoryError('知识读取期间发生变化，请重新读取', 409)
    }
    return { revision: contentRevision(snapshot), document }
  }

  async search(
    caller: K.KnowledgeCaller,
    scope: K.KnowledgeScope,
    query: string,
    includeHistorical = false
  ): Promise<K.KnowledgeSearchResult> {
    const ns = this.namespace(caller, scope)
    const result = await this.call<K.KnowledgeSearchRawValue>(ns, 'search', {
      query: boundedText(query, '关键词', 256),
      limit: 20,
      includeArchived: includeHistorical
    })
    const matches = await Promise.all(
      result.value.results
        .filter((d) => isExportableDocument(ns, d))
        .map(async (d) => {
          const item = await this.present(ns, d, caller)
          const lexicalScore = typeof d.score === 'number' && Number.isFinite(d.score) ? d.score : 0
          return { ...item, relevance: lexicalScore, rank: rankMemoryMatch(lexicalScore, item.feedback) }
        })
    )
    const snapshot = (await this.snapshot(ns)).value
    if (matches.some((d) => !matchesSnapshotDocument(snapshot, d))) {
      throw new MemoryError('知识查询期间发生变化，请重新查询', 409)
    }
    return {
      scope,
      revision: contentRevision(snapshot),
      results: matches
        .filter((d) => includeHistorical || d.current)
        .sort((a, b) => b.rank - a.rank || b.relevance - a.relevance),
      excludedHistorical: includeHistorical ? 0 : matches.filter((d) => !d.current).length
    }
  }

  async searchConversation(
    caller: K.KnowledgeCaller,
    query: string,
    offset = 0,
    cursor?: string,
    revision?: string,
    signal = new AbortController().signal
  ): Promise<K.KnowledgeConversationSearchResult> {
    return searchConversationNotes(
      this.host(),
      this.conversationSearch,
      caller,
      query,
      offset,
      cursor,
      revision,
      signal
    )
  }

  async write(
    caller: K.KnowledgeCaller,
    scope: K.KnowledgeScope,
    args: K.KnowledgeWriteArgs,
    origin?: K.KnowledgeOrigin,
    sourceAuthor?: K.KnowledgeAuthor,
    migration?: K.KnowledgeOrigin
  ): Promise<K.KnowledgeWriteResult> {
    const ns = this.namespace(caller, scope)
    const key = boundedText(args.key, '知识主题', 160)
    const body = boundedText(args.body, '知识正文', 64000)
    const snapshot = await this.snapshot(ns)
    const currentRev = contentRevision(snapshot.value)
    if (currentRev !== args.revision) {
      throw new MemoryError('知识已经变化，请先 catalog 读取 CONTROL.revision 后再修改', 409)
    }
    const matches = snapshot.value.documents.filter((d) => d.status === 'active' && d.title === key)
    if (matches.length > 1) {
      throw new MemoryError('主题存在重复记录，请先整理为单一现行条目', 409)
    }
    const old = matches[0]
    const oldMetadata = old ? unwrapEnvelope(await this.rawDoc(ns, old.id)).metadata : undefined
    const blockedLegacy =
      !ns.conversation && legacyConversationTitle(key) && !origin && !oldMetadata?.sharedBy
    if (blockedLegacy) {
      throw new MemoryError('此主题属于人格交流记忆，请通过对应聊天的记忆入口修改', 403)
    }
    const fallbackSources = old ? unwrapEnvelope(await this.rawDoc(ns, old.id)).metadata.sources : []
    const mutation = await prepareKnowledgeMutation({
      caller,
      key,
      body,
      args,
      fallbackSources,
      old,
      oldMetadata,
      origin,
      sourceAuthor,
      migration,
      observeFile: this.observeFile,
      readEvidence: this.readEvidence
    })
    if (digest(this.namespace(caller, scope)) !== digest(ns)) {
      throw new MemoryError('保存期间知识受众已变化，未写入', 409)
    }
    if (ns.conversation) {
      await invalidateMigratedSource(this.host(), oldMetadata?.migration)
    }
    let result: K.KnowledgeManageResponse<K.KnowledgeMutateValue>
    try {
      result = await this.call<K.KnowledgeMutateValue>(ns, 'mutate', mutation, snapshot.revision)
    } catch (error: unknown) {
      // Native search updates access timestamps. Retry only its pre-commit CAS rejection, never an uncertain write.
      const isConflict = error instanceof Error && error.name === 'DocumentConflictError'
      if (!isConflict) {
        throw error
      }
      const latest = await this.snapshot(ns)
      const latestRev = contentRevision(latest.value)
      if (latestRev !== args.revision) {
        throw new MemoryError('知识已经变化，请先 catalog 读取 CONTROL.revision 后再修改', 409)
      }
      result = await this.call<K.KnowledgeMutateValue>(ns, 'mutate', mutation, latest.revision)
    }
    return {
      revision: contentRevision(result.value.snapshot),
      document: await this.present(ns, result.value.document, caller)
    }
  }

  async share(
    caller: K.KnowledgeCaller,
    from: K.KnowledgeScope,
    id: string,
    to: K.KnowledgeScope,
    revision: string,
    expectedSourceRevision: number
  ): Promise<K.KnowledgeWriteResult> {
    return shareKnowledgeDocument(this.host(), caller, from, id, to, revision, expectedSourceRevision)
  }

  async archive(
    caller: K.KnowledgeCaller,
    scope: K.KnowledgeScope,
    id: string,
    revision: string,
    documentRevision: number
  ): Promise<K.KnowledgeWriteResult> {
    const ns = this.namespace(caller, scope)
    const current = await this.snapshot(ns)
    const currentRev = contentRevision(current.value)
    if (currentRev !== revision) {
      throw new MemoryError('知识已经变化，请刷新后再归档', 409)
    }
    const target = current.value.documents.find((row) => row.id === id)
    if (target) {
      const document = await this.rawDoc(ns, id)
      assertReadableDocument(ns, document)
      if (ns.conversation) {
        await invalidateMigratedSource(this.host(), unwrapEnvelope(document).metadata.migration)
      }
    }
    const result = await this.call<K.KnowledgeMutateValue>(
      ns,
      'archive',
      { id, documentRevision, summary: '由用户归档，不再用于当前结论。' },
      current.revision
    )
    return {
      revision: contentRevision(result.value.snapshot),
      document: await this.present(ns, result.value.document, caller)
    }
  }

  async dispose(): Promise<void> {
    this.conversationSearch.clear()
    for (const runtime of this.runtimes.values()) {
      await runtime.dispose?.()
    }
    this.runtimes.clear()
    this.feedbackStore.close()
  }
}
