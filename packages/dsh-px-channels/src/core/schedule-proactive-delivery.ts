import { getHostService } from '../../../shared/host-contracts'
import type { PxRoleVmService } from '../../../shared/role-vm-contract'
import {
  scheduleReportTargetKey,
  type PxChannelProactiveTarget,
  type PxScheduleChannelsBridge,
  type ScheduleProactiveReportInput
} from '../../../shared/schedule-role-contract'
import { channelRoute, type NativeChannelSettings } from '../channel-settings'
import type { FeishuChannel } from '../feishu-channel'
import {
  findConnectorBot,
  isBotConnected,
  makeChatKey,
  officialBotFingerprint,
  providerDisplayName,
  type OfficialImConnectorService,
  type OfficialImService
} from './official-im'

interface RoleResourcesLike {
  allowsChannel?: (roleId: string, provider: string, accountId: string) => boolean
}

interface PxQqProactiveLike {
  proactiveTargets?: (roleId: string) => string[]
  deliverProactiveReport?: (
    roleId: string,
    conversationId: string,
    text: string
  ) => Promise<{ delivered: boolean; detail: string }>
}

export interface ScheduleProactiveDeliveryDeps {
  ctx: unknown
  runtimes: ReadonlyMap<string, FeishuChannel>
  getSettings: () => NativeChannelSettings | undefined
  getIm: () => OfficialImService | undefined
  getImConnector: () => OfficialImConnectorService | undefined
}

function safeReportFileName(scheduleId: string): string {
  const cleaned = scheduleId
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/\.{2,}/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 64)
  return `schedule-report-${cleaned || 'task'}.md`
}

export function createScheduleProactiveBridge(deps: ScheduleProactiveDeliveryDeps): PxScheduleChannelsBridge {
  const listAuthorizedTargets = (roleId: string): PxChannelProactiveTarget[] => {
    const out: PxChannelProactiveTarget[] = []
    const seen = new Set<string>()
    const resources = getHostService<RoleResourcesLike>(deps.ctx, 'pxRoleResources')

    const settings = deps.getSettings()
    if (settings) {
      try {
        const snapshot = settings.read()
        if (snapshot.componentEnabled) {
          for (const account of snapshot.configuration.accounts) {
            if (!account.enabled || !account.authorizedUsers.length) {
              continue
            }
            if (resources?.allowsChannel?.(roleId, account.provider, account.accountId) !== true) {
              continue
            }
            const runtime = deps.runtimes.get(account.accountId)
            if (!runtime) {
              continue
            }
            const authorizedSet = new Set(account.authorizedUsers)
            for (const chat of runtime.inbox.observedDirectChats(50)) {
              if (!authorizedSet.has(chat.actorId)) {
                continue
              }
              if (channelRoute(account, chat.conversationId).roleId !== roleId) {
                continue
              }
              const target = {
                kind: 'official-im' as const,
                provider: account.provider,
                accountId: account.accountId,
                conversationId: chat.conversationId
              }
              const targetKey = scheduleReportTargetKey(target)
              if (seen.has(targetKey)) {
                continue
              }
              seen.add(targetKey)
              out.push({
                targetKey,
                label: `${providerDisplayName(account.provider)}私聊 (${chat.actorId})`,
                target,
                roleId
              })
            }
          }
        }
      } catch {
        /* settings temporarily unavailable */
      }
    }

    const pxQq = getHostService<PxQqProactiveLike>(deps.ctx, 'pxQq')
    for (const conversationId of pxQq?.proactiveTargets?.(roleId) ?? []) {
      const target = { kind: 'qq-onebot' as const, conversationId }
      const targetKey = scheduleReportTargetKey(target)
      if (!seen.has(targetKey)) {
        seen.add(targetKey)
        out.push({
          targetKey,
          label: `个人 QQ 私聊 (${conversationId.replace(/^private:/, '')})`,
          target,
          roleId
        })
      }
    }

    const roleVm = getHostService<PxRoleVmService>(deps.ctx, 'pxRoleVm')
    if (roleVm?.version === 1) {
      try {
        if (roleVm.inspect(roleId).state !== 'unprovisioned') {
          const target = { kind: 'vm-dropzone' as const }
          const targetKey = scheduleReportTargetKey(target)
          if (!seen.has(targetKey)) {
            seen.add(targetKey)
            out.push({
              targetKey,
              label: '角色虚拟空间收件区（dropzone/inbox）',
              target,
              roleId
            })
          }
        }
      } catch {
        /* ignore invalid roleId */
      }
    }

    return out
  }

  const deliverScheduleReport = async (
    input: ScheduleProactiveReportInput
  ): Promise<{ delivered: boolean; detail: string }> => {
    const allowed = listAuthorizedTargets(input.roleId)
    const wantedKey = scheduleReportTargetKey(input.target)
    if (!allowed.some((item) => item.targetKey === wantedKey)) {
      return { delivered: false, detail: '主动汇报目标已失效或未获该角色授权' }
    }
    const body = `[定时汇报 · ${input.title}]\n${input.summary.trim()}`.slice(0, 1900)

    if (input.target.kind === 'vm-dropzone') {
      const roleVm = getHostService<PxRoleVmService>(deps.ctx, 'pxRoleVm')
      if (roleVm?.version !== 1) {
        return { delivered: false, detail: '角色虚拟空间服务未就绪' }
      }
      const entry = roleVm.dropFile(input.roleId, 'inbox', safeReportFileName(input.scheduleId), body + '\n')
      return { delivered: true, detail: `已投递至虚拟空间 inbox/${entry.name}` }
    }

    if (input.target.kind === 'qq-onebot') {
      const pxQq = getHostService<PxQqProactiveLike>(deps.ctx, 'pxQq')
      if (!pxQq?.deliverProactiveReport) {
        return { delivered: false, detail: 'QQ 主动汇报服务未启用' }
      }
      return pxQq.deliverProactiveReport(input.roleId, input.target.conversationId, body)
    }

    const im = deps.getIm()
    const imConnector = deps.getImConnector()
    const settings = deps.getSettings()
    if (!im || !imConnector || !settings) {
      return { delivered: false, detail: '官方 IM 连接服务未就绪' }
    }
    const officialTarget = input.target
    const account = settings
      .read()
      .configuration.accounts.find(
        (row) =>
          row.accountId === officialTarget.accountId &&
          row.provider === officialTarget.provider &&
          row.enabled
      )
    if (!account) {
      return { delivered: false, detail: '渠道账号已停用或不存在' }
    }
    const bot = findConnectorBot(imConnector, account.accountId)
    if (!bot || !isBotConnected(bot, imConnector.state(bot.id))) {
      return { delivered: false, detail: '官方机器人当前未在线' }
    }
    if (officialBotFingerprint(bot) !== account.fingerprint) {
      return { delivered: false, detail: '官方机器人身份指纹已变化，拒绝发送' }
    }
    const result = await im.send(makeChatKey(bot.satoriId, input.target.conversationId), body, {
      operationId: `px-sched:${input.deliveryKey}`,
      signal: input.signal
    })
    if (result.status === 'confirmed') {
      return { delivered: true, detail: `已发送至 ${providerDisplayName(account.provider)}私聊` }
    }
    return {
      delivered: false,
      detail: result.error ?? `渠道发送状态：${result.status}`
    }
  }

  return {
    version: 1,
    listAuthorizedTargets,
    deliverScheduleReport
  }
}
