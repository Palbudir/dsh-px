import { randomUUID } from 'node:crypto'
import { historyRecord, service, type HistoryEvent } from '../history/history'
import { MemoryError, type MemoryStore } from '../persona/store'
import type { ExperienceCaller } from './experience'

export interface ExperienceParentAgent {
  id: string
  ctx: {
    get?: (name: string) => unknown
    [key: string]: unknown
  }
  options?: {
    provider?: string
    model?: string
    reasoningEffort?: string
    [key: string]: unknown
  }
}

export interface ExperienceParentHandle {
  agent: ExperienceParentAgent
  dispose: () => Promise<void>
}

interface RequestHeaderConfig {
  provider?: unknown
  model?: unknown
  reasoningEffort?: unknown
}

interface EventDataLike {
  turn?: unknown
  callId?: unknown
  subCallId?: unknown
  name?: unknown
  isError?: unknown
  header?: { config?: RequestHeaderConfig }
  message?: {
    role?: unknown
    isError?: unknown
    content?: unknown
  }
}

interface SessionProjectionSnapshot {
  kind?: string
  values?: {
    modelSelection?: {
      lastUsed?: {
        provider?: unknown
        model?: unknown
        reasoningEffort?: unknown
      }
    }
  }
}

interface ExperienceContextHost {
  logger?: {
    warn?: (...args: unknown[]) => void
  }
  sessionController?: {
    projections?: (
      query: { sessionId: string },
      signal: AbortSignal
    ) => Promise<SessionProjectionSnapshot | undefined>
  }
}

interface NativeAgentsCreator {
  create?: (options: Record<string, unknown>) => Promise<ExperienceParentHandle>
}

interface NativeLlmResolver {
  resolveModelInfo?: (
    provider: string,
    model: string,
    signal: AbortSignal
  ) => Promise<{ reasoning?: { efforts?: readonly { id: string }[]; defaultEffort?: string } } | undefined>
}

/** Best-effort minimization for common credential forms, not a claim that arbitrary prose is secret-free. */
export function redactExperienceText(text: string): string {
  return text
    .replace(/\b(?:sk|sk-proj)-[A-Za-z0-9_-]{12,}\b/g, '[redacted-key]')
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/([?&](?:token|key|access_token|api_key|auth)=)[^\s&#"'<>]+/gi, '$1[redacted]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi,
      '$1[redacted]'
    )
}

/** Completed source events only: no hidden reasoning, system prompt, private-memory copies or unfinished tail. */
export function experienceWindow(events: readonly HistoryEvent[], sessionId: string, project: string) {
  const end = events.findLastIndex((e) => e.type === 'turn/end')
  if (end < 0) {
    throw new MemoryError('当前会话还没有已结束的轮次可整理', 409)
  }
  const cut = events[end].seq
  const names = new Map<string, string>()
  const turns: Array<{ seq: number; turn: number }> = []
  let config: RequestHeaderConfig | undefined
  // Inspect metadata once. Do not concatenate, redact or retain every historical message body.
  for (let i = 0; i <= end; i++) {
    const event = events[i]
    const data = event.data as EventDataLike | undefined
    if (event.type === 'turn/start') {
      const turn = typeof data?.turn === 'number' ? data.turn : (turns.at(-1)?.turn ?? 0)
      turns.push({ seq: event.seq, turn })
    }
    if (['tool/call', 'tool/ptc-dispatch-start'].includes(event.type)) {
      const callId = (data?.callId ?? data?.subCallId) as string
      names.set(callId, data?.name as string)
    }
    if (event.type === 'request/header') {
      config = data?.header?.config
    }
  }
  const turnAt = (seq: number): number => {
    let low = 0
    let high = turns.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (turns[mid].seq <= seq) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    return turns[low - 1]?.turn ?? 0
  }
  const rows: Array<{
    index: number
    turn: number
    kind: 'user' | 'assistant' | 'tool'
    text: string
    tool?: { name: string; ok: boolean }
    at: string
  }> = []
  let latestUser: (typeof rows)[number] | undefined
  for (let i = end; i >= 0; i--) {
    if (rows.length >= 80 && latestUser) {
      break
    }
    const event = events[i]
    if (!['user/message', 'assistant/message', 'tool/result', 'tool/ptc-dispatch'].includes(event.type)) {
      continue
    }
    // A long tool-only turn can have its user requirement much earlier than the recent 80 rows.
    if (rows.length >= 80 && event.type !== 'user/message') {
      continue
    }
    const record = historyRecord(event, (id) => names.get(id))
    if (
      !record ||
      !(
        ['user', 'assistant', 'tool-result'].includes(record.kind) ||
        (record.kind === 'ledger' && record.tool === 'task_checkpoint')
      )
    ) {
      continue
    }
    const raw = redactExperienceText(record.text)
    const text = raw.length > 2000 ? raw.slice(0, 1970) + '\n…（原始记录较长，已截断）' : raw
    if (!text.trim()) {
      continue
    }
    const data = event.data as EventDataLike | undefined
    const blocks: unknown[] =
      event.type === 'tool/ptc-dispatch'
        ? [data]
        : data?.message?.role === 'tool'
          ? [data.message]
          : Array.isArray(data?.message?.content)
            ? data.message.content
            : []
    const hasError = blocks.some(
      (b) => typeof b === 'object' && b !== null && (b as { isError?: unknown }).isError === true
    )
    const row: (typeof rows)[number] = {
      index: event.seq + 1,
      turn: turnAt(event.seq),
      kind: record.tool ? 'tool' : (record.kind as 'user' | 'assistant'),
      text: `事件 ${event.seq}: ${text}`,
      ...(record.tool ? { tool: { name: record.tool, ok: !hasError } } : {}),
      at: new Date(event.time ?? 0).toISOString()
    }
    if (row.kind === 'user' && !latestUser) {
      latestUser = row
    }
    if (rows.length < 80) {
      rows.push(row)
    }
  }
  // Keep a bounded recent window; source indices remain exact native event positions.
  if (!latestUser) {
    throw new MemoryError('来源会话没有可见的用户要求', 409)
  }
  const steps: typeof rows = [latestUser]
  let chars = latestUser.text.length
  for (const row of rows) {
    if (row === latestUser) {
      continue
    }
    if (chars + row.text.length > 16_000) {
      break
    }
    steps.push(row)
    chars += row.text.length
  }
  steps.sort((a, b) => a.index - b.index)
  if (typeof config?.provider !== 'string' || typeof config?.model !== 'string') {
    throw new MemoryError('来源会话没有可用的模型记录', 409)
  }
  return {
    throughSeq: cut,
    model: {
      provider: config.provider,
      model: config.model,
      ...(typeof config.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {})
    },
    trajectory: {
      sessionId,
      workspace: project,
      startedAt: steps[0].at,
      endedAt: steps.at(-1)!.at,
      steps,
      stats: {
        turns: new Set(steps.map((s) => s.turn)).size,
        userCharacters: steps.filter((s) => s.kind === 'user').reduce((n, s) => n + s.text.length, 0),
        toolCalls: steps.filter((s) => s.kind === 'tool').length,
        toolFailures: steps.filter((s) => s.tool?.ok === false).length,
        uniqueTools: new Set(steps.filter((s) => s.tool).map((s) => s.tool!.name)).size,
        skills: []
      },
      annotations: []
    }
  }
}

/** Native non-activating projection owns the last used route; no full event log is requested here. */
export async function experienceSessionModel(host: unknown, sessionId: string) {
  const contextHost = host as ExperienceContextHost
  if (typeof contextHost.sessionController?.projections !== 'function') {
    throw new MemoryError('原生模型投影暂不可用', 503)
  }
  const snapshot = await contextHost.sessionController.projections(
    { sessionId },
    new AbortController().signal
  )
  const model = snapshot?.kind === 'sequenced' ? snapshot.values?.modelSelection?.lastUsed : undefined
  if (
    typeof model?.provider !== 'string' ||
    !model.provider ||
    typeof model?.model !== 'string' ||
    !model.model
  ) {
    throw new MemoryError('来源会话没有可用的模型记录', 409)
  }
  return {
    provider: model.provider,
    model: model.model,
    ...(typeof model.reasoningEffort === 'string' ? { reasoningEffort: model.reasoningEffort } : {})
  }
}

/** A clean native task root avoids waking or resuming the source conversation and its Goal. */
export async function createExperienceParent(
  host: unknown,
  store: MemoryStore,
  caller: ExperienceCaller,
  model: { provider: string; model: string; reasoningEffort?: string },
  signal: AbortSignal
): Promise<ExperienceParentHandle> {
  const contextHost = host as ExperienceContextHost
  const agents = service(host, 'agents') as NativeAgentsCreator | undefined
  if (!agents?.create) {
    throw new MemoryError('原生后台任务服务不可用', 503)
  }
  const llm = service(host, 'llm') as NativeLlmResolver | undefined
  const info = await llm?.resolveModelInfo?.(model.provider, model.model, signal)
  const route = experienceModel(model, info?.reasoning)
  const id = 'px-experience-root-' + randomUUID()
  store.bind(id, {
    parent: caller.sessionId,
    locked: true,
    purpose: 'experience',
    createdFrom: caller.sessionId
  })
  const release = () => {
    try {
      store.releaseExperienceBindings([id])
    } catch (error) {
      contextHost.logger?.warn?.('内部经验身份暂未回收，将在后续启动时重试：%s', String(error))
    }
  }
  try {
    signal.throwIfAborted()
    const owned = await agents.create({
      sessionId: id,
      // Analysis has no interactive preset. Children inherit this native preset-free composition,
      // not a user preset's scoped delegation tools, terminal services or persona prompt.
      meta: { cwd: caller.project, origin: 'subagent' },
      agentOptions: { ...route, maxTokens: 8000 },
      signal
    })
    return {
      agent: owned.agent,
      dispose: async () => {
        try {
          await owned.dispose()
        } finally {
          release()
        }
      }
    }
  } catch (error) {
    release()
    throw error
  }
}

/** This bounded analysis uses a supported low effort; never changes the source conversation. */
export function experienceModel<T extends { provider: string; model: string; reasoningEffort?: string }>(
  model: T,
  reasoning?: { efforts?: readonly { id: string }[]; defaultEffort?: string }
): T {
  const selected = model.reasoningEffort ?? reasoning?.defaultEffort
  if (['off', 'none', 'minimal'].includes(selected ?? '')) {
    return { ...model }
  }
  const low = reasoning?.efforts?.find((effort) => effort.id === 'low')
  return low ? { ...model, reasoningEffort: low.id } : { ...model }
}
