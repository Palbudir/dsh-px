import { createPublicKey, verify } from 'node:crypto'

export interface ReleaseFile {
  role: 'installer' | 'blockmap' | 'pack'
  name: string
  url: string
  size: number
  sha256: string
  sha512: string
}

export interface ReleaseManifest {
  schemaVersion: 1
  product: 'pack' | 'desktop'
  channel: 'stable' | 'preview'
  platform: 'any' | 'win32-x64'
  version: string
  packVersion: string
  protocolGeneration: number
  upgradeFromGenerations: number[]
  hostVersion: string
  upstreamCommit: string
  sourceCommit: string
  issuedAt: string
  files: ReleaseFile[]
}

export interface SignedRelease {
  keyId: string
  payload: ReleaseManifest
  signature: string
}

export interface ReleaseTarget {
  product: ReleaseManifest['product']
  channel: ReleaseManifest['channel']
  platform: ReleaseManifest['platform']
  protocolGeneration: number
}

/** PX 0.x.y uses x for its bridge generation; patch and prerelease advance independently. */
export function versionGeneration(version: unknown): number {
  if (typeof version !== 'string') {
    throw new Error('Product version must be a string')
  }
  const match =
    /^0\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/.exec(
      version
    )
  if (!match || !Number.isSafeInteger(Number(match[1]))) {
    throw new Error('Product version must use canonical 0.x.y with an optional prerelease')
  }
  return Number(match[1])
}

/** Same representation for signing and verification; unknown fields are rejected by the schema below. */
export function canonicalRelease(value: unknown): string {
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalRelease).join(',') + ']'
  }
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonicalRelease(item))
        .join(',') +
      '}'
    )
  }
  return JSON.stringify(value)
}

function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error('更新清单字段不完整或包含未知字段')
  }
}

function base64(value: unknown, bytes: number): boolean {
  return (
    typeof value === 'string' &&
    Buffer.from(value, 'base64').length === bytes &&
    Buffer.from(value, 'base64').toString('base64') === value
  )
}

export function validateReleaseManifest(value: unknown): asserts value is ReleaseManifest {
  exact(value, [
    'schemaVersion',
    'product',
    'channel',
    'platform',
    'version',
    'packVersion',
    'protocolGeneration',
    'upgradeFromGenerations',
    'hostVersion',
    'upstreamCommit',
    'sourceCommit',
    'issuedAt',
    'files'
  ])
  const product = value.product
  const channel = value.channel
  if (
    value.schemaVersion !== 1 ||
    (product !== 'pack' && product !== 'desktop') ||
    (channel !== 'stable' && channel !== 'preview') ||
    value.platform !== (product === 'pack' ? 'any' : 'win32-x64')
  ) {
    throw new Error('更新产品或平台无效')
  }
  const protocolGeneration = value.protocolGeneration
  const version = value.version
  const packVersion = value.packVersion
  if (
    typeof protocolGeneration !== 'number' ||
    !Number.isSafeInteger(protocolGeneration) ||
    protocolGeneration < 1 ||
    typeof version !== 'string' ||
    typeof packVersion !== 'string' ||
    versionGeneration(version) !== protocolGeneration ||
    versionGeneration(packVersion) !== protocolGeneration
  ) {
    throw new Error('更新版本与协议代际不一致')
  }
  if (product === 'pack' && packVersion !== version) {
    throw new Error('Pack 版本不一致')
  }
  const upgradeFrom = value.upgradeFromGenerations
  if (
    !Array.isArray(upgradeFrom) ||
    upgradeFrom.length > 16 ||
    upgradeFrom.some(
      (generation: unknown) =>
        typeof generation !== 'number' ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        generation > protocolGeneration
    ) ||
    new Set(upgradeFrom).size !== upgradeFrom.length ||
    (product === 'pack' ? upgradeFrom.length !== 0 : !upgradeFrom.includes(protocolGeneration))
  ) {
    throw new Error('更新代际迁移许可无效')
  }
  if (channel === 'stable' && version.includes('-')) {
    throw new Error('稳定通道不能发布预览版本')
  }
  if (
    typeof value.hostVersion !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.hostVersion) ||
    typeof value.sourceCommit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(value.sourceCommit) ||
    typeof value.upstreamCommit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(value.upstreamCommit) ||
    typeof value.issuedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.issuedAt)) ||
    new Date(value.issuedAt).toISOString() !== value.issuedAt
  ) {
    throw new Error('更新来源或时间无效')
  }
  if (!Array.isArray(value.files) || value.files.length < 1 || value.files.length > 2) {
    throw new Error('更新文件清单无效')
  }
  const names = new Set<string>()
  const roles = new Set<string>()
  const validFiles: ReleaseFile[] = []
  for (const file of value.files) {
    exact(file, ['role', 'name', 'url', 'size', 'sha256', 'sha512'])
    const role = file.role
    const name = file.name
    const size = file.size
    if (
      (role !== 'installer' && role !== 'blockmap' && role !== 'pack') ||
      typeof name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,149}$/.test(name) ||
      name.includes('..') ||
      names.has(name) ||
      roles.has(role) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 8 * 1024 ** 3 ||
      typeof file.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !base64(file.sha512, 64)
    ) {
      throw new Error('更新文件身份或摘要无效')
    }
    const expected = `https://github.com/Palbudir/dsh-px/releases/download/${product}-v${version}/${name}`
    if (file.url !== expected) {
      throw new Error('更新文件必须来自该产品的固定发行地址')
    }
    if (
      (role === 'installer' && !name.endsWith('.exe')) ||
      (role === 'pack' && !name.endsWith('.tgz')) ||
      (role === 'blockmap' && !name.endsWith('.exe.blockmap'))
    ) {
      throw new Error('更新文件类型不一致')
    }
    names.add(name)
    roles.add(role)
    validFiles.push(file as unknown as ReleaseFile)
  }
  if (
    product === 'pack' ? roles.size !== 1 || !roles.has('pack') : !roles.has('installer') || roles.has('pack')
  ) {
    throw new Error('更新文件与产品不匹配')
  }
  const blockmap = validFiles.find((file) => file.role === 'blockmap')
  const installer = validFiles.find((file) => file.role === 'installer')
  if (blockmap && installer && blockmap.name !== installer.name + '.blockmap') {
    throw new Error('差分文件与安装器不匹配')
  }
}

export function verifySignedRelease(
  source: string,
  keys: Readonly<Record<string, string>>,
  target: ReleaseTarget
): ReleaseManifest {
  if (Buffer.byteLength(source) > 64 * 1024) {
    throw new Error('更新清单过大')
  }
  const envelope: unknown = JSON.parse(source)
  exact(envelope, ['keyId', 'payload', 'signature'])
  if (
    typeof envelope.keyId !== 'string' ||
    !Object.hasOwn(keys, envelope.keyId) ||
    typeof envelope.signature !== 'string' ||
    !base64(envelope.signature, 64)
  ) {
    throw new Error('更新签名或密钥不受信任')
  }
  const key = createPublicKey(keys[envelope.keyId])
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(
      null,
      Buffer.from(canonicalRelease(envelope.payload)),
      key,
      Buffer.from(envelope.signature, 'base64')
    )
  ) {
    throw new Error('更新签名校验失败')
  }
  validateReleaseManifest(envelope.payload)
  const payload = envelope.payload
  for (const field of ['product', 'channel', 'platform'] as const) {
    if (payload[field] !== target[field]) {
      throw new Error('更新清单不属于当前产品、通道或协议代际')
    }
  }
  if (payload.product === 'desktop' && !payload.upgradeFromGenerations.includes(target.protocolGeneration)) {
    throw new Error(`客户端 ${payload.version} 不支持从当前版本直接升级，请从发布页下载安装程序。`)
  }
  if (payload.product === 'pack' && payload.protocolGeneration > target.protocolGeneration) {
    throw new Error(`新版插件包 ${payload.version} 需要先更新桌面客户端；客户端更新后会包含匹配的插件包。`)
  }
  if (payload.product === 'pack' && payload.protocolGeneration < target.protocolGeneration) {
    throw new Error('更新服务暂时只提供较旧的插件包，当前已是可用的最新版本；请稍后再检查。')
  }
  for (const file of payload.files) {
    Object.freeze(file)
  }
  Object.freeze(payload.files)
  Object.freeze(payload.upgradeFromGenerations)
  return Object.freeze(payload)
}
