import type { Annotation, Message } from '../../../shared/workspace/contracts'
import { requestJson } from '../../../shared/client-http'
import { base, stamp } from '../../../shared/workspace/data'
import { ConfirmDelete } from '../../../shared/ui'
import { quoteWhitespace } from '../../../shared/quote-whitespace'

export type NoteSource = Message & {
  length: number
  offset: number
  nextOffset: number | null
  rendered?: boolean
}
export interface NoteDraft {
  source: NoteSource | null
  quote: string
  note: string
  editing: Annotation | null
  initialized: boolean
  requestToken?: string
  collapsed: boolean
  dirty: boolean
}
export function emptyNoteDraft(initialized = false): NoteDraft {
  return {
    source: null,
    quote: '',
    note: '',
    editing: null,
    initialized,
    collapsed: false,
    dirty: false,
    requestToken: ''
  }
}
export function isValidNoteQuote(
  source: NoteSource | null,
  quote: string,
  editing: Annotation | null
): boolean {
  return (
    Boolean(quote) &&
    ((source?.rendered
      ? quoteWhitespace(source.text).includes(quoteWhitespace(quote))
      : Boolean(source?.text.includes(quote))) ||
      editing?.quote === quote)
  )
}
export function fetchNoteSource(
  sessionId: string,
  id: string,
  offset: number,
  selectedQuote: string | undefined,
  signal: AbortSignal
): Promise<NoteSource> {
  return selectedQuote === undefined
    ? requestJson<NoteSource>(
        `${base}/message?sessionId=${encodeURIComponent(sessionId)}&messageId=${encodeURIComponent(id)}&offset=${offset}`,
        { signal }
      )
    : requestJson<NoteSource>(`${base}/selection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, messageId: id, quote: selectedQuote }),
        signal
      })
}
interface TextareaEvent {
  currentTarget: HTMLTextAreaElement
  target: HTMLTextAreaElement
}
export interface NoteEditorCardProps {
  source: NoteSource
  quote: string
  note: string
  editing: Annotation | null
  busy: boolean
  draftAvailable: boolean
  validQuote: boolean
  onQuoteChange: (quote: string) => void
  onNoteChange: (note: string) => void
  onChooseOffset: (id: string, offset?: number) => void
  onSaveAndAttach: () => void
  onSave: () => void
  onInsertDraft: () => void
  onCollapse: () => void
  onDiscard: () => Promise<void>
}
export function NoteEditorCard({
  source,
  quote,
  note,
  editing,
  busy,
  draftAvailable,
  validQuote,
  onQuoteChange,
  onNoteChange,
  onChooseOffset,
  onSaveAndAttach,
  onSave,
  onInsertDraft,
  onCollapse,
  onDiscard
}: NoteEditorCardProps): unknown {
  return (
    <section className="px-card" aria-label="批注编辑器">
      <fieldset disabled={busy || !draftAvailable}>
        <h4>
          {source.role === 'user' ? '用户' : '助手'} · 记录 {source.seq}
        </h4>
        <label>
          消息正文（可选中一段作为引用）
          <textarea
            aria-label="消息原文"
            readOnly
            rows={5}
            value={source.text}
            onSelect={(e: TextareaEvent) => {
              const el = e.currentTarget
              if (el.selectionEnd > el.selectionStart) {
                onQuoteChange(source.text.slice(el.selectionStart, el.selectionEnd).slice(0, 8000))
              }
            }}
          />
        </label>
        {source.length > source.text.length ? (
          <p className="px-muted">
            显示 {source.offset + 1}–{source.offset + source.text.length} / {source.length} 字符。
            {source.nextOffset !== null ? (
              <button disabled={busy} onClick={() => onChooseOffset(source.id, source.nextOffset!)}>
                后续正文
              </button>
            ) : null}
            {source.offset > 0 ? <button onClick={() => onChooseOffset(source.id)}>返回开头</button> : null}
          </p>
        ) : null}
        <label>
          引用片段 · {quote.length} 字符（最多 8000）
          <textarea
            aria-label="引用片段"
            rows={3}
            maxLength={8000}
            value={quote}
            onInput={(e: TextareaEvent) => onQuoteChange(e.currentTarget.value)}
            onChange={(e: TextareaEvent) => onQuoteChange(e.target.value)}
          />
        </label>
        <p className="px-muted">可选中上方正文，也可删去不需要的部分；引用须对应这条消息的连续内容。</p>
        {quote && !validQuote ? (
          <p role="alert">此片段不在当前原文中，请恢复原文；补充意见请写在批注里。</p>
        ) : null}
        <label>
          我的批注
          <textarea
            aria-label="我的批注"
            maxLength={4000}
            value={note}
            onChange={(e: TextareaEvent) => onNoteChange(e.target.value)}
            placeholder="需要修改的地方、补充要求或待核对的问题…"
          />
        </label>
        <div className="px-actions">
          <button className="px-primary" disabled={busy || !validQuote} onClick={onSaveAndAttach}>
            保存并加入会话
          </button>
          <button className="px-primary" disabled={busy || !validQuote} onClick={onSave}>
            {editing ? '更新批注' : '保存批注'}
          </button>
          <button disabled={busy || !validQuote} onClick={onInsertDraft}>
            引用到输入框
          </button>
          <button disabled={busy} onClick={onCollapse}>
            收起编辑器
          </button>
          <ConfirmDelete label="放弃草稿" disabled={busy} onConfirm={onDiscard} />
        </div>
      </fieldset>
    </section>
  )
}
export interface NoteItemCardProps {
  annotation: Annotation
  busy: boolean
  onInsert: (annotation: Annotation) => void
  onEdit: (annotation: Annotation) => void
  onDelete: (annotation: Annotation) => Promise<void>
}
export function NoteItemCard({ annotation, busy, onInsert, onEdit, onDelete }: NoteItemCardProps): unknown {
  return (
    <article className="px-card">
      <small className="px-muted">
        记录 {annotation.seq} · {stamp(annotation.updatedAt)}
      </small>
      <blockquote>{annotation.quote}</blockquote>
      {annotation.note ? <p>{annotation.note}</p> : null}
      <div className="px-actions">
        <button disabled={busy} onClick={() => onInsert(annotation)}>
          引用到输入框
        </button>
        <button disabled={busy} onClick={() => onEdit(annotation)}>
          查看原文 / 编辑
        </button>
        <ConfirmDelete label="删除批注" disabled={busy} onConfirm={() => onDelete(annotation)} />
      </div>
    </article>
  )
}
