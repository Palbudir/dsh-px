import { useEffect, useState } from 'react'
import { RequestError, requestJson } from '../client-http'
import { createOperation, createOperationRegistry, createQuoteRequests, type Snapshot } from './contracts'

export { createOperation, createOperationRegistry, createQuoteRequests }

const operations = createOperationRegistry()
export const isOperationPending = operations.pending

export function useOperation(key: string): [boolean, ReturnType<typeof createOperation>['run']] {
  const [operation] = useState(() => operations.get(key))
  return [useSnapshot(operation), operation.run]
}

export const base = '/dsh-px-workspace'
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
export const stamp = (time: number | null): string =>
  time === null ? '已暂停' : new Date(time).toLocaleString()

export const post = <T>(route: string, value: unknown): Promise<T> =>
  requestJson<T>(`${base}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value)
  })

// Native single tabs focus an existing view without replacing its params. A small
// plugin-owned observable routes repeated quote selections into that same view.
export const quoteRequests = createQuoteRequests()
export const requestQuote = quoteRequests.request

export function useSnapshot<T>(store: Snapshot<T>): T {
  const [value, set] = useState(store.getSnapshot)
  useEffect(() => {
    const refresh = (): void => set(store.getSnapshot())
    refresh()
    return store.subscribe(refresh)
  }, [store])
  return value
}

const cache = new Map<string, unknown>()
export function useData<T>(
  url: string,
  enabled: boolean
): { data: T | null; error: string; loading: boolean; refresh: () => void } {
  const [data, set] = useState<T | null>(() => (cache.get(url) as T) ?? null)
  const [error, setError] = useState('')
  const [revision, revise] = useState(0)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    let alive = true
    let busy = false
    let retry = true
    let timer: ReturnType<typeof setTimeout>
    let controller: AbortController | undefined
    set((cache.get(url) as T) ?? null)
    setError('')
    if (!enabled) {
      return
    }
    const read = async (): Promise<void> => {
      if (!alive || busy || document.hidden || !retry) {
        return
      }
      busy = true
      setLoading(true)
      controller = new AbortController()
      try {
        const value = await requestJson<T>(url, { signal: controller.signal })
        if (alive) {
          cache.delete(url)
          cache.set(url, value)
          if (cache.size > 40) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) {
              cache.delete(oldest)
            }
          }
          set(value)
          setError('')
        }
      } catch (e) {
        if (alive && !controller.signal.aborted) {
          retry = !(e instanceof RequestError) || e.retryable
          setError(errorText(e))
        }
      } finally {
        busy = false
        if (alive) {
          setLoading(false)
          if (retry && !document.hidden) {
            timer = setTimeout(() => void read(), 5000)
          }
        }
      }
    }
    const visibility = (): void => {
      clearTimeout(timer)
      if (document.hidden) {
        controller?.abort()
      } else {
        void read()
      }
    }
    document.addEventListener('visibilitychange', visibility)
    void read()
    return () => {
      alive = false
      clearTimeout(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [url, enabled, revision])
  return { data, error, loading, refresh: () => revise((n: number) => n + 1) }
}
