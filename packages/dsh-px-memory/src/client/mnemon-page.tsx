import { useEffect, useState } from 'react'
import type { MemorySourcePageProps } from 'dsh-mnemon/client'
import { controlStyle, cardStyle } from '../../../shared/ui'

type ValueChangeEvent = { target: { value: string } }

interface KnowledgeDocumentSummary {
  id: string
  key: string
  revision: number
  status?: string
}

interface KnowledgeScopeRow {
  scope: string
  label: string
  documents?: KnowledgeDocumentSummary[]
}

interface KnowledgeDocumentDetail {
  id: string
  key: string
  revision: number
  current?: boolean
  body?: string
}

export interface MnemonPageHost {
  slots: {
    inject: (name: string, register: () => () => void) => () => void
    register: (
      options: { name: string; id: string; order: number; label: string },
      component: unknown
    ) => () => void
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function KnowledgeSourcePage({
  source,
  openSession
}: {
  source: MemorySourcePageProps
  openSession: (id: string) => void
}): unknown {
  const [rows, setRows] = useState<KnowledgeScopeRow[]>([])
  const [scope, setScope] = useState('')
  const [document, setDocument] = useState<KnowledgeDocumentDetail | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    setDocument(null)
    setError('')
    void source.management
      ?.read('snapshot')
      .then((result) => {
        if (!active) {
          return
        }
        const value = result.value as { scopes?: KnowledgeScopeRow[] } | undefined
        const scopes = value?.scopes ?? []
        setRows(scopes)
        setScope((old) => (scopes.some((s) => s.scope === old) ? old : (scopes[0]?.scope ?? '')))
      })
      .catch((err: unknown) => {
        if (active) {
          setError(errorMessage(err))
        }
      })
    return () => {
      active = false
    }
  }, [source.management, source.refreshKey])
  const read = async (id: string, historical = false) => {
    setBusy(true)
    setError('')
    try {
      const result = await source.management?.read('query', { action: 'read', scope, id, historical })
      const value = result?.value as { document?: KnowledgeDocumentDetail | null } | undefined
      setDocument(value?.document ?? null)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="px-ui" style={{ padding: 16, overflowWrap: 'anywhere' }}>
      <h3>PX 知识</h3>
      <p>
        人格私有与公共知识分开保存。这里只展示当前原生访问范围；编辑、分享和 Skills
        管理可从统一的“记忆与知识”页面进入。
      </p>
      {!source.sessionId && (
        <p className="px-muted">当前没有绑定会话，仅显示公共范围。私有知识需要先选择对应人格的会话。</p>
      )}
      {source.sessionId && (
        <button style={controlStyle} onClick={() => openSession(source.sessionId!)}>
          返回记忆与知识
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      <select
        aria-label="Mnemon 知识范围"
        style={controlStyle}
        value={scope}
        disabled={busy}
        onChange={(e: ValueChangeEvent) => {
          setScope(e.target.value)
          setDocument(null)
        }}
      >
        {rows.map((r) => (
          <option key={r.scope} value={r.scope}>
            {r.label}
          </option>
        ))}
      </select>
      {(rows.find((r) => r.scope === scope)?.documents ?? []).map((d) => (
        <button
          key={d.id}
          style={{ ...controlStyle, display: 'block', marginTop: 8 }}
          disabled={busy}
          onClick={() => void read(d.id)}
        >
          {d.key} · v{d.revision}
          {d.status === 'archived' ? ' · 已归档' : ''}
        </button>
      ))}
      {document && (
        <div style={{ ...cardStyle, marginTop: 12 }}>
          <strong>
            {document.key} · v{document.revision}
          </strong>
          {!document.current && <p role="status">已过时、已归档或来源暂不可验证，不作为当前结论。</p>}
          {document.body !== undefined ? (
            <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{document.body}</pre>
          ) : (
            <button disabled={busy} onClick={() => void read(document.id, true)}>
              查看历史正文
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** Public Mnemon child-slot contract; no hard client import, so disabling Mnemon cannot break the persona panel. */
export function registerMnemonKnowledgePage(
  host: MnemonPageHost,
  openWorkspace: (id: string) => void
): () => void {
  return host.slots.inject('mnemon.source.page', () =>
    host.slots.register(
      { name: 'mnemon.source.page', id: 'px-knowledge/library', order: 100, label: 'PX 知识' },
      Object.assign(
        (props: MemorySourcePageProps) => <KnowledgeSourcePage source={props} openSession={openWorkspace} />,
        { mnemonNavigation: { group: 'storage', primary: true, glyph: '◇', detail: '人格、项目与共享知识' } }
      )
    )
  )
}
