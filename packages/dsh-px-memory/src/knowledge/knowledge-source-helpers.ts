import { createHash } from 'node:crypto'
import type {
  MemoryEvidenceItem,
  MemoryJsonValue,
  MemoryOperationScope,
  MemorySourceManifest
} from 'dsh-mnemon/contracts'
import {
  KnowledgeBank,
  KNOWLEDGE_SCOPES,
  type KnowledgeCaller,
  type KnowledgeCatalogEntry,
  type KnowledgeCatalogResult,
  type KnowledgeFeedbackInput,
  type KnowledgeScope,
  type KnowledgeSearchMatch,
  type PresentedKnowledgeDocument
} from './knowledge'
import type { FeedbackKind, PresentedFeedback } from '../memory/memory-feedback'
import { MemoryError } from '../persona/store'

export interface KnowledgeActionInput {
  action?: 'catalog' | 'search' | 'read' | 'write' | 'share' | 'archive' | 'feedback' | string
  scope?: 'visible' | KnowledgeScope | string
  kind?: FeedbackKind
  reason?: string
  evidence?: { sessionId: string; seq: number }
  query?: string
  id?: string
  key?: string
  body?: string
  revision?: string
  documentRevision?: number
  targetScope?: KnowledgeScope
  historical?: boolean
  offset?: number
  sourcePaths?: string[]
  sourceEvents?: Array<{ sessionId: string; seq: number }>
  [key: string]: unknown
}

export interface KnowledgeQueryRow {
  id: string
  key: string
  revision: number
  status: string
  scope?: KnowledgeScope
  body?: string
  current?: boolean
  sourceState?: string
  requiresHistoricalRead?: boolean
  author?: { kind: 'human' | 'model' | 'unknown'; at?: string }
  sourceMeaning?: string
  sources?: Array<{ path: string; version: string; observedAt: string; state: string }>
  events?: Array<{ sessionId: string; seq: number; kind: string; eventHash: string; time: number | null }>
  feedback?: { confirmed: boolean; disputed: boolean; strength: number; count: number }
}

export interface KnowledgeActionResult {
  scope?: KnowledgeScope | 'visible'
  label?: string
  revision?: string
  revisions?: Record<string, string>
  documents?: Array<KnowledgeCatalogEntry & { scope?: KnowledgeScope }>
  results?: Array<KnowledgeSearchMatch & { scope?: KnowledgeScope }>
  excludedHistorical?: number
  document?: PresentedKnowledgeDocument
  duplicate?: boolean
  feedback?: PresentedFeedback
}

export type KnowledgeAuthorizeFn = (
  caller: KnowledgeCaller,
  input: KnowledgeActionInput,
  signal?: AbortSignal
) => Promise<void>

const KNOWLEDGE_PROPERTIES: Record<string, MemoryJsonValue> = {
  action: { type: 'string', enum: ['catalog', 'search', 'read', 'write', 'share', 'archive', 'feedback'] },
  kind: { type: 'string', enum: ['confirmed', 'useful', 'not-applicable', 'disputed'] },
  reason: { type: 'string', maxLength: 1000 },
  evidence: {
    type: 'object',
    additionalProperties: false,
    required: ['sessionId', 'seq'],
    properties: { sessionId: { type: 'string', maxLength: 200 }, seq: { type: 'integer', minimum: 0 } }
  },
  scope: { type: 'string', enum: ['visible', ...KNOWLEDGE_SCOPES] },
  query: { type: 'string', maxLength: 256 },
  id: { type: 'string' },
  key: { type: 'string', maxLength: 160 },
  body: { type: 'string', maxLength: 64000 },
  revision: { type: 'string' },
  documentRevision: { type: 'integer', minimum: 1 },
  targetScope: { type: 'string', enum: [...KNOWLEDGE_SCOPES] },
  historical: { type: 'boolean' },
  offset: { type: 'integer', minimum: 0 },
  sourcePaths: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 4096 } },
  sourceEvents: {
    type: 'array',
    maxItems: 12,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'seq'],
      properties: { sessionId: { type: 'string', maxLength: 200 }, seq: { type: 'integer', minimum: 0 } }
    }
  }
}

export const KNOWLEDGE_INPUT = {
  type: 'object',
  required: ['action', 'scope'],
  additionalProperties: false,
  properties: KNOWLEDGE_PROPERTIES
}

function buildSchema(keys: string[], required: string[]): MemoryJsonValue {
  const entries = keys.map((k): [string, MemoryJsonValue] => [k, KNOWLEDGE_PROPERTIES[k]])
  return {
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(entries),
    required
  }
}

function isKnowledgeScope(value: unknown): value is KnowledgeScope {
  return typeof value === 'string' && (KNOWLEDGE_SCOPES as readonly string[]).includes(value)
}

export const KNOWLEDGE_SOURCE_MANIFEST: MemorySourceManifest = {
  apiVersion: 'dsh-mnemon/v1',
  kind: 'source',
  typeId: 'px-knowledge',
  packageName: 'dsh-px-memory',
  role: 'narrative',
  capabilities: ['status', 'project', 'search', 'read', 'write', 'archive'],
  consistency: 'namespace-pinned-live-read',
  routes: [
    {
      id: 'catalog',
      description:
        '列出知识主题并返回写入用的字符串 revision；空库也返回 CONTROL 版本。scope 可用 visible 联合查询。',
      capability: 'read',
      inputSchema: buildSchema(['scope'], []),
      maxCalls: 4,
      maxResults: 20,
      maxCharacters: 16000
    },
    {
      id: 'search',
      description: '用1-3个关键词搜索现行知识，默认 visible 一次搜索可见范围；不要拼很多中英近义词。',
      capability: 'search',
      inputSchema: buildSchema(['scope', 'query', 'historical'], ['query']),
      maxCalls: 4,
      maxResults: 20,
      maxCharacters: 16000
    },
    {
      id: 'read',
      description:
        '读取结果中的确切 scope、id；长正文按 nextOffset 继续。过时正文仅在 historical=true 时提供。',
      capability: 'read',
      inputSchema: buildSchema(['scope', 'id', 'offset', 'historical'], ['scope', 'id']),
      maxCalls: 8,
      maxResults: 20,
      maxCharacters: 16000
    }
  ],
  actions: [
    {
      id: 'feedback',
      description:
        '记录具体修订的应用反馈：模型只可使用 useful / not-applicable，并引用 persona_history 中的原始事件。成功工具回执只能说明应用有用，不能确认事实；重复检索或模型复述不增加权重。反馈只属于本人格及当前受众，不随共享资料传播。',
      capability: 'write',
      inputSchema: buildSchema(
        ['scope', 'id', 'documentRevision', 'kind', 'reason', 'evidence'],
        ['scope', 'id', 'documentRevision', 'kind', 'reason', 'evidence']
      )
    },
    {
      id: 'write',
      description:
        '创建或纠正一个稳定主题；先 catalog 取得 CONTROL.revision 字符串，不用数字文档版本，不猜版本。',
      capability: 'write',
      inputSchema: buildSchema(
        ['scope', 'key', 'body', 'revision', 'sourcePaths', 'sourceEvents'],
        ['scope', 'key', 'body', 'revision']
      )
    },
    {
      id: 'share',
      description:
        '经明确确认分享知识快照；revision 使用目标范围的 CONTROL.revision，documentRevision 使用来源条目的数字版本。',
      capability: 'write',
      inputSchema: buildSchema(
        ['scope', 'id', 'targetScope', 'revision', 'documentRevision'],
        ['scope', 'id', 'targetScope', 'revision', 'documentRevision']
      )
    },
    {
      id: 'archive',
      description: '归档已撤回的知识，使其不再作为当前结论；需要 CONTROL.revision 和文档的数字版本。',
      capability: 'write',
      inputSchema: buildSchema(
        ['scope', 'id', 'revision', 'documentRevision'],
        ['scope', 'id', 'revision', 'documentRevision']
      )
    }
  ],
  management: {
    label: 'PX 知识',
    description: '人格私有、人格 × 项目、项目共享、全局共享；复用 Mnemon 文档修订与搜索。'
  }
}

export function knowledgeCaller(scope: MemoryOperationScope): KnowledgeCaller {
  return { sessionId: scope.sessionId ?? scope.agentId ?? '', project: scope.workspaceId }
}

export async function knowledgeAction(
  bank: KnowledgeBank,
  caller: KnowledgeCaller,
  rawInput: unknown,
  signal?: AbortSignal
): Promise<KnowledgeActionResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as KnowledgeActionInput) : undefined
  if (!input || (input.scope !== 'visible' && !isKnowledgeScope(input.scope))) {
    throw new MemoryError('请选择有效知识范围')
  }
  if (input.historical !== undefined && typeof input.historical !== 'boolean') {
    throw new MemoryError('历史读取选项无效')
  }
  if (input.scope === 'visible') {
    if (typeof input.action !== 'string' || !['catalog', 'search'].includes(input.action)) {
      throw new MemoryError('联合范围只用于目录和搜索；读取或修改时指定结果的实际范围')
    }
    const revisions: Record<string, string> = {}
    const rows: Array<(KnowledgeCatalogEntry | KnowledgeSearchMatch) & { scope: KnowledgeScope }> = []
    let excludedHistorical = 0
    for (const scope of KNOWLEDGE_SCOPES) {
      try {
        bank.namespace(caller, scope)
      } catch {
        continue
      }
      const value = await knowledgeAction(bank, caller, { ...input, scope })
      revisions[scope] = value.revision ?? ''
      excludedHistorical += value.excludedHistorical ?? 0
      const scopeRows = value.results ?? value.documents ?? []
      rows.push(...scopeRows.map((row) => ({ ...row, scope })))
    }
    if (input.action === 'search') {
      return {
        scope: 'visible',
        revisions,
        results: rows as Array<KnowledgeSearchMatch & { scope: KnowledgeScope }>,
        excludedHistorical
      }
    }
    return {
      scope: 'visible',
      revisions,
      documents: rows as Array<KnowledgeCatalogEntry & { scope: KnowledgeScope }>
    }
  }
  const scope = input.scope
  switch (input.action) {
    case 'catalog':
      return bank.catalog(caller, scope)
    case 'search':
      return bank.search(caller, scope, (input.query ?? '') as string, input.historical === true)
    case 'read':
      return bank.read(caller, scope, input.id as string, input.historical === true)
    case 'write':
      return bank.write(caller, scope, {
        key: input.key as string,
        body: input.body as string,
        revision: input.revision as string,
        sourcePaths: input.sourcePaths,
        sourceEvents: input.sourceEvents
      })
    case 'share':
      return bank.share(
        caller,
        scope,
        input.id as string,
        input.targetScope as KnowledgeScope,
        input.revision as string,
        input.documentRevision as number
      )
    case 'archive':
      return bank.archive(
        caller,
        scope,
        input.id as string,
        input.revision as string,
        input.documentRevision as number
      )
    case 'feedback':
      return bank.feedback(caller, scope, input as unknown as KnowledgeFeedbackInput, signal)
    default:
      throw new MemoryError('知识操作无效')
  }
}

export function knowledgeContractText(instance: string): string {
  return `PX knowledge operations available in the current native Mnemon View (keep these exact IDs after compaction):
Read tool mnemon_view_route: routeId="${instance}/catalog", input={scope:"project"} returns a CONTROL item containing the current string revision, even when empty. Search: routeId="${instance}/search", input={scope:"visible",query:"1-3 key words"}. visible already combines all accessible scopes; use CONTROL.revisions[targetScope] directly and do not recheck every scope. Read: routeId="${instance}/read", input={scope:"project",id:"copy a returned document id",offset:0}. Native action ${instance}/feedback records revision-specific useful/not-applicable observations with original event evidence; it does not confirm facts, alter permissions or turn repeated retrieval into independent evidence.
Write tool mnemon_view_action: offerId="${instance}/write", input={scope:"project",key:"one stable topic",body:"the corrected CURRENT statement",revision:"copy CONTROL.revision exactly"}. For an explicit save to a named scope/key: catalog that scope ONCE, write, then read the returned id if verification was requested. Do not repeatedly search other scopes or old archives before this write; uniqueness is per scope and write updates the existing exact key. Never put a version number in a new topic key. The string store revision is NOT the numeric document revision. Do not guess IDs or revisions; after a real conflict call catalog again. Other native offers are ${instance}/share and ${instance}/archive. Private scopes are persona/persona-project; shared scopes project/global. Historical or stale records are not current facts. Task progress stays in the work ledger, not knowledge. Read-only permissions remain enforced by native Mnemon.`
}

/** Mnemon search touches access timestamps in its write-CAS token. Prompt identity follows content, not read activity. */
export function hashKnowledgeRevision(rows: KnowledgeCatalogResult[]): string {
  const payload = rows.map((r) => [
    r.scope,
    r.documents.map((d) => [d.id, d.revision, d.contentHash, d.status, d.healthy, d.feedback])
  ])
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function formatKnowledgeQueryItems(
  input: KnowledgeActionInput,
  value: KnowledgeActionResult,
  limit: number,
  maxResults: number
): { items: MemoryEvidenceItem[]; truncated: boolean } {
  const rows: KnowledgeQueryRow[] = value.document
    ? [value.document]
    : (value.results ?? value.documents ?? [])
  const scopeName = typeof input.scope === 'string' ? input.scope : 'visible'
  const control = JSON.stringify({
    kind: 'CONTROL',
    scope: scopeName,
    ...(value.revision ? { revision: value.revision } : { revisions: value.revisions }),
    matches: rows.length,
    excludedHistorical: value.excludedHistorical ?? 0,
    instruction: value.revision
      ? 'Use this exact string revision for writes; document revision is a different numeric value.'
      : 'Use revisions[targetScope] for a write; visible already searched all accessible scopes, so do not repeat four scope queries.'
  })
  if (control.length > limit) {
    throw new MemoryError('知识结果预算太小，无法返回完整版本信息')
  }
  let remaining = limit - control.length
  let truncated = rows.length > maxResults - 1
  const items: MemoryEvidenceItem[] = [
    { id: '@px-control', text: control, provenance: { kind: 'control', scope: scopeName } }
  ]
  for (const row of rows.slice(0, maxResults - 1)) {
    if (remaining <= 0) {
      truncated = true
      break
    }
    const body =
      typeof row.body === 'string'
        ? row.body
        : JSON.stringify({
            id: row.id,
            key: row.key,
            status: row.status,
            current: row.current,
            sourceState: row.sourceState,
            requiresHistoricalRead: row.requiresHistoricalRead
          })
    const offset = input.action === 'read' ? (input.offset ?? 0) : 0
    const max = Math.min(remaining, input.action === 'read' ? 12000 : 2000)
    const text = body.slice(offset, offset + max)
    const nextOffset = offset + text.length < body.length ? offset + text.length : null
    remaining -= text.length
    truncated ||= nextOffset !== null
    const provenance = {
      scope: row.scope ?? scopeName,
      key: row.key,
      historical: input.historical === true,
      current: row.current ?? null,
      sourceState: row.sourceState ?? 'catalog',
      author: row.author ?? { kind: 'unknown' },
      sourceMeaning: row.sourceMeaning ?? null,
      nextOffset,
      totalCharacters: body.length,
      sources: row.sources ?? [],
      events: row.events ?? [],
      feedback: row.feedback
        ? {
            confirmed: row.feedback.confirmed,
            disputed: row.feedback.disputed,
            strength: row.feedback.strength,
            count: row.feedback.count
          }
        : null
    } as unknown as MemoryJsonValue
    items.push({
      id: row.id,
      text,
      revision: String(row.revision),
      provenance
    })
  }
  return { items, truncated }
}
