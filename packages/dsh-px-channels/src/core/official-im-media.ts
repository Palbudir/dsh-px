import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import type { Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImMessageKey } from '@deepseek-ai/dsh-im'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { ChannelError } from '../channel-settings'
import type { OfficialImService } from './official-im'

export const MAX_OUTBOUND_MEDIA_BYTES = 20 * 1024 * 1024
const MAX_MEDIA_WALK_NODES = 200
const MAX_MEDIA_LABELS = 12

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

const FILE_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.html': 'text/html',
  '.svg': 'image/svg+xml'
}

interface ElementLike {
  type?: unknown
  attrs?: Record<string, unknown>
  children?: unknown
}

function readAttrName(attrs?: Record<string, unknown>): string {
  if (!attrs) {
    return ''
  }
  const raw = attrs.name ?? attrs.title ?? attrs.file ?? attrs.alt
  return typeof raw === 'string' ? raw.trim().slice(0, 120) : ''
}

export function extractOfficialImMediaSummary(content: unknown): {
  mediaCount: number
  labels: string[]
} {
  const labels: string[] = []
  let mediaCount = 0
  let visited = 0
  const walk = (node: unknown): void => {
    if (!node || visited >= MAX_MEDIA_WALK_NODES) {
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item)
      }
      return
    }
    if (typeof node !== 'object') {
      return
    }
    visited++
    const el = node as ElementLike
    const tag = typeof el.type === 'string' ? el.type.toLowerCase() : ''
    if (tag === 'img' || tag === 'image') {
      mediaCount++
      if (labels.length < MAX_MEDIA_LABELS) {
        const name = readAttrName(el.attrs)
        labels.push(name ? `[图片: ${name}]` : '[图片]')
      }
    } else if (tag === 'file') {
      mediaCount++
      if (labels.length < MAX_MEDIA_LABELS) {
        const name = readAttrName(el.attrs)
        labels.push(name ? `[文件: ${name}]` : '[文件]')
      }
    } else if (tag === 'audio') {
      mediaCount++
      if (labels.length < MAX_MEDIA_LABELS) {
        const name = readAttrName(el.attrs)
        labels.push(name ? `[语音: ${name}]` : '[语音]')
      }
    } else if (tag === 'video') {
      mediaCount++
      if (labels.length < MAX_MEDIA_LABELS) {
        const name = readAttrName(el.attrs)
        labels.push(name ? `[视频: ${name}]` : '[视频]')
      }
    }
    if (Array.isArray(el.children)) {
      walk(el.children)
    }
  }
  walk(content)
  return { mediaCount, labels }
}

export async function resolveOfficialImFormattedBlocks(
  im: OfficialImService | undefined,
  reply: Record<string, string>,
  fallbackText: string,
  signal: AbortSignal
): Promise<UserMessage['content']> {
  const base: UserMessage['content'] = [{ type: 'text', text: fallbackText }]
  if (!im?.history || typeof im.format !== 'function') {
    return base
  }
  const messageKey = reply.messageKey
  const chatKey = reply.chatKey
  if (!messageKey || !chatKey) {
    return base
  }
  const stored = im.history.get(messageKey as ImMessageKey)
  if (!stored || stored.chat.key !== chatKey) {
    return base
  }
  try {
    const formatted = await im.format([stored], { media: true, signal })
    if (!Array.isArray(formatted)) {
      return base
    }
    const skippedNotes: string[] = []
    for (const block of formatted) {
      if (block && block.type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
        for (const line of (block as { text: string }).text.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (/^[^\r\n]+: skipped \([^\r\n]+\)$/.test(trimmed)) {
            skippedNotes.push(trimmed)
          }
        }
      }
    }
    const textBlock: UserMessage['content'][number] =
      skippedNotes.length > 0
        ? { type: 'text', text: `${fallbackText}\n${skippedNotes.join('\n')}` }
        : base[0]
    const mediaBlocks = formatted.filter((block) => block && block.type !== 'text')
    return mediaBlocks.length > 0 || skippedNotes.length > 0 ? [textBlock, ...mediaBlocks] : base
  } catch {
    return base
  }
}

export interface WorkspaceMediaPayload {
  kind: 'image' | 'file'
  fileName: string
  mimeType: string
  bytes: number
  fragment: Fragment
  summaryText: string
}

export function buildWorkspaceMediaFragment(
  workspaceDir: string,
  requestedPath: string,
  caption?: string
): WorkspaceMediaPayload {
  if (!workspaceDir || typeof workspaceDir !== 'string') {
    throw new ChannelError('当前渠道任务缺少工作区路径，无法发送文件', 403)
  }
  if (typeof requestedPath !== 'string' || !requestedPath.trim() || /[\0\r\n]/.test(requestedPath)) {
    throw new ChannelError('文件路径无效', 400)
  }
  const trimmed = requestedPath.trim()
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspaceDir, trimmed)
  let wsReal: string
  try {
    wsReal = realpathSync(workspaceDir)
  } catch {
    throw new ChannelError('任务工作区不可访问', 403)
  }
  let lstat: ReturnType<typeof lstatSync>
  try {
    lstat = lstatSync(candidate)
  } catch {
    throw new ChannelError('目标文件不存在', 404)
  }
  if (lstat.isSymbolicLink()) {
    throw new ChannelError('禁止通过渠道发送符号链接文件', 403)
  }
  if (!lstat.isFile()) {
    throw new ChannelError('只能发送常规文件', 400)
  }
  const fileReal = realpathSync(candidate)
  const rel = relative(wsReal, fileReal)
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
    throw new ChannelError('禁止发送任务工作区之外的文件', 403)
  }
  if (lstat.size <= 0) {
    throw new ChannelError('不能发送空文件', 400)
  }
  if (lstat.size > MAX_OUTBOUND_MEDIA_BYTES) {
    throw new ChannelError('文件大小超过 20 MB 限制，无法通过渠道发送', 413)
  }
  const fileName = basename(fileReal)
  const ext = extname(fileName).toLowerCase()
  const imageMime = IMAGE_MIME_BY_EXT[ext]
  const mimeType = imageMime ?? FILE_MIME_BY_EXT[ext] ?? 'application/octet-stream'
  const bytes = readFileSync(fileReal)
  const src = `data:${mimeType};base64,${bytes.toString('base64')}`
  const mediaEl = imageMime
    ? { type: 'img', attrs: { src, alt: fileName }, children: [] }
    : { type: 'file', attrs: { src, name: fileName, size: lstat.size }, children: [] }
  const cleanCaption = typeof caption === 'string' ? caption.trim().slice(0, 1000) : ''
  const elements = cleanCaption
    ? [{ type: 'text', attrs: { content: cleanCaption }, children: [] }, mediaEl]
    : [mediaEl]
  const label = imageMime ? `[图片: ${fileName}]` : `[文件: ${fileName}]`
  return {
    kind: imageMime ? 'image' : 'file',
    fileName,
    mimeType,
    bytes: lstat.size,
    fragment: elements as unknown as Fragment,
    summaryText: cleanCaption ? `${cleanCaption}\n${label}` : label
  }
}
