import type { AsyncLocalStorage } from 'node:async_hooks'
import type { PersonaExpression } from '../../../shared/persona-expression'
import type { SessionChannel } from '../../../shared/subject-context'
import type { QqSettings } from './policy'
import type { QqReceipts, AdmissionMetadata } from './receipts'
import type { QqInteractions } from './interactions'
import type { QqGroupTasks } from './group-tasks'
import type { QqConversation } from './conversation'
import type { QqPersonaAttention } from './persona-attention'
import type { QqAttentionInbox, InboxMessage } from './attention-inbox'
import type { QqAttentionDispatch } from './attention-dispatch'
import type { QqAttentionObserver } from './attention-observer'
import type { QqPersonaRoutes } from './persona-routes'
import type { QqPersonaRouting } from './persona-routing'
import type { NativeModelSelectionRef } from '../core/native-model-selection'

export interface Caller {
  routeRevision?: number
  epoch: number
  chatEpoch: number
  chatId: string
  senderId: string
  messageId: string
  directText?: boolean
  ambient?: boolean
  admission?: { sessionId: string; messageId: string }
}

export interface DeliveryContext {
  chatId: string
  sessionId?: string
  notice?: boolean
  assert(): void
}

export interface QqConnectionState {
  state: 'connecting' | 'online' | 'offline' | 'error'
  message: string
  nickname?: string
}

export interface QqConnectionClient {
  call(action: string, params?: unknown, signal?: AbortSignal): Promise<unknown>
}

export interface QqSessionEvent {
  type: string
  seq?: number
  data?: {
    id?: string
    turn?: number | string
    source?: { kind?: string; pxQq?: unknown }
    content?: Array<{ type?: string; text?: string }>
    message?: { content?: Array<{ type?: string; text?: string }> }
    reason?: { kind?: string }
  }
}

export interface QqSessionLike {
  id: string
  header?: { parentSession?: string; cwd?: string }
  snapshotEvents(): QqSessionEvent[]
}

export interface QqAgentLike {
  id?: string
  status: string
  session: QqSessionLike
  inbox: {
    nextTurn: unknown[]
    nextStep: Array<{ source?: unknown }>
  }
  ctx: QqHostContext
  inject(message: unknown): void
  followup(message: unknown): void
  steer(message: unknown): void
  cancel(reason: { kind: string }): void
}

export interface QqBridgeChat {
  sessionId: string
  agent: QqAgentLike
}

export interface BridgePort {
  receive(event: unknown): Promise<void>
  send(chatId: string, text: string, sourceSessionId?: string): Promise<unknown>
  notice?(chatId: string, text: string): Promise<unknown>
  routeState?(chatId: string): { busy: boolean; sending: boolean }
  retireDelivery?(chatId: string, sessionId?: string): void
  segments?(chatId: string, segments: unknown[]): Promise<unknown>
  classifySendError?(error: unknown): 'retryable' | 'uncertain'
  chat?(chatId: string): QqBridgeChat | undefined
  reset?(chatId: string): Promise<void>
  adopt?(chatId: string, sessionId: string): Promise<{ ok?: boolean } | undefined>
  flush?(): Promise<void>
  message?(input: unknown): unknown
  scope?(ctx: unknown, sessionId: string, chatId: string): void
  model?(ctx: unknown, sessionId: string): void
  recordedPreset?(sessionId: string): Promise<string | undefined>
  attachWorkspace?(sessionId: string, cwd: string): Promise<void>
}

export interface QqPersonaSummary {
  id: string
  name: string
  expression?: PersonaExpression
}

export interface QqMemoryBinding {
  personaId: string
  channel?: SessionChannel
  purpose?: string
  pending?: boolean
}

export interface QqChannelBindingRow {
  sessionId: string
  personaId?: string
  channel: SessionChannel
}

export interface QqMemoryService {
  version: number
  capabilities?: { conversationMemoryIsolation?: number }
  personas(): QqPersonaSummary[]
  inspect(sessionId: string | undefined): { binding?: QqMemoryBinding; persona?: QqPersonaSummary }
  bind(sessionId: string, personaId: string, channel?: SessionChannel): void
  inherit?(sessionId: string, parentSession?: string): void
  channelBindings(accountId: string): QqChannelBindingRow[]
  conversationNotes?(sessionId: string, args: unknown, signal: AbortSignal): Promise<unknown>
  continue(
    sessionId: string,
    options: { requestId: string; personaId: string; handoff: boolean }
  ): Promise<string>
  createPersona?(name: unknown): unknown
}

export interface QqToolExec {
  name?: string
  agent?: QqAgentLike
  signal: AbortSignal
  arguments?: Record<string, unknown>
}

export interface QqInboundEvent {
  self_id?: string | number
  post_type?: string
  message_type?: string
  user_id?: string | number
  group_id?: string | number
  message_id?: string | number
  message?: string | Array<{ type?: string; data?: { text?: unknown; qq?: unknown } }>
  [key: string]: unknown
}

export interface QqHostContext {
  get?(name: string): unknown
  plugin?(definition: {
    name: string
    inject: string[]
    apply: (ctx: unknown) => void
  }): Promise<unknown> & { dispose(): Promise<void> }
  [key: string]: unknown
}

export interface QqAgentsService {
  get(sessionId: string): QqAgentLike | undefined
  list(): QqAgentLike[]
}

export interface QqSessionsService {
  get(sessionId: string): QqSessionLike | undefined
  flush(session: QqSessionLike): Promise<void>
}

export interface QqSessionController {
  create?(input: { sessionId: string; cwd: string; agentPreset?: string }): Promise<unknown>
  inspect?(sessionId: string): Promise<unknown>
  selectModelForSession?(input: Record<string, unknown>): Promise<unknown>
  modelCatalog?(): Promise<unknown>
}

export interface QqPolicyRuntime {
  readonly host: QqHostContext
  readonly settings: QqSettings
  readonly receipts: QqReceipts
  readonly inbox?: QqAttentionInbox
  routes?: QqPersonaRoutes
  routing?: QqPersonaRouting
  dispatch?: QqAttentionDispatch
  observer?: QqAttentionObserver
  attention: QqPersonaAttention
  interactions: QqInteractions
  groupTasks: QqGroupTasks
  conversationTools: QqConversation
  readonly caller: AsyncLocalStorage<Caller>
  readonly toolCall: AsyncLocalStorage<QqToolExec>
  readonly delivery: AsyncLocalStorage<DeliveryContext>
  readonly replyDecisions: Set<string>
  readonly capacityNotices: Map<string, number>
  readonly chatAdmissionEpoch: Map<string, number>
  bridge?: BridgePort
  connection?: QqConnectionClient
  disposed: boolean
  writeProblem: boolean
  recovering: boolean
  recoveryFailed: boolean
  deliveryProblem: boolean
  generation: number
  admissionEpoch: number
  labelsRefreshedAt: number
  healthTimer?: ReturnType<typeof setTimeout>
  ready: Promise<boolean>
  connectionState: QqConnectionState
  attentionProblem?: string
  memory(): QqMemoryService
  assertActive(): void
  assertInputCurrent(caller: Pick<Caller, 'chatId' | 'epoch' | 'chatEpoch'>): void
  inputEpoch(chatId: string): { epoch: number; chatEpoch: number }
  personaForChat(chatId: string): string
  personaAccountAllowed(personaId: string): boolean
  routedSessionAllowed(sessionId: string, chatId: string): boolean
  isOwnerSession(sessionId: string | undefined): boolean
  canRunGroupTask(sessionId: string | undefined): boolean
  isExecutionSession(sessionId: string | undefined): boolean
  chatForSession(sessionId: string): string | undefined
  prepareSession(sessionId: string, chatId: string): void
  beforeConnectionCall(action?: string, params?: unknown, chatId?: string): void
  explicitReplies(sessionId: string): boolean
  workspace(chatId: string): string
  preset(chatId: string): string | undefined
  defaultModel(fallback: unknown): unknown
  modelSelection(sessionId: string, fallback: unknown): NativeModelSelectionRef
  persistenceError(error: unknown): void
  cancelInbox(chatId?: string, exceptMessageId?: string): void
  admitEvent(
    event: QqInboundEvent,
    next: () => Promise<void>,
    item?: InboxMessage,
    ambient?: boolean,
    receivedEpoch?: number
  ): Promise<void>
  flushAdmission(admission: AdmissionMetadata): Promise<void>
  transfer(
    key: string,
    sender: string,
    text: string,
    signal: AbortSignal,
    chatId: string,
    caller?: Caller
  ): Promise<void>
  refreshStatus(connected: boolean): void
}

export function getHostService<T = unknown>(ctx: unknown, name: string): T | undefined {
  if (!ctx || typeof ctx !== 'object') {
    return undefined
  }
  const host = ctx as QqHostContext
  if (typeof host.get === 'function') {
    return host.get(name) as T | undefined
  }
  return host[name] as T | undefined
}
