import type { HostPluginContext } from '@deepseek-ai/cordis'
import { installPublicChannelAgent } from './channel-public-agent'
import { registerChannels } from './channels'
import { registerPersonaMail } from './persona-mail-service'
import { installPublicQqAgent } from './qq/public-agent'
import { registerQq } from './qq/qq-host'

export const name = 'dsh-px-channels'
export const inject: string[] = []

interface ChannelsHost extends HostPluginContext {
  root?: { emit: (event: string) => void }
  emit?: (event: string) => void
}

interface ChannelsConfig {
  publicChannel?: boolean
  publicQq?: boolean
  publicAgent?: boolean
  channelSettings?: boolean
  qqHost?: boolean
}

export async function apply(ctx: ChannelsHost, config: ChannelsConfig = {}): Promise<void> {
  if (config.channelSettings === true) {
    const owner = ctx.root ?? ctx
    const notify = () => {
      owner.emit?.('px/channels-settings')
    }
    notify()
    ctx.effect?.(() => notify, 'channels: configuration change signal')
    return
  }
  if (config.publicChannel === true) {
    await ctx.inject(['tools', 'systemPrompt'], (host) => installPublicChannelAgent(host))
    return
  }
  if (config.publicQq === true || config.publicAgent === true) {
    await ctx.inject(['tools', 'systemPrompt'], (host) => installPublicQqAgent(host))
    return
  }
  if (config.qqHost === true) {
    registerQq(ctx)
    return
  }
  registerChannels(ctx)
  registerPersonaMail(ctx)
}
