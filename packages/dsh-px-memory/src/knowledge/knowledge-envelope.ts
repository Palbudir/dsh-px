import { createHash } from 'node:crypto'
import type { MemoryJsonValue } from 'dsh-mnemon/contracts'
import { MemoryError, publicSession, type MemoryStore } from '../persona/store'
import {
  MemoryFeedback,
  feedbackHash,
  prepareFeedback,
  presentFeedback,
  type FeedbackView
} from '../memory/memory-feedback'
import { KNOWLEDGE_SCOPES } from './knowledge-types'
import type * as K from './knowledge-types'

const ENVELOPE_PREFIX = '<!-- dsh-px-knowledge:'

interface EvidenceRecordLike {
  source?: unknown
  eventHash?: unknown
  kind?: unknown
  time?: unknown
}

function asEvidenceRecord(value: unknown): EvidenceRecordLike | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  return value as EvidenceRecordLike
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function contentRevision(snapshot: K.KnowledgeSnapshotValue): string {
  return digest(
    snapshot.documents.map((d) => [d.id, d.revision, d.contentHash, d.title, d.status, d.healthy])
  )
}

export function unwrapEnvelope(document: K.KnowledgeDocument): {
  metadata: K.KnowledgeEnvelope
  body: string
} {
  const end = document.content.indexOf(' -->\n')
  if (!document.content.startsWith(ENVELOPE_PREFIX) || end < 0) {
    throw new MemoryError('知识来源信息缺失，请检查此条目的原文', 409)
  }
  let metadata: K.KnowledgeEnvelope
  try {
    metadata = JSON.parse(document.content.slice(ENVELOPE_PREFIX.length, end)) as K.KnowledgeEnvelope
  } catch {
    throw new MemoryError('知识来源信息无效', 409)
  }
  if (metadata.schema !== 1 || !Array.isArray(metadata.sources)) {
    throw new MemoryError('知识版本格式不受支持', 409)
  }
  return { metadata, body: document.content.slice(end + 5) }
}

export function wrapEnvelope(metadata: K.KnowledgeEnvelope, body: string): string {
  return ENVELOPE_PREFIX + JSON.stringify(metadata) + ' -->\n' + body
}

export function boundedText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new MemoryError(`${label}为空或超过限制`)
  }
  return value.trim()
}

export function validateNamespace(ns: K.KnowledgeNamespace): void {
  if (!ns || !KNOWLEDGE_SCOPES.includes(ns.scope)) {
    throw new MemoryError('知识来源范围无效', 409)
  }
  const privateScope = ns.scope === 'persona' || ns.scope === 'persona-project' || !!ns.conversation
  const projectScope = ns.scope === 'project' || ns.scope === 'persona-project'
  if (
    privateScope !==
      (typeof ns.personaId === 'string' && ns.personaId.length > 0 && ns.personaId.length <= 200) ||
    projectScope !== (typeof ns.project === 'string' && ns.project.length > 0)
  ) {
    throw new MemoryError('知识来源身份无效', 409)
  }
  if (
    ns.conversation &&
    (ns.scope !== 'project' ||
      [ns.conversation.provider, ns.conversation.accountId, ns.conversation.id].some(
        (value) => typeof value !== 'string' || !value || value.length > 200
      ))
  ) {
    throw new MemoryError('交流记忆来源身份无效', 409)
  }
}

export function computeFeedbackTarget(options: {
  identities: MemoryStore
  caller: K.KnowledgeCaller
  ns: K.KnowledgeNamespace
  document: Pick<K.KnowledgeDocument, 'id' | 'revision' | 'contentHash'>
}): string {
  const { identities, caller, ns, document } = options
  const binding = identities.read().bindings[caller.sessionId]
  if (!binding || binding.pending) {
    return ''
  }
  const audience = publicSession(binding)
    ? {
        provider: binding.channel!.provider,
        accountId: binding.channel!.accountId,
        conversationId: binding.channel!.conversationId
      }
    : 'private'
  return feedbackHash([ns, document.id, document.revision, document.contentHash, binding.personaId, audience])
}

export function legacyConversationTitle(title: unknown): boolean {
  return typeof title === 'string' && /^QQ 经历 \/ [^/]{1,200} \/ /.test(title)
}

export const conversationNotePrefix = (provider: string, personaId: string): string =>
  provider === 'qq' ? `QQ 经历 / ${personaId} / ` : `渠道经历 / ${provider} / ${personaId} / `

export function isExportableDocument(
  ns: K.KnowledgeNamespace,
  document: Pick<K.KnowledgeDocument, 'title'> & Partial<K.KnowledgeDocument>
): boolean {
  if (ns.conversation || !legacyConversationTitle(document.title)) {
    return true
  }
  try {
    return !!unwrapEnvelope(document as K.KnowledgeDocument).metadata.sharedBy
  } catch {
    return false
  }
}

export function assertReadableDocument(
  ns: K.KnowledgeNamespace,
  document: Pick<K.KnowledgeDocument, 'title'> & Partial<K.KnowledgeDocument>
): void {
  if (!isExportableDocument(ns, document)) {
    throw new MemoryError('此条目属于人格交流记忆，请从对应聊天的记忆入口读取', 403)
  }
}

export function matchesSnapshotDocument(
  snapshot: K.KnowledgeSnapshotValue,
  doc: Pick<K.PresentedKnowledgeDocument, 'id' | 'revision' | 'contentHash' | 'status'>
): boolean {
  return snapshot.documents.some(
    (now) =>
      now.id === doc.id &&
      now.revision === doc.revision &&
      now.contentHash === doc.contentHash &&
      now.status === doc.status
  )
}

export async function presentKnowledgeDocument(options: {
  ns: K.KnowledgeNamespace
  document: K.KnowledgeDocument
  caller: K.KnowledgeCaller
  feedback: FeedbackView
  readOrigin: (originNs: K.KnowledgeNamespace, id: string) => Promise<K.KnowledgeDocument>
  observeFile?: K.KnowledgeObserveFileFn
}): Promise<K.PresentedKnowledgeDocument> {
  const { ns, document, caller, feedback, readOrigin, observeFile } = options
  assertReadableDocument(ns, document)
  const { metadata, body } = unwrapEnvelope(document)
  let stale = false
  let sourceState = 'original'
  if (metadata.origin) {
    const { id, revision, contentHash, ...originNs } = metadata.origin
    try {
      const original = await readOrigin(originNs, id)
      stale =
        original.status !== 'active' || original.revision !== revision || original.contentHash !== contentHash
      sourceState = stale ? 'shared-source-changed' : 'shared-snapshot'
    } catch {
      stale = true
      sourceState = 'shared-source-unavailable'
    }
  }
  const sourceFiles: K.KnowledgeSourceFileView[] = []
  for (const source of metadata.sources) {
    let state = 'unavailable'
    try {
      const current = await observeFile?.(caller, source.path)
      state = !current ? 'missing' : current.version === source.version ? 'current' : 'changed'
    } catch {
      // Keep default unavailable state when file observation fails.
    }
    sourceFiles.push({ ...source, state })
    if (state !== 'current') {
      stale = true
      sourceState = 'file-source-' + state
    }
  }
  return {
    id: document.id,
    key: document.title,
    scope: ns.scope,
    revision: document.revision,
    contentHash: document.contentHash,
    status: document.status,
    current: document.status === 'active' && !stale && !feedback.disputed,
    feedback: presentFeedback(feedback, caller.actor),
    sourceState,
    body,
    sources: sourceFiles,
    events: metadata.events ?? [],
    author: metadata.author ?? { kind: 'unknown' },
    sourceMeaning: 'File versions track freshness; they do not prove the content supports every claim.',
    previous: metadata.previous,
    sharedFrom: metadata.origin
      ? { scope: metadata.origin.scope, revision: metadata.origin.revision }
      : undefined
  }
}

export async function recordKnowledgeFeedback(options: {
  host: K.ConversationKnowledgeHost
  identities: MemoryStore
  feedbackStore: MemoryFeedback
  caller: K.KnowledgeCaller
  scope: K.KnowledgeScope
  input: K.KnowledgeFeedbackInput
  signal?: AbortSignal
  readEvidence?: K.KnowledgeReadEvidenceFn
}): Promise<K.KnowledgeFeedbackResult> {
  const { host, identities, feedbackStore, caller, scope, input, signal } = options
  const ns = host.namespace(caller, scope)
  const id = boundedText(input.id, '知识编号', 300)
  const actor = caller.actor === 'human' ? 'human' : 'model'
  const before = await host.rawDoc(ns, id)
  assertReadableDocument(ns, before)
  if (before.status !== 'active' || before.revision !== input.documentRevision) {
    throw new MemoryError('知识已变化或归档，请重新读取后反馈', 409)
  }
  const target = computeFeedbackTarget({
    identities,
    caller,
    ns,
    document: before
  })
  if (!target) {
    throw new MemoryError('反馈需要已固定的人格会话', 409)
  }
  const readFn = options.readEvidence
    ? (source: string, seq: number, stop?: AbortSignal) => options.readEvidence!(caller, source, seq, stop)
    : undefined
  const feedback = await prepareFeedback(input, actor, readFn, signal)
  signal?.throwIfAborted()
  const now = await host.rawDoc(ns, id)
  const targetNow = computeFeedbackTarget({
    identities,
    caller,
    ns: host.namespace(caller, scope),
    document: now
  })
  if (
    now.status !== 'active' ||
    now.revision !== before.revision ||
    now.contentHash !== before.contentHash ||
    targetNow !== target
  ) {
    throw new MemoryError('知识或反馈受众已变化，未采纳迟到反馈', 409)
  }
  const result = feedbackStore.record(target, feedback.origin, feedback.entry)
  return {
    ...result,
    feedback: presentFeedback(result.feedback, caller.actor),
    ...(await host.read(caller, scope, id, true))
  }
}

export async function shareKnowledgeDocument(
  host: K.ConversationKnowledgeHost,
  caller: K.KnowledgeCaller,
  from: K.KnowledgeScope,
  id: string,
  to: K.KnowledgeScope,
  revision: string,
  expectedSourceRevision: number
): Promise<K.KnowledgeWriteResult> {
  if (from === to) {
    throw new MemoryError('来源与目标范围相同')
  }
  const ns = host.namespace(caller, from)
  const document = await host.rawDoc(ns, id)
  assertReadableDocument(ns, document)
  if (document.revision !== expectedSourceRevision || document.status !== 'active') {
    throw new MemoryError('来源已经变化，请重新预览后分享', 409)
  }
  const { metadata, body } = unwrapEnvelope(document)
  if (!(await host.present(ns, document, caller)).current) {
    throw new MemoryError('来源不是现行知识，不能继续分享旧副本', 409)
  }
  return host.write(
    caller,
    to,
    { key: document.title, body, revision, sources: metadata.sources },
    metadata.origin ?? { ...ns, id, revision: document.revision, contentHash: document.contentHash },
    metadata.author
  )
}

export async function prepareKnowledgeMutation(options: {
  caller: K.KnowledgeCaller
  key: string
  body: string
  args: K.KnowledgeWriteArgs
  fallbackSources: K.FileReference[]
  old?: K.KnowledgeSnapshotDocument
  oldMetadata?: K.KnowledgeEnvelope
  origin?: K.KnowledgeOrigin
  sourceAuthor?: K.KnowledgeAuthor
  migration?: K.KnowledgeOrigin
  observeFile?: K.KnowledgeObserveFileFn
  readEvidence?: K.KnowledgeReadEvidenceFn
}): Promise<Record<string, MemoryJsonValue>> {
  const { caller, key, body, args, fallbackSources, old, oldMetadata, origin, sourceAuthor, migration } =
    options
  let sources = args.sources ?? fallbackSources
  if (args.sourcePaths !== undefined) {
    const invalidPaths =
      !Array.isArray(args.sourcePaths) || args.sourcePaths.length > 12 || !options.observeFile
    if (invalidPaths) {
      throw new MemoryError('文件来源或原生读取服务不可用')
    }
    sources = await Promise.all(
      args.sourcePaths.map(async (path) => {
        const ref = await options.observeFile!(caller, path)
        if (!ref) {
          throw new MemoryError('来源文件不存在')
        }
        return ref
      })
    )
  }
  if (
    !Array.isArray(sources) ||
    sources.length > 12 ||
    sources.some(
      (s) =>
        typeof s.path !== 'string' ||
        typeof s.version !== 'string' ||
        !Number.isFinite(Date.parse(s.observedAt))
    )
  ) {
    throw new MemoryError('文件版本引用无效')
  }
  let events = oldMetadata?.events
  if (args.sourceEvents !== undefined) {
    const invalidEvents =
      !Array.isArray(args.sourceEvents) || args.sourceEvents.length > 12 || !options.readEvidence
    if (invalidEvents) {
      throw new MemoryError('原始事件引用或读取服务不可用')
    }
    events = []
    for (const ref of args.sourceEvents) {
      const invalidRef =
        !ref || typeof ref.sessionId !== 'string' || !Number.isSafeInteger(ref.seq) || ref.seq < 0
      if (invalidRef) {
        throw new MemoryError('原始事件引用无效')
      }
      const raw = await options.readEvidence!(caller, ref.sessionId, ref.seq)
      const record = asEvidenceRecord(raw)
      if (
        record?.source !== 'native-session-event' ||
        typeof record.eventHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(record.eventHash) ||
        typeof record.kind !== 'string'
      ) {
        throw new MemoryError('原始事件来源无法验证', 409)
      }
      const duplicate = events.some((row) => row.sessionId === ref.sessionId && row.seq === ref.seq)
      if (!duplicate) {
        events.push({
          sessionId: ref.sessionId,
          seq: ref.seq,
          kind: record.kind,
          eventHash: record.eventHash,
          time: typeof record.time === 'number' && Number.isFinite(record.time) ? record.time : null
        })
      }
    }
  }
  const metadata: K.KnowledgeEnvelope = {
    schema: 1,
    sources,
    ...(events ? { events } : {}),
    author:
      sourceAuthor ??
      (origin
        ? { kind: 'unknown', at: new Date().toISOString() }
        : { kind: caller.actor ?? 'model', at: new Date().toISOString() }),
    ...((migration ?? oldMetadata?.migration) ? { migration: migration ?? oldMetadata?.migration } : {}),
    ...(origin ? { sharedBy: { kind: caller.actor ?? 'model', at: new Date().toISOString() } } : {}),
    ...(!origin && legacyConversationTitle(key) && oldMetadata?.sharedBy
      ? { sharedBy: oldMetadata.sharedBy }
      : {}),
    ...(origin ? { origin } : {}),
    ...(old ? { previous: { revision: old.revision, contentHash: old.contentHash } } : {})
  }
  return {
    action: old ? 'update' : 'create',
    ...(old ? { id: old.id } : {}),
    title: key,
    description: '由 PX 管理的现行知识；历史修订不作为当前结论。',
    content: wrapEnvelope(metadata, body),
    sourcePaths: sources.map((s) => s.path),
    sessionIds: caller.sessionId ? [caller.sessionId] : []
  }
}
