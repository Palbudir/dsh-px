import type { ModelSelection } from '@deepseek-ai/dsh-agent'

export type NativeModelSelection = ModelSelection
export interface NativeModelSelectionRef {
  current: ModelSelection | undefined
  assembled: ModelSelection | undefined
}

interface ModelSelectionHost {
  get?: (name: string) => unknown
  [key: string]: unknown
}

interface SessionHeaderLike {
  config: {
    provider: string
    model: string
    reasoningEffort?: ModelSelection['reasoningEffort']
  }
  adapterDefaults?: {
    reasoningEffort?: boolean
  }
}

interface SessionLike {
  requestHeader?: () => SessionHeaderLike | undefined
}

/** Reuse native pending selection and request headers; never overwrite the global default on resume. */
export function nativeModelSelection(
  hostInput: unknown,
  sessionId: string,
  fallback: ModelSelection | undefined
): NativeModelSelectionRef {
  const host = hostInput as ModelSelectionHost
  const get = (name: string): unknown => (host.get ? host.get(name) : host[name])
  let currentFallback = fallback
  return {
    assembled: undefined,
    get current(): ModelSelection | undefined {
      const sessions = get('sessions') as { get: (id: string) => SessionLike | undefined } | undefined
      const projections = get('sessionProjections') as
        | { stateOf: (session: SessionLike, name: string) => { pending?: ModelSelection } | undefined }
        | undefined
      const session = sessions?.get(sessionId)
      const pending = session ? projections?.stateOf(session, 'modelSelection')?.pending : undefined
      if (pending) {
        return { ...pending }
      }
      const header = session?.requestHeader?.()
      if (header) {
        return {
          provider: header.config.provider,
          model: header.config.model,
          ...(header.config.reasoningEffort !== undefined && header.adapterDefaults?.reasoningEffort !== true
            ? { reasoningEffort: header.config.reasoningEffort }
            : {})
        }
      }
      return currentFallback
    },
    set current(value: ModelSelection | undefined) {
      currentFallback = value
    }
  }
}
