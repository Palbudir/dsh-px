import { MemoryError, projectKey, publicSession, type MemoryStore } from '../persona/store'
import type { DocumentSearchPager } from './document-search'
import {
  boundedText,
  contentRevision,
  conversationNotePrefix,
  digest,
  unwrapEnvelope
} from './knowledge-envelope'
import type * as K from './knowledge-types'

export function resolveStandardNamespace(
  identities: MemoryStore,
  caller: K.KnowledgeCaller,
  scope: K.KnowledgeScope
): K.KnowledgeNamespace {
  const binding = identities.read().bindings[caller.sessionId]
  const isPrivate = scope === 'persona' || scope === 'persona-project'
  const isProject = scope === 'project' || scope === 'persona-project'
  if (publicSession(binding) && isPrivate) {
    throw new MemoryError('公共聊天不能读取人格私有知识', 403)
  }
  if (isPrivate && (!binding || binding.pending)) {
    throw new MemoryError('请先建立当前会话人格', 409)
  }
  const rawProject =
    publicSession(binding) && binding.channel?.workspace ? binding.channel.workspace : caller.project
  const project = projectKey(rawProject)
  if (isProject && !project) {
    throw new MemoryError('此范围需要当前项目目录')
  }
  return {
    scope,
    ...(isPrivate ? { personaId: binding.personaId } : {}),
    ...(isProject ? { project: project! } : {})
  }
}

export function resolveConversationNamespace(
  identities: MemoryStore,
  caller: K.KnowledgeCaller
): K.KnowledgeNamespace {
  const state = identities.read()
  const binding = state.bindings[caller.sessionId]
  const channel = binding?.channel
  const persona = state.personas.find((row) => row.id === binding?.personaId)
  if (
    !binding ||
    binding.pending ||
    !publicSession(binding) ||
    !channel?.workspace ||
    projectKey(caller.project) !== projectKey(channel.workspace) ||
    !persona ||
    (caller.actor !== 'human' && (persona.archived || !persona.memoryEnabled))
  ) {
    throw new MemoryError('交流记忆调用范围已变化或已关闭', 403)
  }
  return {
    scope: 'project',
    personaId: binding.personaId,
    project: projectKey(channel.workspace)!,
    conversation: { provider: channel.provider, accountId: channel.accountId, id: channel.conversationId }
  }
}

export async function prepareConversationMigration(
  host: K.ConversationKnowledgeHost,
  migrations: Map<string, Promise<void>>,
  caller: K.KnowledgeCaller,
  topicPrefix: string
): Promise<void> {
  const target = host.namespace(caller, 'project')
  if (
    !target.conversation ||
    topicPrefix !== conversationNotePrefix(target.conversation.provider, target.personaId!)
  ) {
    throw new MemoryError('交流记忆迁移范围无效', 403)
  }
  // Only QQ had legacy project-level notes. New providers start in their own namespace directly.
  if (target.conversation.provider !== 'qq') {
    return
  }
  const key = digest(target)
  const active = migrations.get(key)
  if (active) {
    return active
  }
  const work = migrateConversationNotes(host, caller, target, topicPrefix).finally(() => {
    const current = migrations.get(key)
    if (current === work) {
      migrations.delete(key)
    }
  })
  migrations.set(key, work)
  return work
}

export async function migrateConversationNotes(
  host: K.ConversationKnowledgeHost,
  caller: K.KnowledgeCaller,
  target: K.KnowledgeNamespace,
  topicPrefix: string
): Promise<void> {
  const originNs = host.namespace({ ...caller }, 'project')
  const initial = await host.snapshot(originNs)
  const pending = initial.value.documents.filter(
    (row) => row.status === 'active' && row.title.startsWith(topicPrefix)
  )
  let copied = 0
  let remaining = 0
  for (const row of pending) {
    const source = await host.rawDoc(originNs, row.id)
    const { metadata, body } = unwrapEnvelope(source)
    if (metadata.sharedBy) {
      continue
    }
    let observation: { kind?: unknown; version?: unknown }
    try {
      observation = JSON.parse(body) as { kind?: unknown; version?: unknown }
    } catch {
      throw new MemoryError('旧交流记忆格式需要检查；原记录已保留', 409)
    }
    if (observation.kind !== 'conversation-observation' || observation.version !== 1) {
      throw new MemoryError('旧交流记忆类型需要检查；原记录已保留', 409)
    }
    const destination = await host.snapshot(target)
    const existing = destination.value.documents.find(
      (doc) => doc.title === source.title && doc.status === 'active'
    )
    const migration: K.KnowledgeOrigin = {
      ...originNs,
      id: source.id,
      revision: source.revision,
      contentHash: source.contentHash
    }
    if (existing) {
      const existingDoc = await host.rawDoc(target, existing.id)
      const migrated = unwrapEnvelope(existingDoc).metadata.migration
      if (
        !migrated ||
        migrated.id !== source.id ||
        migrated.revision !== source.revision ||
        migrated.contentHash !== source.contentHash
      ) {
        throw new MemoryError('新旧交流记忆均有变化，请核对后合并；未覆盖任一原文', 409)
      }
    } else {
      if (copied >= 32) {
        remaining++
        continue
      }
      await host.write(
        caller,
        'project',
        {
          key: source.title,
          body,
          sources: metadata.sources,
          revision: contentRevision(destination.value)
        },
        undefined,
        metadata.author ?? { kind: 'unknown', at: source.updatedAt },
        migration
      )
      copied++
    }
    const current = await host.snapshot(originNs)
    const latest = current.value.documents.find((doc) => doc.id === source.id)
    if (
      latest?.status !== 'active' ||
      latest.revision !== source.revision ||
      latest.contentHash !== source.contentHash
    ) {
      throw new MemoryError('旧交流记忆在迁移期间变化，已保留副本，请重新核对', 409)
    }
    // Keep a hidden provenance anchor for already-authorized shared copies. A later
    // correction/archive of the private record invalidates the anchor first.
  }
  if (remaining) {
    throw new MemoryError('已迁移一批交流记忆，请再次读取以继续；原记录保留', 409)
  }
}

export async function invalidateMigratedSource(
  host: K.ConversationKnowledgeHost,
  origin?: K.KnowledgeOrigin
): Promise<void> {
  if (!origin) {
    return
  }
  const { id, revision, contentHash, ...ns } = origin
  const source = await host.snapshot(ns)
  const row = source.value.documents.find((item) => item.id === id)
  if (!row || row.status !== 'active') {
    return
  }
  if (row.revision !== revision || row.contentHash !== contentHash) {
    throw new MemoryError('迁移来源已有其他修改，请核对后再纠正；原件保留', 409)
  }
  await host.call(
    ns,
    'archive',
    { id, documentRevision: revision, summary: '人格交流记忆已有更新，旧共享依据不再作为当前结论。' },
    source.revision
  )
}

export async function findConversationAlias(
  host: K.ConversationKnowledgeHost,
  caller: K.KnowledgeCaller,
  id: string
): Promise<string | undefined> {
  boundedText(id, '交流记忆编号', 300)
  const ns = host.namespace(caller, 'project')
  if (!ns.conversation) {
    throw new MemoryError('交流记忆范围无效', 403)
  }
  const snapshot = await host.snapshot(ns)
  for (const row of snapshot.value.documents) {
    const doc = await host.rawDoc(ns, row.id)
    const migrated = unwrapEnvelope(doc).metadata.migration
    if (migrated?.id === id) {
      return row.id
    }
  }
  return undefined
}

export async function searchConversationNotes(
  host: K.ConversationKnowledgeHost,
  pager: DocumentSearchPager,
  caller: K.KnowledgeCaller,
  query: string,
  offset: number,
  cursor: string | undefined,
  revision: string | undefined,
  signal: AbortSignal
): Promise<K.KnowledgeConversationSearchResult> {
  const ns = host.namespace(caller, 'project')
  if (!ns.conversation) {
    throw new MemoryError('此搜索需要人格交流记忆范围', 403)
  }
  const normalized = boundedText(query, '关键词', 256)
  const catalog = await host.catalog(caller, 'project')
  if (offset > 0 && revision !== catalog.revision) {
    throw new MemoryError('交流记忆目录已变化，请从第一页重新查询', 409)
  }
  const prefix = conversationNotePrefix(ns.conversation.provider, ns.personaId!)
  const candidates = catalog.documents
    .filter(
      (d) => d.status === 'active' && d.healthy !== false && d.key.startsWith(prefix) && !d.feedback.disputed
    )
    .map((d, order) => ({
      id: d.id,
      revision: d.revision,
      strength: d.feedback.strength,
      updatedAt: d.updatedAt,
      order
    }))
  const signature = digest([
    ns,
    normalized,
    catalog.revision,
    catalog.documents.map((d) => [d.id, d.feedback])
  ])
  const page = await pager.page({
    signature,
    cursor,
    requireCursor: catalog.documents.some((d) => d.feedback.count > 0),
    offset,
    query: normalized,
    scope: { storage: 'workspace', workspaceId: ns.project, sessionId: caller.sessionId },
    sourceKey: 'px-knowledge-' + digest(ns),
    candidates,
    runtime: () => host.runtime(ns),
    signal
  })
  const documents: K.KnowledgeSearchMatch[] = []
  for (const hit of page.rows) {
    signal.throwIfAborted()
    const result = await host.read(caller, 'project', hit.id)
    if (result.revision !== catalog.revision || !result.document.current) {
      throw new MemoryError('交流记忆目录已变化，请重新查询', 409)
    }
    documents.push({ ...result.document, relevance: hit.relevance, rank: hit.rank })
  }
  const after = await host.catalog(caller, 'project')
  const afterSignature = digest([
    ns,
    normalized,
    after.revision,
    after.documents.map((d) => [d.id, d.feedback])
  ])
  if (afterSignature !== signature || digest(host.namespace(caller, 'project')) !== digest(ns)) {
    throw new MemoryError('交流记忆目录已变化（正文或反馈），请重新查询', 409)
  }
  return {
    revision: catalog.revision,
    documents,
    cursor: page.cursor,
    nextOffset: page.nextOffset,
    partial: page.partial
  }
}
