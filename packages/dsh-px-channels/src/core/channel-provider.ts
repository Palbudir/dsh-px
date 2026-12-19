export type ChannelProvider = 'feishu' | 'qq-official'

export const OFFICIAL_IM_PROVIDERS: readonly ChannelProvider[] = ['feishu', 'qq-official']

export function isOfficialImProvider(value: unknown): value is ChannelProvider {
  return value === 'feishu' || value === 'qq-official'
}

export function connectorPlatformToProvider(platform: string): ChannelProvider | undefined {
  if (platform === 'lark' || platform === 'feishu') {
    return 'feishu'
  }
  if (platform === 'qq') {
    return 'qq-official'
  }
  return undefined
}

export function providerToConnectorPlatform(provider: ChannelProvider): 'lark' | 'qq' {
  return provider === 'qq-official' ? 'qq' : 'lark'
}

export function providerDisplayName(provider: string): string {
  return provider === 'qq-official' ? '官方 QQ 机器人' : '飞书'
}
