import type { MemoryJsonValue, MemorySourceRuntime } from 'dsh-mnemon/contracts'
import type { FeedbackKind, PresentedFeedback } from '../memory/memory-feedback'

export const KNOWLEDGE_SCOPES = ['persona', 'persona-project', 'project', 'global'] as const

export type KnowledgeScope = (typeof KNOWLEDGE_SCOPES)[number]

export const SCOPE_LABELS: Record<KnowledgeScope, string> = {
  persona: '人格私有',
  'persona-project': '人格 × 项目',
  project: '项目共享',
  global: '全局共享'
}

export interface KnowledgeCaller {
  sessionId: string
  project?: string
  actor?: 'human' | 'model'
}

export interface FileReference {
  path: string
  version: string
  observedAt: string
}

export interface KnowledgeNamespace {
  scope: KnowledgeScope
  personaId?: string
  project?: string
  conversation?: { provider: string; accountId: string; id: string }
}

export interface KnowledgeOrigin extends KnowledgeNamespace {
  id: string
  revision: number
  contentHash: string
}

export interface KnowledgeEventRef {
  sessionId: string
  seq: number
  kind: string
  eventHash: string
  time: number | null
}

export interface KnowledgeAuthor {
  kind: 'human' | 'model' | 'unknown'
  at: string
}

export interface KnowledgeEnvelope {
  schema: 1
  sources: FileReference[]
  events?: KnowledgeEventRef[]
  author?: KnowledgeAuthor
  sharedBy?: { kind: 'human' | 'model'; at: string }
  origin?: KnowledgeOrigin
  previous?: { revision: number; contentHash: string }
  migration?: KnowledgeOrigin
}

export interface KnowledgeDocument {
  id: string
  title: string
  content: string
  revision: number
  contentHash: string
  status: string
  updatedAt: string
  sourcePaths: string[]
  sessionIds: string[]
}

export interface KnowledgeSnapshotDocument {
  id: string
  title: string
  revision: number
  contentHash: string
  status: string
  updatedAt: string
  healthy?: boolean
}

export interface KnowledgeSnapshotValue {
  documents: KnowledgeSnapshotDocument[]
}

export interface KnowledgeManageResponse<T> {
  revision: string
  value: T
}

export interface KnowledgeSearchRawValue {
  results: Array<KnowledgeDocument & { score?: number }>
}

export interface KnowledgeMutateValue {
  snapshot: KnowledgeSnapshotValue
  document: KnowledgeDocument
}

export interface KnowledgeCatalogFeedback {
  confirmed: boolean
  disputed: boolean
  strength: number
  count: number
}

export interface KnowledgeCatalogEntry {
  id: string
  key: string
  revision: number
  contentHash: string
  status: string
  updatedAt: string
  healthy?: boolean
  feedback: KnowledgeCatalogFeedback
}

export interface KnowledgeCatalogResult {
  scope: KnowledgeScope
  label: string
  revision: string
  documents: KnowledgeCatalogEntry[]
}

export interface KnowledgeSourceFileView extends FileReference {
  state: string
}

export interface PresentedKnowledgeDocument {
  id: string
  key: string
  scope: KnowledgeScope
  revision: number
  contentHash: string
  status: string
  current: boolean
  feedback: PresentedFeedback
  sourceState: string
  body?: string
  requiresHistoricalRead?: boolean
  updatedAt?: string
  sources: KnowledgeSourceFileView[]
  events: KnowledgeEventRef[]
  author: { kind: 'human' | 'model' | 'unknown'; at?: string }
  sourceMeaning: string
  previous?: { revision: number; contentHash: string }
  sharedFrom?: { scope: KnowledgeScope; revision: number }
}

export interface KnowledgeReadResult {
  revision: string
  document: PresentedKnowledgeDocument
}

export interface KnowledgeSearchMatch extends PresentedKnowledgeDocument {
  relevance: number
  rank: number
}

export interface KnowledgeSearchResult {
  scope: KnowledgeScope
  revision: string
  results: KnowledgeSearchMatch[]
  excludedHistorical: number
}

export interface KnowledgeConversationSearchResult {
  revision: string
  documents: KnowledgeSearchMatch[]
  cursor: string
  nextOffset: number | null
  partial: boolean
}

export interface KnowledgeWriteArgs {
  key: string
  body: string
  revision: string
  sources?: FileReference[]
  sourcePaths?: string[]
  sourceEvents?: Array<{ sessionId: string; seq: number }>
}

export interface KnowledgeWriteResult {
  revision: string
  document: PresentedKnowledgeDocument
}

export interface KnowledgeFeedbackInput {
  id: string
  documentRevision: number
  kind: FeedbackKind
  reason: string
  evidence?: { sessionId: string; seq: number }
}

export interface KnowledgeFeedbackResult {
  duplicate: boolean
  feedback: PresentedFeedback
  revision: string
  document: PresentedKnowledgeDocument
}

export type KnowledgeObserveFileFn = (
  caller: KnowledgeCaller,
  path: string
) => Promise<FileReference | undefined>

export type KnowledgeReadEvidenceFn = (
  caller: KnowledgeCaller,
  source: string,
  seq: number,
  signal?: AbortSignal
) => Promise<unknown>

export interface ConversationKnowledgeHost {
  namespace: (caller: KnowledgeCaller, scope: KnowledgeScope) => KnowledgeNamespace
  snapshot: (ns: KnowledgeNamespace) => Promise<KnowledgeManageResponse<KnowledgeSnapshotValue>>
  rawDoc: (ns: KnowledgeNamespace, id: string) => Promise<KnowledgeDocument>
  call: <T>(
    ns: KnowledgeNamespace,
    operation: string,
    input?: MemoryJsonValue,
    revision?: string
  ) => Promise<KnowledgeManageResponse<T>>
  runtime: (ns: KnowledgeNamespace) => Promise<MemorySourceRuntime>
  catalog: (caller: KnowledgeCaller, scope: KnowledgeScope) => Promise<KnowledgeCatalogResult>
  read: (
    caller: KnowledgeCaller,
    scope: KnowledgeScope,
    id: string,
    includeHistorical?: boolean
  ) => Promise<KnowledgeReadResult>
  write: (
    caller: KnowledgeCaller,
    scope: KnowledgeScope,
    args: KnowledgeWriteArgs,
    origin?: KnowledgeOrigin,
    sourceAuthor?: KnowledgeAuthor,
    migration?: KnowledgeOrigin
  ) => Promise<KnowledgeWriteResult>
  present: (
    ns: KnowledgeNamespace,
    document: KnowledgeDocument,
    caller: KnowledgeCaller
  ) => Promise<PresentedKnowledgeDocument>
}
