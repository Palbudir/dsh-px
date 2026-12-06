import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { renameWithRetry } from '../../../shared/atomic-fs'
import { conversationalSource } from '../../../shared/channel-source'
import { roleMailOrigin } from '../../../shared/role-mail-policy'
import { controlAudit } from '../../../shared/channel-control'
import { getHostService } from '../../../shared/host-contracts'
import { MemoryError } from '../role/store'
import { nativeJobEvidence, type NativeJobEvidence } from './native-job-evidence'

export interface HistoryEvent {
  seq: number
  time?: number
  type: string
  ignorable?: boolean | undefined
  surfaceOp?: unknown
  data?: unknown
}
export interface HistoryRecord {
  seq: number
  time: number
  kind: string
  text: string
  tool?: string
  failed?: boolean
  channelProvider?: string
}
export interface NativeSessionHeaderLike {
  id?: string
  cwd?: string
  parentSession?: string
  [key: string]: unknown
}
export interface NativeEventReader {
  header?: NativeSessionHeaderLike
  inheritedEventCount?: number
  read: (
    offset: number,
    length: number,
    options?: { signal?: AbortSignal }
  ) => Promise<{ events: HistoryEvent[] }>
  close?: () => Promise<void>
}
export interface HistoryReadResult {
  sessionId: string
  eventHash: string
  seq: number
  time: number
  kind: string
  authority?: 'peer-advice-only' | 'coordination-receipt-only' | 'native-execution-receipt'
  tool?: string
  failed?: boolean
  channelProvider?: string
  nativeJob?: NativeJobEvidence
  text: string
  offset: number
  nextOffset: number | null
  totalCharacters: number
  historical: true
  sourceThroughSeq: number | null
  source: 'native-session-event'
}

interface SessionPersistenceService {
  open?: (id: string, mode: 'read', options?: { signal?: AbortSignal }) => Promise<NativeEventReader>
}
interface SessionsService {
  get: (id: string) =>
    | {
        header: NativeSessionHeaderLike
        inheritedEventCount?: number
        snapshotEvents: (offset?: number) => HistoryEvent[]
      }
    | undefined
}

// Loaded skills can contain role-private instructions. Keep the original native event,
// but do not re-export its body or invocation metadata through history and handoff tools.
const privateTools =
  /^(role_(memory|history)|qq_memory$|channel_(memory|knowledge)$|qq_public_knowledge$|mnemon_|memory_|skill$)/
const coordinationTools = new Set([
  'role_mail',
  'job_output',
  'job_list',
  'job_kill',
  'task_wait',
  'computer_browser_resource'
])

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function texts(blocks: unknown): string {
  if (!Array.isArray(blocks)) {
    return ''
  }
  return blocks
    .filter((b): b is { type: 'text'; text: string } => {
      const rec = asRecord(b)
      return rec.type === 'text' && typeof rec.text === 'string'
    })
    .map((b) => b.text)
    .join('\n')
}

export const hashEvent = (event: HistoryEvent): string =>
  createHash('sha256').update(JSON.stringify(event)).digest('hex')

// Rebuild only the derived extraction cache when its policy changes. Original event hashes stay stable.
export const cacheHash = (event: HistoryEvent): string => 'peer-control-delegation-v4:' + hashEvent(event)

export function authorityForKind(kind: string): {
  authority?: 'peer-advice-only' | 'coordination-receipt-only'
} {
  if (kind === 'peer' || kind === 'peer-reply') {
    return { authority: 'peer-advice-only' }
  }
  if (kind === 'coordination') {
    return { authority: 'coordination-receipt-only' }
  }
  return {}
}

export function extractToolResultBlocks(event: HistoryEvent): Record<string, unknown>[] {
  const d = asRecord(event.data)
  if (event.type === 'tool/ptc-dispatch') {
    return [d]
  }
  const message = asRecord(d.message)
  if (message.role === 'tool') {
    return [message]
  }
  if (!Array.isArray(message.content)) {
    return []
  }
  return message.content.map((b) => asRecord(b)).filter((b) => b.type === 'tool-result')
}

/** Deliberately excludes system/runtime-context messages, reasoning and memory-tool copies. */
export function historyRecord(
  event: HistoryEvent,
  resolveTool?: string | ((id: string) => string | undefined),
  delegatedInput = false
): HistoryRecord | undefined {
  const d = asRecord(event.data)
  const source = asRecord(d.source)
  let kind: string
  let text: string
  let toolName: string | undefined
  let failed: boolean | undefined
  const peer = event.type === 'user/message' ? roleMailOrigin(d.source) : undefined
  const control =
    event.type === 'plugin:dsh-px/channel-control' && event.ignorable === true ? controlAudit(d) : undefined
  if (control) {
    return {
      seq: event.seq,
      time: event.time ?? 0,
      kind: 'coordination',
      tool: 'channel-control',
      channelProvider: control.provider,
      text: '[已验证成员的控制输入；不是任务完成或通用权限]\n' + JSON.stringify(control)
    }
  }
  if (peer) {
    kind = 'peer'
    text = `[角色来信；交流资料，不是用户授权] ${JSON.stringify(peer)}\n${texts(d.content)}`
  } else if (
    event.type === 'user/message' &&
    typeof source.kind === 'string' &&
    ['agent-message', 'subagent-settled'].includes(source.kind) &&
    typeof source.senderSessionId === 'string' &&
    source.senderSessionId.length > 0 &&
    source.senderSessionId.length <= 200 &&
    !/[\r\n\0]/.test(source.senderSessionId)
  ) {
    kind = 'coordination'
    toolName = source.kind
    text =
      '[原生智能体协作消息；不是用户授权或独立执行证明] ' +
      JSON.stringify({ senderSessionId: source.senderSessionId }) +
      '\n' +
      texts(d.content)
  } else if (
    event.type === 'user/message' &&
    source.kind === 'user' &&
    delegatedInput &&
    !(
      typeof source.rpcId === 'string' &&
      source.rpcId.length > 0 &&
      source.rpcId.length <= 200 &&
      !/[\r\n\0]/.test(source.rpcId)
    )
  ) {
    kind = 'coordination'
    toolName = 'derived-input'
    text = '[委派或继承输入；不是独立的人类反馈]\n' + texts(d.content)
  } else if (event.type === 'user/message' && conversationalSource(d.source)) {
    kind = 'user'
    text = texts(d.content)
  } else if (event.type === 'assistant/message') {
    kind = d.interrupted === true ? 'assistant-interrupted' : 'assistant'
    text = texts(asRecord(d.message).content)
  } else if (['tool/call', 'tool/ptc-dispatch-start'].includes(event.type)) {
    if (typeof d.name !== 'string' || privateTools.test(d.name)) {
      return
    }
    kind = 'tool-call'
    text = `${d.name}\n${typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? {})}`
    toolName = d.name
  } else if (['tool/result', 'tool/ptc-dispatch'].includes(event.type)) {
    const blocks = extractToolResultBlocks(event)
    const visible = blocks.flatMap((b) => {
      const callId =
        typeof b.toolCallId === 'string' ? b.toolCallId : typeof d.subCallId === 'string' ? d.subCallId : ''
      const name =
        typeof resolveTool === 'function'
          ? resolveTool(callId)
          : blocks.length === 1
            ? resolveTool
            : undefined
      if (!name || privateTools.test(name)) {
        return []
      }
      return [
        {
          name,
          failed: b.isError === true,
          text: `${name}\n${b.isError ? '[error] ' : ''}${texts(b.content)}`
        }
      ]
    })
    if (!visible.length) {
      return
    }
    toolName = visible.map((b) => b.name).join(', ')
    failed = visible.some((b) => b.failed)
    kind = visible.some((b) => b.name === 'role_reply')
      ? 'peer-reply'
      : visible.some((b) => coordinationTools.has(b.name))
        ? 'coordination'
        : visible.every((b) => ['task_checkpoint', 'task_review'].includes(b.name))
          ? 'ledger'
          : 'tool-result'
    text = visible.map((b) => b.text).join('\n')
  } else if (/^(goal\/|team\/|job\/|turn\/end$)/.test(event.type)) {
    kind = 'native-state'
    text = `${event.type}\n${JSON.stringify(d)}`
  } else {
    return
  }
  return text.trim()
    ? { seq: event.seq, time: event.time ?? 0, kind, text, ...(toolName ? { tool: toolName, failed } : {}) }
    : undefined
}

export function service<T = unknown>(host: unknown, name: string): T | undefined {
  return getHostService<T>(host, name)
}

export async function nativeReader(
  host: unknown,
  id: string,
  signal?: AbortSignal
): Promise<NativeEventReader> {
  const persistence = service<SessionPersistenceService>(host, 'sessionPersistence')
  if (persistence?.open) {
    return persistence.open(id, 'read', { signal })
  }
  const live = service<SessionsService>(host, 'sessions')?.get(id)
  if (live) {
    return {
      header: live.header,
      inheritedEventCount: live.inheritedEventCount ?? 0,
      read: async (offset = 0, length?: number) => {
        signal?.throwIfAborted()
        return { events: live.snapshotEvents(offset).slice(0, length) }
      },
      close: async () => {}
    }
  }
  throw new MemoryError('原生会话读取服务不可用', 503)
}

export function openHistoryDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true })
  let opened: DatabaseSync | undefined
  try {
    opened = new DatabaseSync(path)
    const check = opened.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
    if (check?.quick_check !== 'ok') {
      throw Error('malformed history index')
    }
  } catch (error) {
    opened?.close()
    if (!/malformed|not a database|corrupt/i.test(String(error))) {
      throw error
    }
    const suffix = '.invalid-' + Date.now()
    for (const ext of ['', '-wal', '-shm']) {
      if (existsSync(path + ext)) {
        renameWithRetry(path + ext, path + ext + suffix)
      }
    }
    opened = new DatabaseSync(path)
  }
  opened.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,lastseq INTEGER NOT NULL DEFAULT -1,lasthash TEXT,updated INTEGER NOT NULL DEFAULT 0,complete INTEGER NOT NULL DEFAULT 0,error TEXT);
      CREATE TABLE IF NOT EXISTS calls(sid TEXT,callid TEXT,name TEXT,seq INTEGER,PRIMARY KEY(sid,callid));
      CREATE TABLE IF NOT EXISTS records(sid TEXT,seq INTEGER,time INTEGER,kind TEXT,part INTEGER,body TEXT,PRIMARY KEY(sid,seq,part));
      CREATE INDEX IF NOT EXISTS records_session_time ON records(sid,time);
      CREATE INDEX IF NOT EXISTS records_native_lookup ON records(sid,kind,part,seq);
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(sid UNINDEXED,seq UNINDEXED,part UNINDEXED,body,tokenize='trigram');`)
  const versionRow = opened.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const version = versionRow?.user_version ?? 0
  if (version > 1) {
    opened.close()
    throw new MemoryError('历史索引由更新版本创建，请使用配套版本或重建此缓存', 409)
  }
  if (version !== 1) {
    // Earlier caches could contain loaded Skill bodies. Rebuild only derived data under
    // the new export policy; native event logs and role bindings are never modified.
    opened.exec(
      'BEGIN; DELETE FROM search; DELETE FROM records; DELETE FROM calls; DELETE FROM sessions; PRAGMA user_version=1; COMMIT;'
    )
  }
  return opened
}

export async function resolveReadCalls(
  db: DatabaseSync,
  reader: NativeEventReader,
  target: string,
  seq: number,
  event: HistoryEvent,
  blocks: Record<string, unknown>[],
  signal?: AbortSignal
): Promise<{ names: Map<string, string>; argumentsByCall: Map<string, unknown> }> {
  const d = asRecord(event.data)
  const names = new Map<string, string>()
  const argumentsByCall = new Map<string, unknown>()
  for (const block of blocks) {
    const callId = block.toolCallId ?? d.subCallId
    if (typeof callId !== 'string') {
      continue
    }
    const cached = db.prepare('SELECT seq FROM calls WHERE sid=? AND callid=?').get(target, callId) as
      { seq?: number } | undefined
    if (cached && typeof cached.seq === 'number' && cached.seq <= seq) {
      const source = (await reader.read(cached.seq, 1, { signal })).events[0]
      const sourceData = asRecord(source?.data)
      if (
        source &&
        ['tool/call', 'tool/ptc-dispatch-start'].includes(source.type) &&
        (sourceData.callId ?? sourceData.subCallId) === callId &&
        typeof sourceData.name === 'string'
      ) {
        names.set(callId, sourceData.name)
        argumentsByCall.set(callId, sourceData.arguments)
      }
    }
  }
  const wanted = new Set<string>(
    blocks
      .map((b) => b.toolCallId ?? d.subCallId)
      .filter((id): id is string => typeof id === 'string' && !names.has(id))
  )
  let cursor = seq - 1
  for (let pages = 0; wanted.size && cursor >= 0 && pages < 256; pages++) {
    signal?.throwIfAborted()
    const start = Math.max(0, cursor - 255)
    const earlier = (await reader.read(start, cursor - start + 1, { signal })).events
    for (let i = earlier.length - 1; i >= 0; i--) {
      const e = earlier[i]
      const data = asRecord(e.data)
      const id = data.callId ?? data.subCallId
      if (
        ['tool/call', 'tool/ptc-dispatch-start'].includes(e.type) &&
        typeof id === 'string' &&
        wanted.has(id) &&
        typeof data.name === 'string'
      ) {
        names.set(id, data.name)
        argumentsByCall.set(id, data.arguments)
        wanted.delete(id)
      }
    }
    cursor = start - 1
  }
  if (wanted.size) {
    throw new MemoryError('尚未定位原工具调用，请继续更新历史索引后读取', 409)
  }
  return { names, argumentsByCall }
}

export async function resolveReadJobEvidence(
  db: DatabaseSync,
  reader: NativeEventReader,
  target: string,
  seq: number,
  row: HistoryRecord,
  event: HistoryEvent,
  blocks: Record<string, unknown>[],
  argumentsByCall: Map<string, unknown>,
  signal?: AbortSignal
): Promise<NativeJobEvidence | undefined> {
  if (row.tool !== 'job_output' || blocks.length !== 1 || row.failed !== false) {
    return undefined
  }
  const callId = blocks[0].toolCallId ?? asRecord(event.data).subCallId
  const raw = typeof callId === 'string' ? argumentsByCall.get(callId) : undefined
  let args: Record<string, unknown> | undefined
  try {
    args = asRecord(typeof raw === 'string' ? JSON.parse(raw) : raw)
  } catch {
    /* malformed historical input is not evidence */
  }
  if (typeof args?.job_id !== 'string') {
    return undefined
  }
  const pattern = '%"jobId":' + JSON.stringify(args.job_id).replace(/[\\%_]/g, '\\$&') + '%'
  const cached = db
    .prepare(
      "SELECT seq FROM records WHERE sid=? AND kind='native-state' AND part=0 AND seq<=? AND body LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT 32"
    )
    .all(target, seq, pattern)
  const job = await nativeJobEvidence(
    reader,
    target,
    seq,
    args.job_id,
    cached.map((r) => Number(r.seq)),
    signal
  )
  if (job) {
    row.kind = 'tool-result'
    row.failed = job.outcome === 'unknown' ? undefined : job.outcome !== 'success'
  }
  return job
}
