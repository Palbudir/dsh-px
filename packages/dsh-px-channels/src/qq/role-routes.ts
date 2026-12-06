import { randomUUID } from 'node:crypto'
import { QqError } from './policy'
import { validAttentionChat } from './attention'

export interface QqRouteTransition {
  id: string
  targetRoleId: string
  targetSessionId: string
  previousSessionId?: string
}

export interface QqRoleRoute {
  roleId: string
  revision: number
  sessions: Record<string, string>
  pending?: QqRouteTransition
}

export interface QqRoleRouteState {
  schema: 1
  revision: number
  chats: Record<string, QqRoleRoute>
}

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= 200 && !/[\r\n\0]/.test(value)

const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0

const own = <T>(rows: Record<string, T>, id: string): T | undefined =>
  Object.hasOwn(rows, id) ? rows[id] : undefined

/** Local transport configuration only. Original transcripts remain in native sessions. */
export function parseRoleRoutes(value: unknown): QqRoleRouteState {
  if (value === undefined) {
    return { schema: 1, revision: 0, chats: Object.create(null) }
  }
  const state = structuredClone(value) as QqRoleRouteState
  if (
    !state ||
    state.schema !== 1 ||
    !integer(state.revision) ||
    !state.chats ||
    typeof state.chats !== 'object' ||
    Array.isArray(state.chats) ||
    Object.keys(state.chats).length > 500
  ) {
    throw new QqError('QQ 角色路由记录无效，未覆盖原记录', 503)
  }
  for (const [chatId, route] of Object.entries(state.chats)) {
    if (
      !validAttentionChat(chatId) ||
      !route ||
      !identifier(route.roleId) ||
      !integer(route.revision) ||
      !route.sessions ||
      typeof route.sessions !== 'object' ||
      Array.isArray(route.sessions) ||
      Object.keys(route.sessions).length > 30 ||
      Object.entries(route.sessions).some(([role, session]) => !identifier(role) || !identifier(session))
    ) {
      throw new QqError('QQ 角色路由条目无效，未覆盖原记录', 503)
    }
    if (route.pending !== undefined) {
      const p = route.pending
      if (
        !p ||
        !identifier(p.id) ||
        !identifier(p.targetRoleId) ||
        !identifier(p.targetSessionId) ||
        (p.previousSessionId !== undefined && !identifier(p.previousSessionId))
      ) {
        throw new QqError('QQ 角色切换记录无效，未自动恢复', 503)
      }
    }
  }
  return state
}

/** The inbox SQLite owner commits one small routing record using compare-and-swap. */
export class QqRoleRoutes {
  constructor(
    private readonly persistence: {
      read(): QqRoleRouteState
      write(expectedRevision: number, next: QqRoleRouteState): void
    }
  ) {}

  snapshot(): QqRoleRouteState {
    return parseRoleRoutes(this.persistence.read())
  }

  route(chatId: string): QqRoleRoute | undefined {
    if (!validAttentionChat(chatId)) {
      throw new QqError('QQ 聊天标识无效')
    }
    return own(this.snapshot().chats, chatId)
  }

  begin(
    chatId: string,
    revision: number,
    targetRoleId: string,
    previous: { roleId: string; sessionId?: string }
  ): QqRouteTransition {
    if (
      !validAttentionChat(chatId) ||
      !identifier(targetRoleId) ||
      !identifier(previous.roleId) ||
      (previous.sessionId !== undefined && !identifier(previous.sessionId))
    ) {
      throw new QqError('QQ 角色切换参数无效')
    }
    const state = this.snapshot()
    const old = own(state.chats, chatId)
    if (revision !== state.revision) {
      throw new QqError('QQ 角色路由已变化，请刷新后重试', 409)
    }
    if (old?.pending) {
      throw new QqError('这个聊天仍有未完成的角色切换，请先恢复或取消', 409)
    }
    const sessions = { ...(old?.sessions ?? {}) }
    if (previous.sessionId) {
      Object.defineProperty(sessions, previous.roleId, {
        value: previous.sessionId,
        enumerable: true,
        writable: true,
        configurable: true
      })
    }
    const pending: QqRouteTransition = {
      id: randomUUID(),
      targetRoleId,
      targetSessionId: own(sessions, targetRoleId) ?? 'px-qq-role-' + randomUUID(),
      ...(previous.sessionId ? { previousSessionId: previous.sessionId } : {})
    }
    const route: QqRoleRoute = {
      roleId: previous.roleId,
      revision: (old?.revision ?? 0) + 1,
      sessions,
      pending
    }
    const next = parseRoleRoutes({
      ...state,
      revision: state.revision + 1,
      chats: { ...state.chats, [chatId]: route }
    })
    this.persistence.write(state.revision, next)
    return structuredClone(pending)
  }

  finish(chatId: string, transitionId: string, mode: 'commit' | 'abort'): QqRoleRoute {
    if (!['commit', 'abort'].includes(mode)) {
      throw new QqError('角色路由提交操作无效')
    }
    const state = this.snapshot()
    const route = own(state.chats, chatId)
    const pending = route?.pending
    if (!route || !pending || pending.id !== transitionId) {
      throw new QqError('角色切换记录已经改变，未提交旧结果', 409)
    }
    const sessions = { ...route.sessions }
    if (mode === 'commit') {
      Object.defineProperty(sessions, pending.targetRoleId, {
        value: pending.targetSessionId,
        enumerable: true,
        writable: true,
        configurable: true
      })
    }
    const nextRoute: QqRoleRoute = {
      roleId: mode === 'commit' ? pending.targetRoleId : route.roleId,
      revision: route.revision + 1,
      sessions
    }
    this.persistence.write(
      state.revision,
      parseRoleRoutes({
        ...state,
        revision: state.revision + 1,
        chats: { ...state.chats, [chatId]: nextRoute }
      })
    )
    return nextRoute
  }

  assertSettled(chatId: string): void {
    if (this.route(chatId)?.pending) {
      throw new QqError('此聊天的角色切换尚未完成，新消息已保留，请先在 QQ 设置中恢复或取消', 409)
    }
  }

  revision(chatId: string): number {
    return this.route(chatId)?.revision ?? 0
  }
}
