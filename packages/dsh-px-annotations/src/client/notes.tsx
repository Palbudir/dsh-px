import { useEffect, useRef, useState } from 'react'
import {
  validNoteDraft,
  type Annotation,
  type Client,
  type Content,
  type Panel
} from '../../../shared/workspace/contracts'
import type { AnnotationAttachments } from './attachments'
import {
  base,
  errorText,
  post,
  quoteRequests,
  stamp,
  useData,
  useOperation,
  useSnapshot
} from '../../../shared/workspace/data'
import { useDraft } from '../../../shared/workspace/drafts'
import { ConfirmDelete } from '../../../shared/ui'
import { StorageNotice } from '../../../shared/workspace/runtime'
import {
  emptyNoteDraft,
  fetchNoteSource,
  isValidNoteQuote,
  NoteEditorCard,
  NoteItemCard,
  type NoteDraft
} from './note-item-card'

interface SourceChoice {
  id: string
  existing: Annotation | null
  offset: number
  quote?: string
}

export function NotesPanel({
  ctx: _ctx,
  scope,
  visible,
  tab,
  attachments
}: Panel & { ctx: Client; attachments: AnnotationAttachments }): unknown {
  const selection = useSnapshot(quoteRequests)[scope.sessionId]
  const [before, setBefore] = useState<number | null>(null)
  const { data, error, refresh } = useData<Content>(
    `${base}/content?sessionId=${encodeURIComponent(scope.sessionId)}${before === null ? '' : '&before=' + before}`,
    visible
  )
  const [noteBefore, setNoteBefore] = useState<string | null>(null)
  const notes = useData<{ annotations: Annotation[]; total: number; nextBefore: string | null }>(
    `${base}/annotations?sessionId=${encodeURIComponent(scope.sessionId)}${noteBefore ? '&before=' + encodeURIComponent(noteBefore) : ''}`,
    visible
  )
  const [editor, setEditor, draftWarning, draftAvailable, clearDraft, unreadableDraft] = useDraft<NoteDraft>(
    `notes:${scope.sessionId}`,
    () => emptyNoteDraft(false),
    validNoteDraft
  )
  const { source, quote, note, editing } = editor
  const resetEditor = (): void => clearDraft(emptyNoteDraft(true))
  const setQuote = (nextQuote: string): void =>
    setEditor((old) => ({ ...old, quote: nextQuote, dirty: true }))
  const setNote = (nextNote: string): void => setEditor((old) => ({ ...old, note: nextNote, dirty: true }))
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  const [localBusy, setBusy] = useState(false)
  const [operationBusy, runOperation] = useOperation(`notes:${scope.sessionId}`)
  const busy = localBusy || operationBusy
  const [replacement, setReplacement] = useState<SourceChoice | null>(null)
  const [sourceRetry, setSourceRetry] = useState<SourceChoice | null>(null)
  const revision = useRef(0)
  const active = useRef(true)
  const sourceRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      sourceRequest.current?.abort()
    }
  }, [])
  async function choose(
    id: string,
    existing: Annotation | null = null,
    offset = 0,
    replace = false,
    request?: { token: string } | 'initial',
    selectedQuote?: string
  ): Promise<void> {
    if (operationBusy || !draftAvailable) {
      return
    }
    const pending = quoteRequests.getSnapshot()[scope.sessionId]
    const requestToken = typeof request === 'object' ? request.token : undefined
    if ((requestToken && pending?.token !== requestToken) || (request === 'initial' && pending)) {
      return
    }
    if (request === undefined) {
      // A direct list/edit/retry choice is newer than any queued quote request.
      // Claim it before consuming that request so initial metadata cannot return.
      setEditor((old) => ({ ...old, initialized: true, requestToken: pending?.token ?? old.requestToken }))
      if (pending) {
        quoteRequests.consume(scope.sessionId, pending.token)
      }
    }
    if ((editor.dirty || note !== (editing?.note ?? '')) && !replace) {
      // Keep the existing draft while the user decides. A consumed request must
      // not expose the tab's old initial message as a new selection.
      setEditor((old) => ({ ...old, initialized: true, requestToken: requestToken ?? old.requestToken }))
      if (requestToken) {
        quoteRequests.consume(scope.sessionId, requestToken)
      }
      setReplacement({ id, existing, offset, quote: selectedQuote })
      return
    }
    setReplacement(null)
    setSourceRetry(null)
    const rev = ++revision.current
    sourceRequest.current?.abort()
    const controller = new AbortController()
    sourceRequest.current = controller
    setBusy(true)
    setFailure('')
    setNotice('')
    try {
      const value = await fetchNoteSource(scope.sessionId, id, offset, selectedQuote, controller.signal)
      if (rev !== revision.current || !active.current) {
        return
      }
      setEditor({
        source: value,
        editing: existing,
        quote: existing?.quote ?? selectedQuote ?? value.text.slice(0, 8000),
        note: existing?.note ?? '',
        initialized: true,
        collapsed: false,
        dirty: false,
        requestToken: requestToken ?? ''
      })
      // Retain the selection until its source is loaded. Clearing it earlier
      // lets the initial tab.meta fallback abort a newer in-flight selection.
      if (requestToken) {
        quoteRequests.consume(scope.sessionId, requestToken)
      }
    } catch (e) {
      if (active.current && rev === revision.current && !controller.signal.aborted) {
        setFailure(errorText(e))
        setSourceRetry({ id, existing, offset, quote: selectedQuote })
      }
    } finally {
      if (active.current && rev === revision.current) {
        setBusy(false)
      }
    }
  }
  useEffect(() => {
    const pending = quoteRequests.getSnapshot()[scope.sessionId]
    if (pending && pending.token !== editor.requestToken) {
      void choose(pending.messageId, null, 0, false, { token: pending.token }, pending.quote)
    } else if (!pending && !editor.initialized && tab.meta?.messageId) {
      void choose(tab.meta.messageId, null, 0, false, 'initial')
    }
  }, [selection, tab.meta?.messageId, operationBusy, draftAvailable])
  const draft = source
    ? { sessionId: scope.sessionId, messageId: source.id, seq: source.seq, quote, note }
    : null
  const validQuote = isValidNoteQuote(source, quote, editing)
  async function action(fn: () => Promise<unknown>, success: string): Promise<void> {
    setBusy(true)
    setFailure('')
    setNotice('')
    try {
      await runOperation(fn)
      setNoteBefore(null)
      notes.refresh()
      setNotice(success)
    } catch (e) {
      setFailure(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  function insert(a: Pick<Annotation, 'sessionId' | 'seq' | 'quote' | 'note'> & Partial<Annotation>): void {
    void action(async () => {
      const saved = a.id ? (a as Annotation) : await post<Annotation>('annotations', { action: 'save', ...a })
      attachments.attach(saved)
    }, '已添加批注附件，请检查后发送。')
  }
  function saveDraft(attachAfter: boolean): void {
    void action(
      async () => {
        const saved = await post<Annotation>('annotations', {
          action: 'save',
          ...draft,
          ...(editing ? { id: editing.id, updatedAt: editing.updatedAt } : {})
        })
        clearDraft({ ...editor, editing: saved, dirty: false })
        if (attachAfter) {
          notes.refresh()
          try {
            attachments.attach(saved)
          } catch (attachError) {
            throw new Error(`批注已保存，但未能加入草稿：${errorText(attachError)}`)
          }
        }
      },
      attachAfter ? '批注已保存并加入会话草稿，请检查后发送。' : '批注已保存'
    )
  }
  const chooseFrom = (choice: SourceChoice, replace: boolean): void => {
    void choose(choice.id, choice.existing, choice.offset, replace, undefined, choice.quote)
  }
  return (
    <div className="px-ui px-panel">
      <h3>引用与批注</h3>
      <p className="px-muted">这里管理已保存的批注。想对一句话提意见，可直接在对话中选中文字，点击“批注”。</p>
      {draftWarning ? <p role="alert">{draftWarning}</p> : null}
      {unreadableDraft ? (
        <ConfirmDelete label="放弃无法恢复的草稿" onConfirm={async () => resetEditor()} />
      ) : null}
      <StorageNotice
        visible={visible}
        onRestored={() => {
          notes.refresh()
          refresh()
        }}
      />
      {replacement ? (
        <section className="px-card" role="alert">
          <p>当前批注有未保存修改。保存或保留当前草稿后，再切换引用。</p>
          <div className="px-actions">
            <button onClick={() => setReplacement(null)}>保留当前草稿</button>
            <button disabled={busy} onClick={() => chooseFrom(replacement, true)}>
              放弃修改并切换
            </button>
          </div>
        </section>
      ) : null}
      {source && editor.collapsed ? (
        <button onClick={() => setEditor((old) => ({ ...old, collapsed: false }))}>继续编辑草稿</button>
      ) : null}
      {failure || error || notes.error ? <p role="alert">{failure || error || notes.error}</p> : null}
      {sourceRetry ? (
        <button disabled={busy || !draftAvailable} onClick={() => chooseFrom(sourceRetry, false)}>
          重试读取原文
        </button>
      ) : null}
      {notice ? (
        <p role="status" className="px-feedback">
          {notice}
        </p>
      ) : null}
      {source && !editor.collapsed ? (
        <NoteEditorCard
          source={source}
          quote={quote}
          note={note}
          editing={editing}
          busy={busy}
          draftAvailable={draftAvailable}
          validQuote={validQuote}
          onQuoteChange={setQuote}
          onNoteChange={setNote}
          onChooseOffset={(id, offset) => void choose(id, null, offset)}
          onSaveAndAttach={() => saveDraft(true)}
          onSave={() => saveDraft(false)}
          onInsertDraft={() => {
            if (draft) {
              insert(draft)
            }
          }}
          onCollapse={() => setEditor((old) => ({ ...old, collapsed: true }))}
          onDiscard={async () => {
            resetEditor()
            setReplacement(null)
          }}
        />
      ) : null}
      <h4>已保存 · {notes.data?.total ?? 0}</h4>
      <div className="px-actions">
        {noteBefore ? <button onClick={() => setNoteBefore(null)}>最新批注</button> : null}
        {notes.data?.nextBefore ? (
          <button onClick={() => setNoteBefore(notes.data!.nextBefore)}>更早批注</button>
        ) : null}
      </div>
      <span className="px-load-status" role="status">
        {notes.loading ? '正在读取批注…' : ''}
      </span>
      {notes.data?.annotations.map((a) => (
        <NoteItemCard
          key={a.id}
          annotation={a}
          busy={busy}
          onInsert={insert}
          onEdit={(item) => void choose(item.messageId, item)}
          onDelete={(item) =>
            action(async () => {
              await post('annotations', { action: 'delete', id: item.id, updatedAt: item.updatedAt })
              if (editing?.id === item.id) {
                resetEditor()
              }
            }, '批注已删除')
          }
        />
      ))}
      <h4>会话正文</h4>
      <div className="px-actions">
        <button
          onClick={() => {
            setBefore(null)
            refresh()
          }}
        >
          最新正文
        </button>
        {data?.nextBefore !== null && data?.nextBefore !== undefined ? (
          <button onClick={() => setBefore(data.nextBefore)}>更早正文</button>
        ) : null}
      </div>
      {data?.messages.length === 0 ? <p>还没有可引用的正文。</p> : null}
      {data?.messages.map((m) => (
        <article className="px-card" key={m.id}>
          <small>
            {m.role === 'user' ? '用户' : '助手'} · {stamp(m.time)}
          </small>
          <p>{m.text}</p>
          <button disabled={busy} onClick={() => void choose(m.id)}>
            引用 / 批注此消息
          </button>
        </article>
      ))}
    </div>
  )
}
