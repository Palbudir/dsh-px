import { randomUUID } from 'node:crypto'
import type { MemoryJsonValue, MemoryOperationScope, MemorySourceDefinition } from 'dsh-mnemon/contracts'
import {
  KnowledgeBank,
  KNOWLEDGE_SCOPES,
  type KnowledgeCaller,
  type KnowledgeCatalogResult
} from './knowledge'
import { MemoryError } from '../persona/store'
import {
  KNOWLEDGE_INPUT,
  KNOWLEDGE_SOURCE_MANIFEST,
  formatKnowledgeQueryItems,
  hashKnowledgeRevision,
  knowledgeAction,
  knowledgeCaller,
  knowledgeContractText,
  type KnowledgeActionInput,
  type KnowledgeActionResult,
  type KnowledgeAuthorizeFn
} from './knowledge-source-helpers'

export {
  KNOWLEDGE_INPUT,
  knowledgeAction,
  knowledgeCaller,
  knowledgeContractText,
  type KnowledgeActionInput,
  type KnowledgeActionResult,
  type KnowledgeAuthorizeFn
}

function asObjectInput(value: MemoryJsonValue): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  return value as Record<string, unknown>
}

function callerGrantValue(caller: KnowledgeCaller): Record<string, string> {
  return {
    sessionId: caller.sessionId,
    ...(caller.project !== undefined ? { project: caller.project } : {})
  }
}

/** Public Mnemon Source: one routed authority, no second context copy of document bodies. */
export function pxKnowledgeSource(
  bank: KnowledgeBank,
  canParticipate: (caller: KnowledgeCaller) => boolean,
  authorize: KnowledgeAuthorizeFn,
  onContract?: (caller: KnowledgeCaller, instance: string) => void,
  resolveCaller: (caller: KnowledgeCaller) => KnowledgeCaller = (caller) => caller
): MemorySourceDefinition {
  return {
    manifest: KNOWLEDGE_SOURCE_MANIFEST,
    create(context) {
      const catalogs = async (scope: MemoryOperationScope): Promise<KnowledgeCatalogResult[]> => {
        const caller = knowledgeCaller(scope)
        const rows: KnowledgeCatalogResult[] = []
        for (const kind of KNOWLEDGE_SCOPES) {
          try {
            bank.namespace(caller, kind)
          } catch {
            continue
          }
          rows.push(await bank.catalog(caller, kind))
        }
        return rows
      }
      return {
        async facts(request, signal) {
          signal?.throwIfAborted()
          const enabled =
            request.scenario.startsWith('management.') || canParticipate(knowledgeCaller(request.scope))
          const rows = enabled ? await catalogs(request.scope) : []
          return {
            sourceInstanceKey: context.sourceInstanceKey,
            sourceTypeId: 'px-knowledge',
            role: 'narrative',
            availability: enabled ? 'ready' : 'unavailable',
            revision: hashKnowledgeRevision(rows),
            capabilities: enabled ? ['status', 'project', 'search', 'read', 'write', 'archive'] : ['status'],
            routeIds: enabled ? ['catalog', 'search', 'read'] : [],
            actionIds: enabled ? ['write', 'share', 'archive', 'feedback'] : [],
            hints: {
              scopes: rows.map((r) => r.scope),
              activeCount: rows.reduce(
                (n, r) => n + r.documents.filter((d) => d.status === 'active').length,
                0
              )
            }
          }
        },
        async project(request, signal) {
          signal?.throwIfAborted()
          const rows = await catalogs(request.scope)
          const current = hashKnowledgeRevision(rows)
          if (current !== request.expectedRevision) {
            throw new MemoryError('知识在上下文组装时发生变化，请重新读取', 409)
          }
          const viewCaller = knowledgeCaller(request.scope)
          onContract?.(viewCaller, context.sourceInstanceKey)
          return {
            fragments: request.includeProjection
              ? [
                  {
                    id: context.sourceInstanceKey + '/routing',
                    sourceInstanceKey: context.sourceInstanceKey,
                    mode: 'routed',
                    text: 'PX 知识按人格与项目隔离。先搜索现行知识，需要时读取原文；原始会话记录和工作账本是历史证据。共享或文件来源失效时重新核对，不采用过时内容。',
                    revision: current
                  }
                ]
              : [],
            readGrant: {
              id: context.sourceInstanceKey + '/grant/' + current,
              sourceInstanceKey: context.sourceInstanceKey,
              schema: 'dsh-px.knowledge/v1',
              value: { caller: callerGrantValue(viewCaller) },
              revision: current,
              consistency: 'namespace-pinned-live-read'
            },
            presentation: {
              visibleItems: rows.reduce(
                (n, r) => n + r.documents.filter((d) => d.status === 'active').length,
                0
              )
            }
          }
        },
        async query(request) {
          request.signal?.throwIfAborted()
          const input: KnowledgeActionInput = {
            scope: 'visible',
            ...asObjectInput(request.input),
            action: request.route.sourceRouteId
          }
          const viewCaller = knowledgeCaller(request.view.scope)
          const caller = resolveCaller(viewCaller)
          if (!canParticipate(caller)) {
            throw new MemoryError('当前人格的记忆已关闭')
          }
          if (typeof input.action !== 'string' || !['catalog', 'search', 'read'].includes(input.action)) {
            throw new MemoryError('只读查询不能修改知识')
          }
          const grantValue = asObjectInput(request.grant.value)
          if (JSON.stringify(grantValue.caller) !== JSON.stringify(viewCaller)) {
            throw new MemoryError('知识读取身份已经变化', 409)
          }
          const value = await knowledgeAction(bank, caller, input)
          const limit = request.route.maxCharacters ?? 16000
          if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0)) {
            throw new MemoryError('知识读取位置无效')
          }
          const { items, truncated } = formatKnowledgeQueryItems(
            input,
            value,
            limit,
            request.route.maxResults ?? 20
          )
          return {
            id: randomUUID(),
            viewId: request.view.id,
            routeId: request.route.id,
            sourceInstanceKey: context.sourceInstanceKey,
            observedAt: new Date().toISOString(),
            truncated,
            items,
            metadata: {
              scope: typeof input.scope === 'string' ? input.scope : 'visible',
              revision: value.revision ?? null,
              revisions: value.revisions ?? null,
              excludedHistorical: value.excludedHistorical ?? 0
            }
          }
        },
        async mutate(request) {
          const input: KnowledgeActionInput = {
            ...asObjectInput(request.input),
            action: request.offer.sourceActionId
          }
          const caller = resolveCaller(knowledgeCaller(request.view.scope))
          if (!canParticipate(caller)) {
            throw new MemoryError('当前人格的记忆已关闭')
          }
          if (
            typeof input.action !== 'string' ||
            !['write', 'share', 'archive', 'feedback'].includes(input.action)
          ) {
            throw new MemoryError('知识修改操作无效')
          }
          await authorize(caller, input, request.signal)
          request.signal?.throwIfAborted()
          const result = await knowledgeAction(bank, caller, input, request.signal)
          return {
            id: randomUUID(),
            viewId: request.view.id,
            offerId: request.offer.id,
            sourceInstanceKey: context.sourceInstanceKey,
            status: 'succeeded',
            completion: 'committed',
            committedAt: new Date().toISOString(),
            revision: result.revision,
            details: {
              scope: typeof input.scope === 'string' ? input.scope : null,
              document: result.document
                ? {
                    id: result.document.id,
                    key: result.document.key,
                    revision: result.document.revision,
                    current: result.document.current
                  }
                : null
            }
          }
        },
        async manage(request) {
          const input = asObjectInput(request.input) as KnowledgeActionInput
          const caller: KnowledgeCaller = { ...knowledgeCaller(request.scope), actor: 'human' }
          if (request.operation === 'snapshot') {
            const rows = await catalogs(request.scope)
            return {
              revision: hashKnowledgeRevision(rows),
              value: { scopes: rows } as unknown as MemoryJsonValue
            }
          }
          const mutate =
            typeof input.action === 'string' &&
            ['write', 'share', 'archive', 'feedback'].includes(input.action)
          if (mutate && (request.mode !== 'mutate' || !request.confirmed)) {
            throw new MemoryError('修改知识需要明确确认')
          }
          if (!mutate && request.mode !== 'read') {
            throw new MemoryError('知识读取模式无效')
          }
          const result = await knowledgeAction(bank, caller, input)
          return {
            revision: hashKnowledgeRevision(await catalogs(request.scope)),
            value: result as unknown as MemoryJsonValue
          }
        }
      }
    }
  }
}
