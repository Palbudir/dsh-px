import type { ClientContext } from '@deepseek-ai/cordis'
import { installUiStyles } from '../../shared/ui'
import { createCapabilities } from '../../shared/client-capabilities'
import { ChannelsPanel, type ChannelNavigation } from './channels-panel'

export const inject = ['slots']

interface SessionNavHost {
  sessions: { refresh: () => Promise<void> }
  uiWorkspace: { openSession: (id: string) => void }
  effect: (fn: () => () => void, label: string) => void
}

interface PluginNavHost {
  pluginNavigation: { openBundle: (name: string) => void }
  effect: (fn: () => () => void, label: string) => void
}

interface ChannelsClientContext extends ClientContext {
  inject: (services: string[], callback: (host: never) => void) => unknown
}

export function apply(ctx: ChannelsClientContext): void {
  installUiStyles(ctx)
  const channelNavigation = createCapabilities<ChannelNavigation>({})
  ctx.inject(['uiWorkspace', 'sessions'], (host: SessionNavHost) => {
    const openSession = async (id: string) => {
      await host.sessions.refresh()
      host.uiWorkspace.openSession(id)
    }
    channelNavigation.set({ openSession })
    host.effect(
      () => () => {
        if (channelNavigation.getSnapshot().openSession === openSession) {
          channelNavigation.set({ openSession: undefined })
        }
      },
      'channels: native session navigation'
    )
  })
  ctx.inject(['pluginNavigation'], (host: PluginNavHost) => {
    const openPlugin = (bundleName: string) => host.pluginNavigation.openBundle(bundleName)
    channelNavigation.set({ openPlugin })
    host.effect(
      () => () => {
        if (channelNavigation.getSnapshot().openPlugin === openPlugin) {
          channelNavigation.set({ openPlugin: undefined })
        }
      },
      'channels: native plugin settings'
    )
  })
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      { name: 'settings.section', id: 'dsh-px-channels', order: 24, label: '渠道与协作' },
      () => <ChannelsPanel navigation={channelNavigation} />
    )
  )
}
