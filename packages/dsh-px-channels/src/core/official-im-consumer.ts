import { setTimeout as delay } from 'node:timers/promises'
import type { ImBot } from '@deepseek-ai/dsh-im-connector'
import { officialImEvidence, type FeishuAccountBinding } from './official-im-evidence'
import type { ChannelInbox, ChannelInboxEvent, ChannelRecipient } from './channel-inbox'
import {
  connectorPlatformToProvider,
  findConnectorBot,
  isBotConnected,
  officialBotFingerprint,
  type OfficialImIntake
} from './official-im'

export type NativeFeishuIntake = OfficialImIntake

export interface FeishuConsumerOptions {
  epoch: string
  signal?: AbortSignal
  authorize: (event: ChannelInboxEvent) => boolean
  destination: (event: ChannelInboxEvent) => ChannelRecipient
  available: (signal: AbortSignal) => void | Promise<void>
  failed: (error: unknown) => void | Promise<void>
  intercept?: (id: string, event: ChannelInboxEvent, signal: AbortSignal) => Promise<boolean>
}

export interface OfficialImConsumerHandle {
  readonly satoriId: string
  readonly connectorId: string
  isOnline(): boolean
  dispose(): void
}

async function resolveOfficialBot(
  intake: OfficialImIntake,
  accountId: string,
  signal: AbortSignal
): Promise<ImBot> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const bot = findConnectorBot(intake.imConnector, accountId)
    if (bot) {
      return bot
    }
    if (attempt >= 99) {
      throw new Error('未在官方 IM 连接器中找到对应机器人')
    }
    try {
      await delay(100, undefined, { signal })
    } catch {
      signal.throwIfAborted()
    }
  }
}

/** Attach an `im/message` waterfall listener for one PX-managed official IM bot (`lark` or `qq`). */
export async function startOfficialImConsumer(
  intake: OfficialImIntake,
  account: FeishuAccountBinding,
  inbox: ChannelInbox,
  options: FeishuConsumerOptions
): Promise<OfficialImConsumerHandle> {
  if (
    typeof options.epoch !== 'string' ||
    !options.epoch.trim() ||
    options.epoch.length > 512 ||
    /[\r\n\0]/.test(options.epoch)
  ) {
    throw new Error('接收生命周期标识无效')
  }
  if (
    !intake?.im ||
    typeof intake.im.send !== 'function' ||
    !intake.imConnector ||
    typeof intake.imConnector.list !== 'function' ||
    typeof intake.imConnector.state !== 'function' ||
    typeof intake.imConnector.observe !== 'function' ||
    typeof intake.onMessage !== 'function'
  ) {
    throw new Error('官方 IM 运行时接口尚未就绪')
  }
  const provider = account.provider ?? 'feishu'
  const binding = Object.freeze({
    botId: account.botId,
    fingerprint: account.fingerprint,
    provider
  })
  const controller = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  signal.throwIfAborted()

  const bot = await resolveOfficialBot(intake, binding.botId, signal)
  signal.throwIfAborted()

  const actualProvider = connectorPlatformToProvider(bot.platform)
  if (actualProvider !== binding.provider || officialBotFingerprint(bot) !== binding.fingerprint) {
    throw new Error('官方 IM 机器人身份或平台类型不匹配')
  }

  let active = false
  let releaseMessage: (() => void) | undefined
  let releaseObserve: (() => void) | undefined

  const report = (error: unknown) => {
    try {
      void Promise.resolve(options.failed(error)).catch(() => {})
    } catch {}
  }

  const notify = () => {
    if (!active || signal.aborted) {
      return
    }
    try {
      void Promise.resolve(options.available(signal)).catch(report)
    } catch (error) {
      report(error)
    }
  }

  const isOnline = (): boolean => {
    if (!active || signal.aborted) {
      return false
    }
    const latest = findConnectorBot(intake.imConnector, bot.id)
    if (!latest || officialBotFingerprint(latest) !== binding.fingerprint) {
      return false
    }
    return isBotConnected(latest, intake.imConnector.state(latest.id))
  }

  const dispose = () => {
    active = false
    signal.removeEventListener('abort', dispose)
    const offMsg = releaseMessage
    const offObs = releaseObserve
    releaseMessage = undefined
    releaseObserve = undefined
    controller.abort(new Error('PX 官方 IM 接收已停止'))
    if (typeof offMsg === 'function') {
      try {
        offMsg()
      } catch (error) {
        report(error)
      }
    }
    if (typeof offObs === 'function') {
      try {
        offObs()
      } catch (error) {
        report(error)
      }
    }
  }

  signal.addEventListener('abort', dispose, { once: true })

  try {
    const offMsg = intake.onMessage(async (event, next) => {
      if (event?.message?.chat?.bot !== bot.satoriId) {
        return next()
      }
      if (!active || signal.aborted) {
        return next()
      }
      if (event.message.sender?.self === true) {
        return { kind: 'ignored', reason: 'self' }
      }
      const evidence = officialImEvidence(event.message, {
        ...binding,
        satoriId: bot.satoriId
      })
      if (!evidence) {
        return { kind: 'ignored', reason: 'empty-text' }
      }
      if (!options.authorize(evidence.envelope)) {
        throw new Error('此官方 IM 消息不在当前获准接收范围内')
      }
      const destination = options.destination(evidence.envelope)
      const result = inbox.accept(evidence.envelope, destination, signal)
      if (!result.duplicate && (await options.intercept?.(result.id, evidence.envelope, signal))) {
        return { kind: 'handled', by: 'dsh-px-channels' }
      }
      if (!result.duplicate) {
        notify()
      }
      return { kind: 'handled', by: 'dsh-px-channels' }
    })
    if (typeof offMsg !== 'function') {
      throw new Error('官方 IM 接口未返回事件注销句柄')
    }
    releaseMessage = offMsg

    let lastConnected = isBotConnected(bot, intake.imConnector.state(bot.id))
    const offObs = intake.imConnector.observe(() => {
      if (!active || signal.aborted) {
        return
      }
      const latest = findConnectorBot(intake.imConnector, bot.id)
      const connected = latest ? isBotConnected(latest, intake.imConnector.state(latest.id)) : false
      if (connected && !lastConnected) {
        notify()
      }
      lastConnected = connected
    })
    releaseObserve = typeof offObs === 'function' ? offObs : undefined

    signal.throwIfAborted()
    inbox.recoverInterrupted(options.epoch)
    active = true
    notify()
    return {
      satoriId: bot.satoriId,
      connectorId: bot.id,
      isOnline,
      dispose
    }
  } catch (error) {
    dispose()
    throw error
  }
}

export const startFeishuConsumer = startOfficialImConsumer
