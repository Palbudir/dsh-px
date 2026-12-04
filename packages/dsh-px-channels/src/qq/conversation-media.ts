import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { isAbsolute, basename } from 'node:path'
import { QqError } from './policy'

export interface ImageReference {
  sessionId: string
  chatId: string
  url?: string
  file?: string
  until: number
}

export interface OneBotSendResult {
  message_id?: unknown
}

export interface GroupMemberRow {
  user_id?: unknown
  nickname?: unknown
  card?: unknown
  role?: unknown
}

export function boundedInt(value: unknown, fallback: number, max: number, min = 1): number {
  if (value === undefined) {
    return fallback
  }
  if (!Number.isSafeInteger(value)) {
    throw new QqError('QQ 查询参数超出范围')
  }
  const n = value as number
  if (n < min || n > max) {
    throw new QqError('QQ 查询参数超出范围')
  }
  return n
}

export function clipText(value: unknown, max = 300): string {
  return String(value ?? '').slice(0, max)
}

export function imageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return
  }
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) {
      return
    }
    if (
      url.hostname !== 'multimedia.nt.qq.com.cn' &&
      url.hostname !== 'qpic.cn' &&
      !url.hostname.endsWith('.qpic.cn')
    ) {
      return
    }
    return url.href
  } catch {
    return
  }
}

export async function verifiedQqImage(
  call: (action: string, params: unknown, signal: AbortSignal) => Promise<unknown>,
  ref: ImageReference,
  signal: AbortSignal
): Promise<{ data: string; mimeType: string }> {
  if (!ref.file) {
    throw new QqError('图片缺少原生媒体编号，请重新发送图片', 409)
  }
  const cached = (await call('get_image', { file: ref.file }, signal)) as { file?: unknown } | null
  signal.throwIfAborted()
  if (
    typeof cached?.file !== 'string' ||
    !isAbsolute(cached.file) ||
    basename(cached.file).toLowerCase() !== ref.file.toLowerCase()
  ) {
    throw new QqError('QQ 图片缓存身份不匹配，未读取', 409)
  }
  const handle = await open(cached.file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size <= 0 || stat.size > 8 * 1024 * 1024) {
      throw new QqError('QQ 图片缓存为空或超过八 MiB', 413)
    }
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) {
        throw new QqError('QQ 图片读取期间发生变化，请重试', 409)
      }
      offset += bytesRead
    }
    if (createHash('md5').update(bytes).digest('hex') !== ref.file.slice(0, 32).toLowerCase()) {
      throw new QqError('QQ 图片内容与原消息摘要不符，未读取或发送', 409)
    }
    const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const mimeType = bytes.subarray(0, 8).equals(pngHeader)
      ? 'image/png'
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        ? 'image/jpeg'
        : /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString())
          ? 'image/gif'
          : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
            ? 'image/webp'
            : undefined
    if (!mimeType) {
      throw new QqError('QQ 媒体不是支持的图片格式', 415)
    }
    signal.throwIfAborted()
    return { data: bytes.toString('base64'), mimeType }
  } finally {
    await handle.close()
  }
}
