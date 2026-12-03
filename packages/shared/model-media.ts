export interface Route {
  provider?: string
  model?: string
}

export interface MediaAgent {
  id?: string
  session: {
    id: string
    header: { id: string; cwd?: string }
    requestHeader?: () => { config?: Route } | undefined
  }
  options?: Route
}

export interface ImageRef {
  attachmentId: string
  mediaType: string
}

export type ContentBlock = { type: 'text'; text: string } | { type: 'image'; attachment: ImageRef }

export interface Image {
  /** Canonical base64 payload. */
  data: string
  mimeType: string
}

const MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

interface MediaContext {
  get?: (name: string) => unknown
}

interface LlmServiceLike {
  resolveModelInfo?: (
    provider: string,
    model: string,
    signal: AbortSignal
  ) => Promise<{ inputModalities?: unknown } | undefined>
}

interface AttachmentsServiceLike {
  saveImages?: (images: Array<{ data: Buffer; mediaType: string }>) => Promise<ImageRef[]>
}

/**
 * Whether the agent's current model accepts image input; mirrors the host MCP bridge so screenshots
 * reach only models that declare the image modality.
 */
export async function modelSeesImages(
  ctx: MediaContext | undefined,
  agent: MediaAgent | undefined,
  signal: AbortSignal
): Promise<boolean> {
  if (!agent) {
    return false
  }
  const route = agent.session.requestHeader?.()?.config
  const provider = route?.provider ?? agent.options?.provider
  const model = route?.model ?? agent.options?.model
  const llm = ctx?.get?.('llm') as LlmServiceLike | undefined
  if (!provider || !model || !llm || typeof llm.resolveModelInfo !== 'function') {
    return false
  }
  try {
    const info = await llm.resolveModelInfo(provider, model, signal)
    return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
  } catch {
    return false
  }
}

/** Save screenshots as durable attachments; any failure degrades to a text note. */
export async function imageContent(
  ctx: MediaContext | undefined,
  images: readonly Image[],
  signal: AbortSignal
): Promise<ContentBlock[]> {
  const attachments = ctx?.get?.('attachments') as AttachmentsServiceLike | undefined
  const usable = images.filter((image) => MEDIA.has(image.mimeType))
  if (!usable.length) {
    return []
  }
  if (!attachments || typeof attachments.saveImages !== 'function') {
    return [{ type: 'text', text: '[截图未附上：宿主没有可用的附件存储]' }]
  }
  try {
    signal.throwIfAborted()
    const refs = await attachments.saveImages(
      usable.map((image) => ({ data: Buffer.from(image.data, 'base64'), mediaType: image.mimeType }))
    )
    return refs.map((attachment: ImageRef) => ({ type: 'image', attachment }))
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    return [{ type: 'text', text: '[截图未附上：附件存储拒绝了图片]' }]
  }
}
