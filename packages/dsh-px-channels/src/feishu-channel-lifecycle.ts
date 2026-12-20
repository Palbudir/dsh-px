import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ChannelInbox } from './core/channel-inbox'
import type { ChannelDispatch } from './core/channel-dispatch'
import type { ChannelSendQueue } from './core/channel-send-queue'
import type { OfficialImConsumerHandle } from './core/official-im-consumer'
import type { FeishuAttention } from './feishu-attention'
import type { FeishuControls } from './feishu-controls'
import { ChannelError } from './channel-settings'
import {
  attachFeishuWorkspace,
  drainFeishuSessions,
  feishuHash,
  feishuServiceOf,
  openFeishuSession,
  type FeishuAgentHandle,
  type FeishuHostContext,
  type FeishuMemoryService,
  type FeishuRunnerDeps
} from './feishu-session-runner'
import { resolveOfficialImFormattedBlocks } from './core/official-im-media'
import type { OfficialImService } from './core/official-im'
import type { PendingChannelMessage } from './core/channel-inbox'
import type { NativeChannelAdmission } from './core/channel-admission'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import { channelRoute, type ChannelAccount } from './channel-settings'

export async function prepareFeishuChannelAdmission(params: {
  deps: FeishuRunnerDeps
  host: FeishuHostContext
  opening: Map<string, Promise<Agent>>
  row: PendingChannelMessage
  signal: AbortSignal
  allowed: (row: PendingChannelMessage) => boolean
  owns: (agent: Agent) => boolean
  sessionId: (row: PendingChannelMessage) => string
}): Promise<NativeChannelAdmission> {
  if (!params.allowed(params.row)) {
    throw new ChannelError('渠道路由已变化，旧消息没有转交新角色', 409)
  }
  const id = params.sessionId(params.row)
  let pending = params.opening.get(id)
  if (!pending) {
    pending = openFeishuSession(params.deps, params.row, params.signal).finally(() =>
      params.opening.delete(id)
    )
    params.opening.set(id, pending)
  }
  const agent = await pending
  await attachFeishuWorkspace(params.host, agent)
  return {
    agent,
    sessions: feishuServiceOf(params.host)<Pick<SessionStore, 'flush'>>('sessions'),
    resolveContent: (item, sig) =>
      resolveOfficialImFormattedBlocks(
        feishuServiceOf(params.host)<OfficialImService | undefined>('im'),
        item.event.reply,
        item.event.text,
        sig
      ),
    validate: () => params.allowed(params.row) && params.owns(agent)
  }
}

export function checkFeishuChannelOwns(params: {
  account: ChannelAccount
  current: () => ChannelAccount | undefined
  memory: () => FeishuMemoryService
  sessionId: (row: PendingChannelMessage) => string
  agentInput: unknown
}): boolean {
  const agent = params.agentInput as { session: { id: string } } | undefined
  const binding = params.memory().inspect(agent?.session.id)?.binding
  const channel = binding?.channel
  const current = params.current()
  const route = current && channel ? channelRoute(current, channel.conversationId) : undefined
  return (
    !!binding &&
    !binding.pending &&
    !!route &&
    binding.roleId === route.roleId &&
    channel?.provider === params.account.provider &&
    channel.accountId === params.account.accountId &&
    channel.access === 'public' &&
    !channel.task &&
    agent?.session.id ===
      params.sessionId({
        event: { conversationId: channel.conversationId },
        recipient: route
      } as PendingChannelMessage)
  )
}

export function feishuChannelSessionId(account: ChannelAccount, row: PendingChannelMessage): string {
  return (
    'px-channel-' +
    feishuHash([account.accountId, account.fingerprint, row.event.conversationId, row.recipient])
  )
}

export function resolveFeishuPendingReply(params: {
  closed: boolean
  aborted: boolean
  inbox: ChannelInbox
  tools: Map<Promise<unknown>, { sessionId: string; name: string }>
  memory: () => FeishuMemoryService
  id: string
  revision: string
  decision: 'sent' | 'release'
}): void {
  const { closed, aborted, inbox, tools, memory, id, revision, decision } = params
  if (closed || aborted) {
    throw new ChannelError('渠道已停止，请先重新启用后核对', 409)
  }
  const reply = inbox.pendingReply(id)
  if (!reply) {
    throw new ChannelError('回复已结算，请刷新查看', 409)
  }
  if (
    [...tools.values()].some(
      (tool) =>
        tool.name === 'channel_reply' &&
        memory().inspect(tool.sessionId)?.binding?.channel?.conversationId === reply.conversationId
    )
  ) {
    throw new ChannelError('本聊天仍有回复正在发送，请等其结束后核对', 409)
  }
  inbox.resolveReply(id, revision, decision)
}

export async function disposeFeishuChannelResources(params: {
  requestStop: () => void
  attention: FeishuAttention
  controls: FeishuControls
  sendQueue: ChannelSendQueue
  dispatch: ChannelDispatch
  recovery?: Promise<void>
  opening: Map<string, Promise<Agent>>
  handles: Map<string, FeishuAgentHandle>
  borrowed: Map<string, Agent>
  tools: Map<Promise<unknown>, { sessionId: string; name: string }>
  consumerStop: AbortController
  getLease: () => OfficialImConsumerHandle | undefined
  clearLease: () => void
  inbox: ChannelInbox
}): Promise<void> {
  params.requestStop()
  await params.attention.dispose()
  await params.controls.drain()
  await params.sendQueue.drain()
  await params.dispatch.dispose()
  await params.recovery
  await drainFeishuSessions({
    opening: params.opening,
    handles: params.handles,
    borrowed: params.borrowed,
    tools: params.tools
  })
  params.consumerStop.abort()
  params.getLease()?.dispose()
  params.clearLease()
  params.handles.clear()
  params.borrowed.clear()
  params.inbox.close()
}
