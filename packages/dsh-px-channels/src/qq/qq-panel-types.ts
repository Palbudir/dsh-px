import { requestJson } from '../../../shared/client-http'
import type { PersonaExpression } from '../../../shared/persona-expression'
import type { PendingInteraction } from '../core/channel-interactions'
import type { AttentionSnapshot } from './attention-panel'
import type { QqSettings } from './policy'

export const QQ_ENDPOINT = '/dsh-px-qq'

export type QqFeedbackLocation = 'connection' | 'settings' | 'persona' | 'interaction'

export interface QqPersonaSummary {
  id: string
  name: string
  revision?: number
  expression?: PersonaExpression
}

export interface QqWorkspaceSummary {
  id: string
  path: string
}

export interface QqConnectionStatus {
  state: string
  message: string
  nickname?: string
  persistenceBlocked?: boolean
}

export interface QqSnapshot {
  installed: boolean
  componentEnabled?: boolean
  revision: string
  settings: QqSettings
  credentialConfigured: boolean
  sessionModelSelection?: boolean
  suggestedWorkspace?: string
  personas: QqPersonaSummary[]
  workspaces: QqWorkspaceSummary[]
  active: number
  pendingInteractions?: PendingInteraction[]
  attention?: AttentionSnapshot
  routing?: {
    available: boolean
    state?: { revision: number }
  }
  connection: QqConnectionStatus
}

export interface QqModelCatalog {
  default?: {
    provider: string
    model: string
  }
  groups: Array<{
    id: string
    name: string
    models: Array<{
      id: string
      name: string
      reasoning?: {
        efforts: Array<{ id: string; name: string }>
      }
    }>
  }>
  failures?: Array<{
    name: string
    message: string
  }>
}

export function postQq<T>(value: unknown): Promise<T> {
  return requestJson<T>(QQ_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value)
  })
}
