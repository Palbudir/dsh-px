import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { bareNativeUser, nativeDelegationRanges, type DelegationRange } from './native-delegation'
import {
  MemoryError,
  projectKey,
  isInternalSession,
  publicSession,
  samePublicConversation,
  type MemoryStore
} from '../persona/store'
import {
  asRecord,
  authorityForKind,
  cacheHash,
  extractToolResultBlocks,
  hashEvent,
  historyRecord,
  nativeReader,
  openHistoryDatabase,
  resolveReadCalls,
  resolveReadJobEvidence,
  service,
  type HistoryEvent,
  type HistoryReadResult,
  type HistoryRecord,
  type NativeEventReader
} from './history-record'

export {
  historyRecord,
  service,
  nativeReader,
  type HistoryEvent,
  type HistoryRecord,
  type HistoryReadResult,
  type NativeEventReader
}

interface SessionOrderRow {
  complete?: number
  updated?: number
}

interface SavedSessionRow {
  lastseq: number
  lasthash: string | null
}

interface SearchRow {
  sessionId: string
  seq: number
  time: number
  kind: string
  part: number
  body: string
  title: string | null
  cwd: string
}

/** A rebuildable search cache; scope decisions always come from the current identity store. */
export class HistoryIndex {
  private db: DatabaseSync
  private refreshQueue: Promise<unknown> = Promise.resolve()
  private disposed = false

  constructor(
    path: string,
    private store: MemoryStore
  ) {
    this.db = openHistoryDatabase(path)
  }

  async close(): Promise<void> {
    this.disposed = true
    await this.refreshQueue.finally(() => this.db.close())
  }

  private allowed(sessionId: string): Record<string, number> {
    const s = this.store.authorizationSnapshot()
    const b = s.bindings[sessionId]
    if (!b) {
      throw new MemoryError('会话尚未绑定人格', 409)
    }
    if (b.purpose || isInternalSession(sessionId)) {
      return Object.create(null) as Record<string, number>
    }
    const allowed = Object.fromEntries(
      Object.entries(s.bindings)
        .filter(
          ([id, v]) =>
            v.personaId === b.personaId &&
            (!publicSession(b) || samePublicConversation(b, v)) &&
            !v.pending &&
            !v.purpose &&
            !isInternalSession(id)
        )
        .map(([id]) => [id, Number.MAX_SAFE_INTEGER])
    )
    Object.setPrototypeOf(allowed, null)
    if (
      b.handoff &&
      (!publicSession(b) || samePublicConversation(b, s.bindings[b.handoff.sessionId])) &&
      !isInternalSession(b.handoff.sessionId) &&
      !s.bindings[b.handoff.sessionId]?.purpose &&
      !Object.hasOwn(allowed, b.handoff.sessionId)
    ) {
      allowed[b.handoff.sessionId] = b.handoff.throughSeq
    }
    return allowed
  }

  async refresh(host: unknown, sessionId: string, signal?: AbortSignal): Promise<unknown> {
    const work = this.refreshQueue.then(() => this.refreshNow(host, sessionId, signal))
    this.refreshQueue = work.catch(() => {})
    return work
  }

  private async refreshNow(host: unknown, sessionId: string, signal?: AbortSignal): Promise<unknown> {
    if (this.disposed) {
      throw new MemoryError('历史索引正在关闭', 503)
    }
    const allowed = this.allowed(sessionId)
    const ids = Object.keys(allowed)
    const order = ids.sort((a, b) => {
      const row = (id: string): SessionOrderRow | undefined =>
        this.db.prepare('SELECT complete,updated FROM sessions WHERE id=?').get(id) as
          SessionOrderRow | undefined
      const x = row(a)
      const y = row(b)
      return (x?.complete ?? 0) - (y?.complete ?? 0) || (x?.updated ?? 0) - (y?.updated ?? 0)
    })
    const errors: Array<{ sessionId: string; message: string }> = []
    let processed = 0
    let pages = 0
    // Every invocation makes bounded progress; coverage is returned explicitly, never assumed complete.
    for (const id of order.slice(0, 20)) {
      signal?.throwIfAborted()
      if (pages >= 40) {
        break
      }
      let reader: NativeEventReader | undefined
      try {
        reader = await nativeReader(host, id, signal)
        this.db
          .prepare('INSERT OR IGNORE INTO sessions(id,cwd,title) VALUES(?,?,?)')
          .run(id, projectKey(reader.header?.cwd) ?? '', '')
        const saved = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as
          SavedSessionRow | undefined
        let lastseq = saved?.lastseq ?? -1
        if (saved && lastseq >= 0) {
          const at = (await reader.read(lastseq, 1, { signal })).events[0]
          if (!at || cacheHash(at) !== saved.lasthash) {
            this.db.exec('BEGIN')
            try {
              this.db.prepare('DELETE FROM records WHERE sid=?').run(id)
              this.db.prepare('DELETE FROM search WHERE sid=?').run(id)
              this.db.prepare('DELETE FROM calls WHERE sid=?').run(id)
              this.db
                .prepare('UPDATE sessions SET lastseq=-1,lasthash=NULL,complete=0,title=? WHERE id=?')
                .run('', id)
              this.db.exec('COMMIT')
            } catch (e) {
              this.db.exec('ROLLBACK')
              throw e
            }
            lastseq = -1
          }
        }
        let delegation: DelegationRange[] | undefined
        let cursor = lastseq + 1
        let complete = false
        for (let n = 0; n < 8 && pages < 40; n++, pages++) {
          signal?.throwIfAborted()
          const events = (await reader.read(cursor, 256, { signal })).events
          if (!events.length) {
            complete = true
            break
          }
          if (!delegation && events.some(bareNativeUser)) {
            delegation = await nativeDelegationRanges(
              reader,
              (parent) => nativeReader(host, parent, signal),
              signal
            )
          }
          this.append(id, events, delegation ?? [])
          cursor = events.at(-1)!.seq + 1
          if (events.length < 256) {
            complete = true
            break
          }
        }
        this.db
          .prepare('UPDATE sessions SET complete=?,error=NULL,updated=? WHERE id=?')
          .run(complete ? 1 : 0, Date.now(), id)
        processed++
      } catch (e) {
        signal?.throwIfAborted()
        const message = e instanceof Error ? e.message : String(e)
        errors.push({ sessionId: id, message })
        this.db.prepare('UPDATE sessions SET complete=0,error=? WHERE id=?').run(message.slice(0, 500), id)
      } finally {
        await reader?.close?.()
      }
    }
    const completeRow = this.db
      .prepare('SELECT count(*) n FROM sessions WHERE id IN (SELECT key FROM json_each(?)) AND complete=1')
      .get(JSON.stringify(allowed)) as { n?: number } | undefined
    const completeCount = Number(completeRow?.n ?? 0)
    return {
      indexedSessions: completeCount,
      totalSessions: ids.length,
      processed,
      partial: completeCount < ids.length,
      errors
    }
  }

  private append(id: string, events: HistoryEvent[], delegation: DelegationRange[]): void {
    this.db.exec('BEGIN')
    try {
      for (const e of events) {
        const d = asRecord(e.data)
        if (['tool/call', 'tool/ptc-dispatch-start'].includes(e.type) && typeof d.name === 'string') {
          const callId =
            typeof d.callId === 'string' ? d.callId : typeof d.subCallId === 'string' ? d.subCallId : ''
          this.db.prepare('INSERT OR REPLACE INTO calls VALUES(?,?,?,?)').run(id, callId, d.name, e.seq)
        }
        const row = historyRecord(
          e,
          (callId: string) => {
            const found = this.db
              .prepare('SELECT name FROM calls WHERE sid=? AND callid=?')
              .get(id, callId) as { name?: string } | undefined
            return found?.name
          },
          delegation.some((range) => e.seq >= range.from && e.seq <= range.through)
        )
        if (row) {
          // Chunk the full text, including the middle of long outputs; exact reads go back to DSH.
          for (let offset = 0, part = 0; offset < row.text.length; offset += 4000, part++) {
            const body = row.text.slice(offset, offset + 4128)
            this.db
              .prepare('INSERT OR REPLACE INTO records VALUES(?,?,?,?,?,?)')
              .run(id, e.seq, e.time ?? 0, row.kind, part, body)
            this.db
              .prepare('INSERT INTO search(sid,seq,part,body) VALUES(?,?,?,?)')
              .run(id, e.seq, part, body)
          }
          if (row.kind === 'user') {
            this.db
              .prepare("UPDATE sessions SET title=CASE WHEN title='' THEN ? ELSE title END WHERE id=?")
              .run(row.text.slice(0, 100), id)
          }
        }
        if (e.type === 'session/title' && typeof d.title === 'string') {
          this.db.prepare('UPDATE sessions SET title=? WHERE id=?').run(d.title.slice(0, 200), id)
        }
      }
      const last = events.at(-1)!
      this.db
        .prepare('UPDATE sessions SET lastseq=?,lasthash=? WHERE id=?')
        .run(last.seq, cacheHash(last), id)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  search(
    sessionId: string,
    query: string,
    options: { project?: string; beforeTime?: number; limit?: number; targetSessionId?: string } = {}
  ): unknown {
    const allowed = this.allowed(sessionId)
    const limit = Math.min(20, Math.max(1, options.limit ?? 20))
    if (typeof query !== 'string' || query.length > 256) {
      throw new MemoryError('搜索内容最多 256 字')
    }
    const terms = query.trim().split(/\s+/u).filter(Boolean).slice(0, 8)
    const useFts = terms.length > 0 && terms.every((t) => [...t].length >= 3)
    const source = useFts
      ? 'search JOIN records r ON r.sid=search.sid AND r.seq=search.seq AND r.part=search.part'
      : 'records r'
    const predicates = ['r.seq<=a.value']
    const values: SQLInputValue[] = [JSON.stringify(allowed)]
    if (useFts) {
      predicates.push('search MATCH ?')
      values.push(terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(' AND '))
    } else {
      for (const term of terms) {
        predicates.push("r.body LIKE ? ESCAPE '\\'")
        values.push('%' + term.replace(/[\\%_]/g, '\\$&') + '%')
      }
    }
    if (options.project) {
      predicates.push('s.cwd=?')
      values.push(projectKey(options.project) ?? null)
    }
    if (options.targetSessionId) {
      predicates.push('r.sid=?')
      values.push(options.targetSessionId)
    }
    if (options.beforeTime !== undefined) {
      predicates.push('r.time<?')
      values.push(options.beforeTime)
    }
    values.push(limit)
    const rows = this.db
      .prepare(
        `SELECT r.sid sessionId,r.seq,r.time,r.kind,r.part,r.body,(SELECT substr(t.body,1,100) FROM records t WHERE t.sid=r.sid AND t.kind='user' AND t.seq<=a.value AND t.part=0 ORDER BY t.seq LIMIT 1) title,s.cwd FROM ${source} JOIN json_each(?) a ON a.key=r.sid JOIN sessions s ON s.id=r.sid WHERE ${predicates.join(' AND ')} ORDER BY ${useFts ? 'bm25(search),' : ''} r.time DESC,r.seq DESC LIMIT ?`
      )
      .all(...values) as unknown as SearchRow[]
    return rows.map(({ body, ...r }) => {
      const at = terms.length ? body.toLocaleLowerCase().indexOf(terms[0].toLocaleLowerCase()) : 0
      const start = Math.max(0, at - 100)
      return {
        ...r,
        ...authorityForKind(r.kind),
        snippet: body.slice(start, start + 700),
        source: 'native-session-event',
        historical: true,
        readOffset: r.part * 4000 + start,
        sourceThroughSeq: allowed[r.sessionId] === Number.MAX_SAFE_INTEGER ? null : allowed[r.sessionId]
      }
    })
  }

  list(sessionId: string, project?: string): unknown {
    const allowed = this.allowed(sessionId)
    return this.db
      .prepare(
        `SELECT s.id sessionId,s.cwd,min(s.lastseq,a.value) throughSeq,s.complete,s.error,max(r.time) lastEventAt,count(DISTINCT r.seq) indexedEvents,
        (SELECT substr(t.body,1,100) FROM records t WHERE t.sid=s.id AND t.kind='user' AND t.seq<=a.value AND t.part=0 ORDER BY t.seq LIMIT 1) title,
        (SELECT substr(t.body,1,700) FROM records t WHERE t.sid=s.id AND t.kind='assistant' AND t.seq<=a.value AND t.part=0 ORDER BY t.seq DESC LIMIT 1) lastReply,
        (SELECT substr(t.body,1,1000) FROM records t WHERE t.sid=s.id AND t.kind='native-state' AND t.seq<=a.value AND t.part=0 ORDER BY t.seq DESC LIMIT 1) lastState
        FROM sessions s JOIN json_each(?) a ON a.key=s.id LEFT JOIN records r ON r.sid=s.id AND r.seq<=a.value WHERE (? IS NULL OR s.cwd=?) GROUP BY s.id HAVING count(r.seq)>0 ORDER BY lastEventAt DESC LIMIT 100`
      )
      .all(JSON.stringify(allowed), projectKey(project) ?? null, projectKey(project) ?? null)
  }

  async read(
    host: unknown,
    caller: string,
    target: string,
    seq: number,
    offset = 0,
    signal?: AbortSignal
  ): Promise<HistoryReadResult> {
    const allowed = this.allowed(caller)
    if (!Object.hasOwn(allowed, target) || !Number.isSafeInteger(seq) || seq < 0 || seq > allowed[target]) {
      throw new MemoryError('原文不在本会话允许读取的历史范围内', 403)
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new MemoryError('读取位置无效')
    }
    const reader = await nativeReader(host, target, signal)
    try {
      const event = (await reader.read(seq, 1, { signal })).events[0]
      if (!event) {
        throw new MemoryError('原始事件不存在', 404)
      }
      const blocks = extractToolResultBlocks(event)
      const { names, argumentsByCall } = await resolveReadCalls(
        this.db,
        reader,
        target,
        seq,
        event,
        blocks,
        signal
      )
      const delegation = bareNativeUser(event)
        ? await nativeDelegationRanges(reader, (parent) => nativeReader(host, parent, signal), signal, seq)
        : []
      const row = historyRecord(
        event,
        (id: string) => names.get(id),
        delegation.some((range) => event.seq >= range.from && event.seq <= range.through)
      )
      if (!row) {
        throw new MemoryError('该事件不是可共享的对话、执行结果或原生状态', 403)
      }
      const job = await resolveReadJobEvidence(
        this.db,
        reader,
        target,
        seq,
        row,
        event,
        blocks,
        argumentsByCall,
        signal
      )
      return {
        sessionId: target,
        eventHash: hashEvent(event),
        seq,
        time: row.time,
        kind: row.kind,
        ...authorityForKind(row.kind),
        tool: row.tool,
        failed: row.failed,
        ...(row.channelProvider ? { channelProvider: row.channelProvider } : {}),
        ...(job ? { nativeJob: job, authority: 'native-execution-receipt' as const } : {}),
        text: row.text.slice(offset, offset + 12000),
        offset,
        nextOffset: offset + 12000 < row.text.length ? offset + 12000 : null,
        totalCharacters: row.text.length,
        historical: true,
        sourceThroughSeq: allowed[target] === Number.MAX_SAFE_INTEGER ? null : allowed[target],
        source: 'native-session-event'
      }
    } finally {
      await reader.close?.()
    }
  }
}
