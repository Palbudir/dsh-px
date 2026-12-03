/**
 * Serialized Windows desktop driver facade, session-scoped callers, and window lookup helpers.
 */
import { createHash } from 'node:crypto'
import type { WindowIdentity } from './policy'
import { ComputerUseRefusal, type Image } from './runtime'
import { ForegroundResource } from './foreground-resource'

/** The subset of `@trycua/cua-driver` this module uses. */
export interface DriverLike {
  callTool(
    name: string,
    argumentsJson: string,
    options?: { signal?: AbortSignal; scope?: string }
  ): Promise<{ rawJson: string }>
  shutdown(): Promise<void>
}
export type LoadDriver = () => Promise<DriverLike>

export interface DriverWindowRow {
  pid?: number
  window_id?: number
  app_name?: string
  title?: string
  minimized?: boolean
  is_on_screen?: boolean
}

export interface DriverStructuredContent {
  [key: string]: unknown
  windows?: DriverWindowRow[]
  apps?: Array<{ name?: string; bundle_id?: string; running?: boolean; pid?: number; launch_path?: string }>
  pid?: number
  snapshot_id?: string
  returned_element_count?: number
  total_element_count?: number
  element_count?: number
  screenshot_frame_valid?: boolean
  screenshot_width?: number
  screenshot_height?: number
  tree_markdown?: string
  degraded?: boolean
  degraded_reason?: string
  code?: string
  delivery?: { mode?: string }
  px_window?: {
    current_desktop?: boolean | null
    foreground?: boolean
    cloaked?: number | boolean
    input_state?: { source?: string; ime_open_reported?: unknown; ime_native_reported?: unknown }
    pointer_state?: {
      source?: string
      visible?: unknown
      hit_target?: unknown
      inside_client?: unknown
      near_client_edge?: unknown
      confined_to_client?: unknown
    }
  }
  id?: unknown
  session?: string
  started?: string[]
  args: Record<string, unknown>
}

/** One MCP-shaped driver result. */
export interface DriverResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
  structuredContent: DriverStructuredContent
  isError?: boolean
}

export interface DesktopCaller {
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<DriverResult>
}

/** Serializes every driver call; desktop input from two sessions must not interleave. */
export class DesktopDriver {
  readonly foreground = new ForegroundResource()
  private inputRevision = 0
  private lastInputOwner?: string
  private readonly observations = new Map<string, number>()
  private readonly needsObservation = new Set<string>()
  private driver: Promise<DriverLike> | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private epoch = 0
  private scopeEpochs = new Map<string, number>()
  private readonly queued = new Map<symbol, { scope?: string; name: string; at: number }>()
  private active?: { token: symbol; scope?: string; name: string; at: number }

  constructor(private readonly load: LoadDriver) {}

  call(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    scope?: string
  ): Promise<DriverResult> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? Error('桌面操作已取消'))
    }
    const foreground =
      args.delivery_mode === 'foreground' ||
      ['bring_to_front', 'invoke_menu', 'launch_app', 'bounded_input'].includes(name)
    const reservation = foreground && scope ? this.foreground.reserve(scope) : undefined
    const epoch = this.epoch
    const scopeEpoch = scope ? (this.scopeEpochs.get(scope) ?? 0) : 0
    const token = Symbol('desktop-call')
    this.queued.set(token, { scope, name, at: Date.now() })
    let rejectQueued!: (reason: unknown) => void
    const cancelled = new Promise<never>((_, reject) => {
      rejectQueued = reject
    })
    const abortQueued = () => {
      if (!this.queued.delete(token)) {
        return
      }
      if (reservation) {
        this.foreground.cancelOwner(reservation.sessionId, reservation.generation)
      }
      signal.removeEventListener('abort', abortQueued)
      rejectQueued(signal.reason ?? Error('排队中的桌面操作已取消，未发送'))
    }
    signal.addEventListener('abort', abortQueued, { once: true })
    const run = this.tail.then(async () => {
      this.queued.delete(token)
      signal.removeEventListener('abort', abortQueued)
      signal.throwIfAborted()
      if (epoch !== this.epoch) {
        throw new Error('驱动已关闭，已排队的动作未执行；请重新观察后发起')
      }
      if (scope && name !== '__px_close_scope' && scopeEpoch !== (this.scopeEpochs.get(scope) ?? 0)) {
        throw new Error('本会话的控制已结束或恢复，原排队动作未执行；请重新观察后发起')
      }
      this.active = { token, scope, name, at: Date.now() }
      let entered = false
      try {
        if (reservation) {
          this.foreground.enter(reservation.sessionId, reservation.generation)
          entered = true
          if (
            this.lastInputOwner &&
            this.lastInputOwner !== scope &&
            this.observations.get(scope!) !== this.inputRevision
          ) {
            this.needsObservation.add(scope!)
          }
          if (!['bring_to_front', 'launch_app'].includes(name) && this.needsObservation.has(scope!)) {
            throw new ComputerUseRefusal('其他活动已使用前台；请重新观察窗口，不复用旧截图或元素编号')
          }
        }
        this.driver ??= this.load().catch((error) => {
          this.driver = undefined
          throw new Error(`无法加载 Cua Driver：${error instanceof Error ? error.message : String(error)}`)
        })
        const driver = await this.driver
        signal.throwIfAborted()
        if (reservation) {
          this.foreground.assertCurrent(reservation.sessionId, reservation.generation)
          for (const observer of this.observations.keys()) {
            if (observer !== scope) {
              this.needsObservation.add(observer)
            }
          }
          this.inputRevision++
          this.lastInputOwner = scope
        }
        // Cua keeps explicit input-session tombstones across SDK connections.
        const currentArgs =
          scopeEpoch > 0 && typeof args.session === 'string'
            ? { ...args, session: `${args.session}-r${scopeEpoch}` }
            : args
        const raw = await driver.callTool(name, JSON.stringify(currentArgs), { signal, scope })
        const result = JSON.parse(raw.rawJson) as DriverResult
        if (scope && name === 'get_window_state' && !result.isError) {
          this.observations.set(scope, this.inputRevision)
          this.needsObservation.delete(scope)
        }
        return result
      } finally {
        if (entered && reservation) {
          this.foreground.leave(reservation.sessionId, reservation.generation)
        }
        if (signal.aborted && reservation) {
          this.foreground.cancelOwner(reservation.sessionId, reservation.generation)
        }
        if (this.active?.token === token) {
          this.active = undefined
        }
      }
    })
    this.tail = run.catch(() => undefined)
    return Promise.race([run, cancelled])
  }

  occupancy() {
    return {
      foreground: this.foreground.snapshot(),
      active: this.active
        ? { sessionId: this.active.scope, operation: this.active.name, since: this.active.at }
        : null,
      queued: [...this.queued.values()].map((row) => ({
        sessionId: row.scope,
        operation: row.name,
        since: row.at
      }))
    }
  }

  get loaded(): boolean {
    return this.driver !== undefined
  }

  forSession(scope: string): DesktopCaller {
    return { call: (name, args, signal) => this.call(name, args, signal, scope) }
  }

  async releaseSession(scope: string): Promise<void> {
    this.foreground.cancelOwner(scope)
    this.observations.delete(scope)
    this.needsObservation.delete(scope)
    this.scopeEpochs.set(scope, (this.scopeEpochs.get(scope) ?? 0) + 1)
    if (this.driver) {
      await this.call('__px_close_scope', {}, AbortSignal.timeout(3000), scope)
    }
  }

  async close(): Promise<void> {
    this.foreground.reset()
    this.observations.clear()
    this.needsObservation.clear()
    const pending = this.driver
    const calls = this.tail
    this.epoch++
    this.scopeEpochs.clear()
    this.driver = undefined
    if (pending) {
      await (await pending.catch(() => undefined))?.shutdown().catch(() => undefined)
    }
    await calls.catch(() => undefined)
  }
}

export function textOf(result: DriverResult): string {
  return (result.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

export function imagesOf(result: DriverResult): Image[] {
  return (result.content ?? [])
    .filter((block) => block.type === 'image' && typeof block.data === 'string' && block.mimeType)
    .map((block) => ({ data: block.data!, mimeType: block.mimeType! }))
}

/** Driver session label derived from the DSH session id. */
export function driverSession(sessionId: string): string {
  return 'px-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
}

/** Look up one exact window of a process. */
export async function identify(
  driver: DesktopCaller,
  pid: number,
  windowId: number,
  signal: AbortSignal
): Promise<WindowIdentity & { minimized?: boolean }> {
  const listed = await driver.call('list_windows', { pid }, signal)
  const found = (listed.structuredContent?.windows ?? []).find((w) => w.window_id === windowId)
  if (!found) {
    throw new ComputerUseRefusal(
      `找不到 pid=${pid} 的窗口 window_id=${windowId}；窗口可能已关闭，请先调用 computer_list_windows。`
    )
  }
  return { appName: String(found.app_name ?? ''), title: found.title, minimized: found.minimized }
}

export function windowsLine(w: DriverWindowRow): string {
  const state = w.minimized
    ? '最小化'
    : w.is_on_screen === false
      ? '不在可见区域'
      : '已打开（前台与桌面状态需观察）'
  return `- pid=${w.pid} window_id=${w.window_id} | ${w.app_name} | ${JSON.stringify(w.title ?? '')} | ${state}`
}
