/**
 * Curated Playwright MCP browser tool catalog, argument validation, output redaction and cleanup helpers.
 */
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { McpCallResult } from './mcp-stdio'
import { deniedUrl, uploadNames } from './policy'
import { ComputerUseRefusal, UNTRUSTED, type Image } from './runtime'
import catalog from './playwright-tools.json'

export interface BrowserToolParameters extends Record<string, unknown> {
  properties?: Record<string, unknown>
  required?: string[]
}

export interface BrowserToolSpec {
  name: string
  description: string
  parameters: BrowserToolParameters
  readOnly: boolean
}

interface RawCatalogTool {
  name: string
  description: string
  inputSchema: BrowserToolParameters
  readOnly?: boolean
}

const STRIPPED = new Set(['filename'])
const READS = new Set(
  'browser_snapshot browser_find browser_take_screenshot browser_console_messages browser_wait_for browser_navigate_back browser_close'.split(
    ' '
  )
)

export const BROWSER_TOOLS: readonly BrowserToolSpec[] = (catalog.tools as RawCatalogTool[]).map((tool) => {
  const schema = structuredClone(tool.inputSchema)
  for (const key of STRIPPED) {
    if (schema.properties) {
      delete schema.properties[key]
    }
  }
  if (Array.isArray(schema.required)) {
    schema.required = schema.required.filter((key) => !STRIPPED.has(key))
  }
  const note =
    tool.name === 'browser_take_screenshot'
      ? ' 仅支持图片的模型可用；操作网页请用 browser_snapshot 返回的 ref。'
      : tool.name === 'browser_file_upload'
        ? ' 每次上传前都会请用户确认；只能上传当前项目目录内的文件。'
        : ''
  return {
    name: tool.name,
    description: tool.description + note,
    parameters: schema,
    readOnly: READS.has(tool.name) || !!tool.readOnly
  }
})

/** The site a grant covers: the host without a leading `www.`. */
export function siteOf(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined
    }
    return parsed.hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return undefined
  }
}

/** Remove links to the server's local output files and mark page content as untrusted data. */
export function shapeBrowserText(text: string): string {
  const shaped = text
    .replace(/^- \[Snapshot\]\([^)]*\)\s*$/gm, '- 页面结构已变化；需要时调用 browser_snapshot 获取最新结构')
    .replace(/^- \[Screenshot of [^\]]*\]\([^)]*\)\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return /### (Page|Snapshot|Result)|\[ref=/.test(shaped) ? `${UNTRUSTED}\n${shaped}` : shaped
}

export function pageUrlOf(text: string): string | undefined {
  return text.match(/Page URL:\s*(\S+)/)?.[1]
}

/** The current tab's URL from a `browser_tabs` list result: `- 0: (current) [Title](url)`. */
export function currentTabUrl(text: string): string | undefined {
  return text.match(/^- \d+: \(current\) \[.*\]\((\S+)\)\s*$/m)?.[1]
}

/**
 * Hide what tabs on ungranted sites show: the title and everything in the URL past the origin. The
 * origin stays so the agent can name the site when it asks for access.
 */
export function redactTabTitles(text: string, granted: (site: string) => boolean): string {
  return text.replace(
    /^(- \d+: (?:\(current\) )?)\[.*\]\((\S+)\)\s*$/gm,
    (line, head: string, url: string) => {
      const site = siteOf(url)
      return site && !granted(site) ? `${head}[（未获准的网站）](${new URL(url).origin}/…)` : line
    }
  )
}

/**
 * Tools that never move the page. Every other tool whose result lacks a page URL (typing, key presses,
 * dialogs, tab switches) may have navigated, so the page becomes unknown until it is probed.
 */
export function keepsPage(name: string, args: Record<string, unknown>): boolean {
  return (
    ['browser_find', 'browser_console_messages', 'browser_take_screenshot', 'browser_snapshot'].includes(
      name
    ) ||
    (name === 'browser_tabs' && args.action === 'list')
  )
}

/** Temporary browser output is disposable; a file still held by an exiting browser is left for the sweep. */
export function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  } catch {
    // Swept on a later start once no process holds it.
  }
}

/** Remove output folders of host processes that have exited. */
export function sweepOutput(parent: string, alive: (pid: number) => boolean): void {
  let entries: string[]
  try {
    entries = readdirSync(parent)
  } catch {
    return
  }
  for (const entry of entries) {
    if (/^\d+$/.test(entry) && !alive(Number(entry))) {
      removeQuietly(join(parent, entry))
    }
  }
}

/** Policy checks that depend only on the arguments. */
export function checkBrowserArgs(name: string, args: Record<string, unknown>): void {
  for (const key of STRIPPED) {
    if (args[key] !== undefined) {
      throw new ComputerUseRefusal(`不支持参数 ${key}`)
    }
  }
  if (name === 'browser_navigate') {
    const reason = deniedUrl(String(args.url ?? ''))
    if (reason) {
      throw new ComputerUseRefusal(`不能打开该网址：${reason}。`)
    }
  }
  if (name === 'browser_tabs' && args.action === 'new' && typeof args.url === 'string' && args.url) {
    const reason = deniedUrl(args.url)
    if (reason) {
      throw new ComputerUseRefusal(`不能打开该网址：${reason}。`)
    }
  }
}

/** The site an action or navigation will touch, for per-site grants in login-carrying modes. */
export function targetSite(
  name: string,
  args: Record<string, unknown>,
  current: string | undefined
): string | undefined {
  if (name === 'browser_navigate') {
    return siteOf(String(args.url ?? ''))
  }
  if (name === 'browser_tabs') {
    return args.action === 'new' && typeof args.url === 'string' ? siteOf(args.url) : undefined
  }
  return current ? siteOf(current) : undefined
}

export function uploadSummary(args: Record<string, unknown>): string[] {
  return uploadNames(args.paths)
}

export function browserImages(result: McpCallResult): Image[] {
  return (result.content ?? [])
    .filter((c) => c.type === 'image' && typeof c.data === 'string' && c.mimeType)
    .map((c) => ({ data: c.data!, mimeType: c.mimeType! }))
}

export function browserText(result: McpCallResult): string {
  return shapeBrowserText(
    (result.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
  )
}

export function waitForBrowserAvailability<T extends { mode: string; available: boolean }>(
  changes: Set<() => void>,
  readState: () => T,
  signal: AbortSignal,
  timeoutMs: number
): Promise<T> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
    throw Error('浏览器等待时限无效')
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      changes.delete(check)
      signal.removeEventListener('abort', abort)
      if (error) {
        reject(error)
        return
      }
      Promise.resolve().then(readState).then(resolve, reject)
    }
    const abort = () => finish(signal.reason ?? Error('等待已取消'))
    const check = () => {
      try {
        const state = readState()
        if (state.mode === 'off') {
          finish(Error('浏览器能力已关闭'))
        } else if (state.available) {
          finish()
        }
      } catch (err) {
        finish(err)
      }
    }
    const timer = setTimeout(() => finish(), timeoutMs)
    changes.add(check)
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}
