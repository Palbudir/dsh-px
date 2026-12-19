/// <reference path="./modules.d.ts" />
import { installPublicChannelAgent } from './channel-public-agent'
import { registerChannels } from './channels'
import { registerRoleMail } from './role-mail-service'
import { registerVmSpaceChannel } from './vm-space-channel'
import { installPublicQqAgent } from './qq/public-agent'
import { registerQq } from './qq/qq-host'

export const name = 'dsh-px-channels'
export const inject: string[] = []

interface ChannelsHost {
  root?: { emit: (event: string) => void }
  emit?: (event: string) => void
  effect?: (fn: () => (() => void) | void, label?: string) => unknown
  inject: (deps: string[], fn: (host: unknown) => unknown) => Promise<unknown> | unknown
  on: (event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }) => unknown
  provide: (name: string, service: unknown) => unknown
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
    const owner =
      typeof ctx.emit === 'function'
        ? ctx
        : Object.prototype.hasOwnProperty.call(ctx, 'root')
          ? (ctx.root ?? ctx)
          : ctx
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
  registerRoleMail(ctx)
  registerVmSpaceChannel(ctx)
}
