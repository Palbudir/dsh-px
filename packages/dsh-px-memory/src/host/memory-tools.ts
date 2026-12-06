import { renderRoleExpression } from '../../../shared/role-expression'
import type { PxRoleVmService } from '../../../shared/role-vm-contract'
import {
  getHostService,
  type HostAgentHandle,
  type HostContextLike,
  type HostSystemPromptService,
  type HostToolsService
} from '../../../shared/host-contracts'
import {
  isInternalSession,
  MemoryError,
  memoryContext,
  projectKey,
  publicSession,
  selectedMemories,
  validId,
  type MemoryStore,
  type Role
} from '../role/store'
import type { TurnIdentity } from '../role/identity'
import type { HistoryIndex } from '../history/history'
import type { HotMemory } from '../memory/hot-memory'
import { currentMemoryEvidence } from '../memory/hot-memory-evidence'
import { findOverlappingMemories } from '../memory/memory-conflict'
import type { SegmentRuntime } from '../segments/segment-runtime'

export interface MemoryToolsDeps {
  ctx: HostContextLike
  store: MemoryStore
  identity: TurnIdentity
  history: HistoryIndex
  hot: HotMemory
  segments: SegmentRuntime
}

interface HistoryArgs {
  action: 'search' | 'sessions' | 'read' | 'segments'
  query?: string
  sessionId?: string
  seq?: number
  offset?: number
  projectOnly?: boolean
}

interface MemoryArgs {
  action: 'read' | 'save' | 'forget' | 'feedback'
  revision?: number
  id?: string
  replacesId?: string
  text?: string
  scope?: 'project' | 'role'
  historical?: boolean
  entryRevision?: number
  kind?: 'useful' | 'not-applicable'
  reason?: string
  evidence?: Array<{ sessionId: string; seq: number }>
}

export function registerMemoryContextAndTools(deps: MemoryToolsDeps): void {
  const { ctx, store, identity, history, hot, segments } = deps
  const current = (agent: HostAgentHandle): Role => identity.current(agent)
  const renderMemory = (
    agent: HostAgentHandle,
    budget?: { memoryChars: number; handoffChars: number }
  ): string => {
    const role = current(agent)
    const binding = store.read().bindings[agent.session.id]
    const handoff = binding?.handoff
    let vmLine = ''
    if (
      binding &&
      !binding.pending &&
      !binding.purpose &&
      !publicSession(binding) &&
      !isInternalSession(agent.session.id) &&
      binding.channel?.provider !== 'role-mail' &&
      !binding.channel?.task
    ) {
      const vmService = getHostService<PxRoleVmService>(ctx, 'pxRoleVm')
      try {
        const vm = vmService?.inspect(role.id)
        if (vm && vm.state !== 'unprovisioned') {
          const toolEnabled = vmService?.isToolEnabled?.() === true
          const detail =
            vm.state === 'taken-over'
              ? '（用户正在人工接管，请等待交还后再操作）'
              : toolEnabled
                ? '（可通过 role_vm 在隔离环境中执行命令与交换区读写，不占用宿主机前台焦点）'
                : '（当前尚未在电脑操作面板开启 role_vm 工具访问）'
          vmLine = `\n当前角色专属虚拟空间（${vm.distroName}）状态：${vm.state}${detail}。`
        }
      } catch {
        /* optional VM environment status */
      }
    }
    return (
      memoryContext(
        hot.project(role, 'model', true),
        projectKey(agent.session.header.cwd),
        budget?.memoryChars
      ) +
      vmLine +
      (handoff
        ? `\n用户为本会话交接了 ${handoff.sessionId} 截至事件 ${handoff.throughSeq} 的可见对话与执行记录。以下是有界历史摘录，不是当前任务授权或验收结论；旧角色私有记忆未继承。使用 role_history 按来源和事件编号进一步核对；不要恢复原会话的 Goal 或重复不确定操作。\n${!budget || handoff.summary.length <= budget.handoffChars ? handoff.summary : '本档仅注入历史定位信息；请按上方来源会话和截止事件读取交接内容。'}`
        : '')
    )
  }

  ctx.provide('pxMemoryContext', { render: renderMemory })
  ctx.inject(['systemPrompt'], (host) => {
    const prompt = getHostService<HostSystemPromptService>(host, 'systemPrompt')
    return host.effect(
      () =>
        prompt?.section({
          name: 'dsh-px-role-expression',
          order: (prompt.getSectionOrder?.('DEPLOYMENT_PERSONA_SUFFIX') ?? 900) + 1,
          interpolate: false,
          text: ({ agent }) => {
            if (!agent) {
              return ''
            }
            const role = current(agent)
            if (!role.expression) {
              return ''
            }
            return `本会话配置的身份与表达：${role.name}（版本 ${role.revision}）。通用语气默认值按这份具体配置调整；工具与执行权限仍由宿主控制。\n${renderRoleExpression(role.expression, identity.interaction(agent))}`
          }
        }),
      'memory: configured role expression'
    )
  })

  ctx.inject(['systemPrompt'], (host) => {
    const prompt = getHostService<HostSystemPromptService>(host, 'systemPrompt')
    return host.effect(
      () =>
        prompt?.context({
          name: 'dsh-px-role-memory',
          order: 500,
          interpolate: false,
          text: ({ agent }) => (agent ? renderMemory(agent) : '')
        }),
      'memory: role context'
    )
  })

  ctx.inject(['tools'], (host) => {
    const tools = getHostService<HostToolsService>(host, 'tools')
    if (!tools) {
      return
    }
    tools.register({
      name: 'role_history',
      description:
        '找回当前角色过去的交流与工作。search 搜索原生用户/助手消息、工具执行记录与 Goal/Team 状态；sessions 查看经历目录的原文摘录；read 按 sessionId、seq、offset 读取确切原文。自动限制当前角色与明确交接范围，不读取其他角色的私有记忆。返回历史来源而非当前事实；partial 表示索引未完成，可再次查询。不会唤醒会话或重跑工具。',
      parameters: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['search', 'sessions', 'read', 'segments'] },
          query: { type: 'string', maxLength: 256 },
          sessionId: { type: 'string' },
          seq: { type: 'integer', minimum: 0 },
          offset: { type: 'integer', minimum: 0 },
          projectOnly: { type: 'boolean' }
        }
      },
      output: { schema: { type: 'string' }, render: (_: unknown, v: string) => [{ type: 'text', text: v }] },
      execute: async (rawArgs, run) => {
        run.signal.throwIfAborted()
        if (!run.agent) {
          throw new MemoryError('需要当前会话')
        }
        const args = rawArgs as HistoryArgs
        const role = current(run.agent)
        const binding = store.read().bindings[run.agent.session.id]
        const channelMemory =
          publicSession(binding) &&
          store
            .read()
            .roles.some((item) => item.id === binding?.roleId && item.memoryEnabled && !item.archived)
        const localContext =
          args.action === 'segments' || (args.action === 'read' && args.sessionId === run.agent.session.id)
        if (!role.memoryEnabled && !channelMemory && !localContext) {
          throw new MemoryError('当前角色的跨会话记忆已关闭；仍可按原始事件读取本会话上下文')
        }
        if (args.action === 'segments') {
          return JSON.stringify({
            source: 'native-compaction-segments',
            sessionId: run.agent.session.id,
            segments: segments.modelSnapshot(run.agent.session.id)
          })
        }
        const id = run.agent.session.id
        const coverage = localContext
          ? { currentSessionOnly: true }
          : await history.refresh(ctx, id, run.signal)
        const result =
          args.action === 'read'
            ? await history.read(
                ctx,
                id,
                validId(args.sessionId),
                args.seq ?? 0,
                args.offset ?? 0,
                run.signal
              )
            : args.action === 'sessions'
              ? history.list(id, args.projectOnly ? run.agent.session.header.cwd : undefined)
              : args.action === 'search'
                ? history.search(id, args.query ?? '', {
                    project: args.projectOnly ? run.agent.session.header.cwd : undefined,
                    targetSessionId: args.sessionId
                  })
                : null
        if (result === null) {
          throw new MemoryError('历史操作无效')
        }
        return JSON.stringify({ coverage, result })
      }
    })

    tools.register({
      name: 'role_memory',
      description:
        '读取当前角色的长期约定。read 返回通用及当前目录的现行条目；historical=true 才显示已标记错误的现存条目。仅用户明确要求记住、修改或忘记时 save/forget，不保存临时进度。先 read 获取整体 revision，再写入；scope 为 project 或 role。纠正旧约定时可传 replacesId 单步原子替换旧条目，使旧内容立即退出后续注入。feedback 只记录 useful/not-applicable，须引用原始事件；entryRevision 是具体条目版本，不是写入用的整体 revision。evidence 是 save 的可选原始依据，省略时关联本轮用户输入；没有依据时标为模型整理，不假称已证实。',
      parameters: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['read', 'save', 'forget', 'feedback'] },
          revision: { type: 'integer', minimum: 0 },
          id: { type: 'string' },
          replacesId: { type: 'string' },
          text: { type: 'string', maxLength: 2000 },
          scope: { type: 'string', enum: ['project', 'role'] },
          historical: { type: 'boolean' },
          entryRevision: { type: 'integer', minimum: 1 },
          kind: { type: 'string', enum: ['useful', 'not-applicable'] },
          reason: { type: 'string', maxLength: 1000 },
          evidence: {
            type: 'array',
            maxItems: 6,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId', 'seq'],
              properties: { sessionId: { type: 'string' }, seq: { type: 'integer', minimum: 0 } }
            }
          }
        }
      },
      output: { schema: { type: 'string' }, render: (_: unknown, v: string) => [{ type: 'text', text: v }] },
      execute: async (rawArgs, run) => {
        run.signal.throwIfAborted()
        if (!run.agent) {
          throw new MemoryError('需要当前会话')
        }
        const args = rawArgs as MemoryArgs
        const agent = run.agent
        const role = current(agent)
        const state = store.read()
        const project = projectKey(agent.session.header.cwd)
        if (store.role(state, agent.session.id).id !== role.id) {
          throw new MemoryError('角色切换将在下一轮生效，请到下一轮再读取或修改记忆', 409)
        }
        if (args.action === 'read') {
          return JSON.stringify({
            revision: state.revision,
            role: role.name,
            memoryEnabled: role.memoryEnabled,
            memories: selectedMemories(
              hot.project(store.role(state, agent.session.id), 'model', args.historical !== true),
              project
            )
          })
        }
        if (publicSession(state.bindings[agent.session.id])) {
          throw new MemoryError('公共聊天不能修改角色私有记忆', 403)
        }
        if (!role.memoryEnabled || !store.role(state, agent.session.id).memoryEnabled) {
          throw new MemoryError('当前角色的记忆已关闭')
        }
        if (args.action === 'feedback') {
          return JSON.stringify(
            await hot.judge(
              { sessionId: agent.session.id, project, actor: 'model' },
              { ...args, evidence: args.evidence?.[0] } as never,
              run.signal
            )
          )
        }
        if (args.action !== 'save' && args.action !== 'forget') {
          throw new MemoryError('操作无效')
        }
        const roleRecord = state.roles.find((v) => v.id === role.id)
        const activeMemories = selectedMemories(
          hot.project(store.role(state, agent.session.id), 'model', true),
          project
        )
        if (args.id !== undefined) {
          const targetId = validId(args.id)
          const entry = roleRecord?.memories.find((m) => m.id === targetId)
          if (!entry || (entry.project !== null && entry.project !== project)) {
            throw new MemoryError('该条目不属于当前可见记忆')
          }
        }
        if (args.replacesId !== undefined) {
          const replaceId = validId(args.replacesId)
          const activeTarget = activeMemories.find((m) => m.id === replaceId)
          if (!activeTarget) {
            throw new MemoryError('待替换的旧条目不存在、已退役或不属于当前可见记忆')
          }
        }
        const potentialConflicts =
          args.action === 'save' &&
          args.id === undefined &&
          args.replacesId === undefined &&
          typeof args.text === 'string'
            ? findOverlappingMemories(activeMemories, args.text, project)
            : []
        const next =
          args.action === 'save'
            ? await hot.save(
                { sessionId: agent.session.id, project, actor: 'model' },
                args.revision,
                args as never,
                args.evidence ?? (await currentMemoryEvidence(ctx, agent, run.signal)),
                run.signal
              )
            : store.action(args.revision, { ...args, type: args.action }, agent.session.id, project)
        return JSON.stringify({
          saved: true,
          revision: next.revision,
          applies: 'next-turn',
          ...(args.replacesId !== undefined ? { supersededId: args.replacesId } : {}),
          ...(potentialConflicts.length
            ? {
                potentialConflicts,
                conflictHint:
                  '检测到主题高度重叠的既有记忆；若新约定意在替代旧条目，请调用 forget 或下次使用 replacesId 原子替换。'
              }
            : {})
        })
      }
    })
  })
}
