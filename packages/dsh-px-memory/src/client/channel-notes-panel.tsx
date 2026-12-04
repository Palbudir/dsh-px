import { useEffect, useState } from 'react'
import { requestJson } from '../../../shared/client-http'
import { cardStyle } from '../../../shared/ui'
import { MemoryFeedbackPanel, type MemoryFeedbackView } from './memory-feedback-panel'
import { ChannelNoteEditor } from './channel-note-editor'

interface ChannelNoteRow {
  id: string
  topic: string
  current?: boolean
}

interface ChannelNoteCatalog {
  total: number
  revision: string
  nextOffset?: number | null
  notes: ChannelNoteRow[]
}

interface ChannelNoteDetail {
  id: string
  topic: string
  body?: string
  revision: number
  current?: boolean
  status?: string
  feedback?: MemoryFeedbackView | null
}

interface ChannelNoteResponse {
  note: ChannelNoteDetail
  revision: string
}

interface ChannelNoteEvidence {
  sessionId: string
  seq: number
}

interface ChannelNoteParsedBody {
  observation?: string
  evidence?: ChannelNoteEvidence[]
}

interface HistoryOriginal {
  text?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ChannelNotesPanel({ url }: { url: string }) {
  const [catalog, setCatalog] = useState<ChannelNoteCatalog | null>(null)
  const [note, setNote] = useState<ChannelNoteDetail | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [original, setOriginal] = useState<HistoryOriginal | null>(null)
  const [noteRevision, setNoteRevision] = useState('')
  const request = <T,>(input: unknown, signal?: AbortSignal) =>
    requestJson<T>(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({ type: 'conversation-memory', input })
    })
  useEffect(() => {
    const ac = new AbortController()
    setError('')
    setNote(null)
    setOriginal(null)
    void request<ChannelNoteCatalog>({ action: 'catalog' }, ac.signal)
      .then((value) => {
        if (!ac.signal.aborted) {
          setCatalog(value)
        }
      })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) {
          setError(errorMessage(err))
        }
      })
    return () => ac.abort()
  }, [url, refresh])
  let body: ChannelNoteParsedBody | null = null
  try {
    body = note?.body ? (JSON.parse(note.body) as ChannelNoteParsedBody) : null
  } catch {
    body = { observation: note?.body }
  }
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section>
      <h3>本聊天记忆</h3>
      <p className="px-muted">
        只属于此人格在当前聊天中的经历与约定。项目共享知识仍在“知识与 Skills”中管理。
      </p>
      <button disabled={busy} onClick={() => setRefresh((value) => value + 1)}>
        刷新聊天记忆
      </button>
      {error && <p role="alert">{error}</p>}
      {catalog?.total === 0 && <p>此人格在这个聊天中还没有保存的记忆。</p>}
      {(catalog?.notes ?? []).map((row) => (
        <button
          key={row.id}
          style={{ display: 'block', marginTop: 8 }}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const value = await request<ChannelNoteResponse>({ action: 'read', id: row.id })
              setNote(value.note)
              setNoteRevision(value.revision)
              setOriginal(null)
            })
          }
        >
          {row.topic}
          {row.current === false ? '（待纠正）' : ''}
        </button>
      ))}
      {catalog?.nextOffset != null && (
        <button
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const value = await request<ChannelNoteCatalog>({
                action: 'catalog',
                offset: catalog.nextOffset,
                revision: catalog.revision
              })
              setCatalog({ ...value, notes: [...catalog.notes, ...value.notes] })
            })
          }
        >
          继续读取记忆
        </button>
      )}
      {note && (
        <div style={cardStyle}>
          <strong>{note.topic}</strong>
          <p style={{ whiteSpace: 'pre-wrap' }}>{body?.observation ?? note.body}</p>
          <p className="px-muted">
            修订 {note.revision} · {note.current ? '现行记录' : '历史记录，使用前需核对'}
          </p>
          {note.status === 'active' && (
            <>
              <ChannelNoteEditor
                key={note.id}
                storageKey={url + ':' + note.id}
                initial={body?.observation ?? note.body ?? ''}
                revision={noteRevision}
                documentRevision={note.revision}
                busy={busy}
                save={async (text, revision, documentRevision) => {
                  let saved = false
                  await run(async () => {
                    const result = await request<ChannelNoteResponse>({
                      action: 'correct',
                      id: note.id,
                      text,
                      revision,
                      documentRevision
                    })
                    setNote(result.note)
                    setNoteRevision(result.revision)
                    saved = true
                  })
                  return saved
                }}
              />
              <button
                disabled={busy}
                onClick={() => {
                  if (confirm('归档后不再使用这条聊天记忆。继续吗？')) {
                    void run(async () => {
                      await request({
                        action: 'archive',
                        id: note.id,
                        revision: noteRevision,
                        documentRevision: note.revision
                      })
                      setRefresh((value) => value + 1)
                    })
                  }
                }}
              >
                归档这条记忆
              </button>
            </>
          )}
          <MemoryFeedbackPanel
            key={note.id + ':' + note.revision}
            value={note.feedback}
            busy={busy}
            disabled={note.status !== 'active'}
            submit={(kind, reason) =>
              run(async () => {
                const result = await request<ChannelNoteResponse>({
                  action: 'feedback',
                  id: note.id,
                  documentRevision: note.revision,
                  kind,
                  reason
                })
                setNote(result.note)
                setNoteRevision(result.revision)
              })
            }
          />
          {(body?.evidence ?? []).map((evidence, index) => (
            <button
              key={index}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const value = await requestJson<{ result: HistoryOriginal }>(url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      type: 'read-history',
                      targetSessionId: evidence.sessionId,
                      seq: evidence.seq,
                      offset: 0
                    })
                  })
                  setOriginal(value.result)
                })
              }
            >
              读取依据 {index + 1}（事件 {evidence.seq}）
            </button>
          ))}
          {original && (
            <pre style={{ whiteSpace: 'pre-wrap' }}>{original.text ?? JSON.stringify(original, null, 2)}</pre>
          )}
        </div>
      )}
    </section>
  )
}
