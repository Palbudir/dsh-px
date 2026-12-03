/**
 * Windows desktop tools backed by an isolated Cua Driver. Every call names an exact pid + window,
 * resolves its owner, applies the hard deny list and per-session grants, then reaches the serial driver.
 */
import {
  appLabel,
  appKey,
  deniedWindow,
  launchFolders,
  FRAME_HOST,
  launchDecision,
  type LaunchRequest,
  type WindowIdentity
} from './policy'
import { ComputerUseRefusal, type Image } from './runtime'
import { boundedInputPlan } from './bounded-input'
import {
  driverSession,
  identify,
  imagesOf,
  textOf,
  windowsLine,
  type DesktopCaller,
  type DriverResult
} from './desktop-driver'
import type { DesktopTool } from './desktop-tools-catalog'
import {
  formatAppList,
  formatWindowList,
  formatWindowStateReport,
  validateDesktopKeyArgs
} from './desktop-window-report'

export * from './desktop-driver'
export * from './desktop-tools-catalog'

const ELEMENT_ADDRESSED = new Set(['click', 'type_text', 'press_key', 'set_value'])
const UIA_TIMEOUT_RE =
  /^(?:\[1\] )?(?:Error: )?get_window_state timed out after 4s \(UIA provider unresponsive on hwnd /

export interface DesktopContext {
  driver: DesktopCaller
  sessionId: string
  signal: AbortSignal
  seesImages: boolean
  foregroundAllowed?: boolean
  authorizeForeground?: (
    label: string,
    target: { pid: number; windowId: number; identity: WindowIdentity }
  ) => Promise<void>
  onUnexpectedForeground?: () => void
  onWindowGone?: (pid: number, windowId: number) => void
  snapshots: Map<string, string>
  authorize: (
    window: WindowIdentity,
    label: string,
    target?: { pid: number; windowId: number }
  ) => Promise<void>
  authorizeLaunch: (label: string, confirm?: string) => Promise<void>
  grantLaunched: (
    windows: Array<WindowIdentity & { pid: number; windowId: number }>,
    allowForeground: boolean
  ) => void
  beginSession: () => Promise<void>
  env: NodeJS.ProcessEnv
}

export interface DesktopOutcome {
  text: string
  images: Image[]
  target: string
  receipt?: string
}

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined

function argsFor(tool: DesktopTool, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of tool.pass) {
    if (args[key] !== undefined) {
      out[key] = args[key]
    }
  }
  for (const key of Object.keys(args)) {
    const allowed = tool.pass.includes(key) || (tool.name === 'computer_list_apps' && key === 'query')
    if (!allowed) {
      throw new ComputerUseRefusal(`${tool.name} 不接受参数 ${key}`)
    }
  }
  return out
}

function integer(value: unknown, name: string): number {
  const valid = typeof value === 'number' && Number.isInteger(value) && value >= 0
  if (!valid) {
    throw new ComputerUseRefusal(`${name} 必须是非负整数`)
  }
  return value
}

async function runLaunchTool(
  driverArgs: Record<string, unknown>,
  c: DesktopContext
): Promise<DesktopOutcome> {
  const request = driverArgs as LaunchRequest
  if (!request.launch_path && !request.aumid && !request.name && !request.path) {
    throw new ComputerUseRefusal('需要 launch_path、aumid、name 或 path 之一')
  }
  const folders = launchFolders(c.env)
  const decision = launchDecision(request, folders)
  if (decision.kind === 'deny') {
    throw new ComputerUseRefusal(`不能启动该程序：${decision.reason}。`)
  }
  const label = String(request.name ?? request.aumid ?? request.path ?? request.launch_path)
  await c.authorizeLaunch(label, decision.kind === 'confirm' ? decision.reason : undefined)
  const result = await c.driver.call('launch_app', driverArgs, c.signal)
  if (result.isError) {
    throw new Error(textOf(result) || '启动失败')
  }
  const pid = result.structuredContent?.pid
  const launched = result.structuredContent?.windows ?? []
  const identities: Array<WindowIdentity & { pid: number; windowId: number }> = []
  if (typeof pid === 'number' && launched.length > 0) {
    const listed = await c.driver.call('list_windows', { pid }, c.signal)
    const own = new Set(launched.map((w) => w.window_id))
    for (const w of listed.structuredContent?.windows ?? []) {
      const ok =
        own.has(w.window_id) &&
        typeof w.window_id === 'number' &&
        !deniedWindow({ appName: String(w.app_name ?? ''), title: w.title })
      if (ok) {
        identities.push({ appName: String(w.app_name ?? ''), title: w.title, pid, windowId: w.window_id! })
      }
    }
  }
  c.grantLaunched(identities, decision.kind === 'allow')
  const appName = identities[0]?.appName ?? ''
  const lines = launched.map((w) => windowsLine({ ...w, pid, app_name: appName }))
  return {
    text: [
      `已请求启动 ${label}（pid=${pid}）；请观察窗口确认结果。`,
      ...lines,
      lines.length ? '' : '窗口尚未出现，稍后调用 computer_list_windows。'
    ]
      .join('\n')
      .trim(),
    images: [],
    target: label
  }
}

/** Run one desktop tool after policy checks. */
export async function runDesktopTool(
  tool: DesktopTool,
  rawArgs: unknown,
  c: DesktopContext
): Promise<DesktopOutcome> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
  const driverArgs = argsFor(tool, args)
  if (tool.driver === 'bounded_input') {
    try {
      const plan = boundedInputPlan(args)
      for (const key of Object.keys(driverArgs)) {
        delete driverArgs[key]
      }
      Object.assign(driverArgs, plan)
    } catch (error) {
      throw new ComputerUseRefusal(error instanceof Error ? error.message : String(error))
    }
  }
  const badDelivery =
    args.delivery_mode !== undefined && !['background', 'foreground'].includes(String(args.delivery_mode))
  if (badDelivery) {
    throw new ComputerUseRefusal('delivery_mode 必须为 background 或 foreground')
  }
  const needsForeground =
    args.delivery_mode === 'foreground' ||
    ['bring_to_front', 'invoke_menu', 'launch_app'].includes(tool.driver)
  if (needsForeground && (!c.foregroundAllowed || !c.authorizeForeground)) {
    throw new ComputerUseRefusal(
      '当前仅允许后台操作。此操作可能占用前台；请在电脑操作面板启用前台操作，再授权本会话控制指定窗口。不会自动切换。'
    )
  }
  const setsDelivery = tool.pass.includes('delivery_mode') && tool.driver !== 'bounded_input'
  if (setsDelivery) {
    driverArgs.delivery_mode = args.delivery_mode ?? 'background'
  }
  if (tool.vision && !c.seesImages) {
    throw new ComputerUseRefusal(
      '当前模型不支持图片，无法使用这个工具；请改用元素树，或请用户切换到支持图片的模型。'
    )
  }
  if (tool.kind === 'discover') {
    if (tool.driver === 'list_windows') {
      return formatWindowList(await c.driver.call('list_windows', driverArgs, c.signal))
    }
    return formatAppList(await c.driver.call('list_apps', {}, c.signal), args.query)
  }
  if (tool.kind === 'launch') {
    return runLaunchTool(driverArgs, c)
  }

  const pid = integer(args.pid, 'pid')
  const windowId = integer(args.window_id, 'window_id')
  validateDesktopKeyArgs(tool, args, needsForeground)

  let identity: Awaited<ReturnType<typeof identify>>
  try {
    identity = await identify(c.driver, pid, windowId, c.signal)
  } catch (error) {
    c.onWindowGone?.(pid, windowId)
    throw error
  }
  const denied = deniedWindow(identity)
  if (denied) {
    throw new ComputerUseRefusal(`不能读取或操作该窗口：${denied}。`)
  }
  const unnamedHost = identity.appName.toLowerCase() === FRAME_HOST && !identity.title
  if (unnamedHost) {
    throw new ComputerUseRefusal('无法识别这个商店应用窗口，请重新列出窗口后再试。')
  }
  const label = appLabel(identity)
  if (needsForeground) {
    await c.authorizeForeground!(label, { pid, windowId, identity })
  } else {
    await c.authorize(identity, label, { pid, windowId })
  }
  try {
    const current = await identify(c.driver, pid, windowId, c.signal)
    const changed = appKey(current) !== appKey(identity) || Boolean(deniedWindow(current))
    if (changed) {
      throw new ComputerUseRefusal('目标窗口在授权期间已变化，请重新观察并授权。')
    }
  } catch (error) {
    c.onWindowGone?.(pid, windowId)
    throw error
  }

  const key = `${pid}:${windowId}`
  const usesElement = ELEMENT_ADDRESSED.has(tool.driver) && args.element_index !== undefined
  if (usesElement) {
    const snapshot = c.snapshots.get(key)
    if (!snapshot) {
      throw new ComputerUseRefusal('请先调用 computer_get_window_state 观察这个窗口，再使用元素编号。')
    }
    driverArgs.snapshot_id = snapshot
  }
  if (tool.session) {
    driverArgs.session = driverSession(c.sessionId)
  }
  if (tool.kind === 'act' && needsForeground) {
    await c.beginSession()
  }

  if (tool.driver === 'get_window_state') {
    const screenshot = c.seesImages && args.include_screenshot !== false && !identity.minimized
    const treeRequested = args.include_accessibility_tree !== false
    if (!treeRequested && !screenshot) {
      throw new ComputerUseRefusal('跳过 UIA 时需要可用截图；请使用支持图片的模型并确认窗口未最小化。')
    }
    c.snapshots.delete(key)
    Object.assign(driverArgs, {
      include_screenshot: screenshot,
      include_accessibility_tree: treeRequested,
      max_elements: args.max_elements ?? 200
    })
    let result: DriverResult
    let pixelFallback = false
    try {
      result = await c.driver.call('get_window_state', driverArgs, c.signal)
      if (result.isError) {
        throw Error(textOf(result) || '无法读取窗口')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!treeRequested || !screenshot || !UIA_TIMEOUT_RE.test(message)) {
        throw error
      }
      c.signal.throwIfAborted()
      result = await c.driver.call(
        'get_window_state',
        { ...driverArgs, include_accessibility_tree: false },
        c.signal
      )
      pixelFallback = true
    }
    if (result.isError) {
      throw new Error(textOf(result) || '无法读取窗口')
    }
    if (typeof result.structuredContent?.snapshot_id === 'string') {
      c.snapshots.set(key, result.structuredContent.snapshot_id)
    }
    return formatWindowStateReport({
      pid,
      windowId,
      identity,
      label,
      query: args.query,
      seesImages: c.seesImages,
      screenshot,
      treeRequested,
      pixelFallback,
      result
    })
  }

  let result: DriverResult
  try {
    result = await c.driver.call(tool.driver, driverArgs, c.signal)
  } catch (error) {
    const unexpected = errorCode(error) === 'driver_unexpected_foreground'
    if (unexpected) {
      c.onUnexpectedForeground?.()
    }
    throw error
  }
  const text = textOf(result)
  if (result.isError && result.structuredContent?.code === 'background_unavailable') {
    throw new ComputerUseRefusal(
      `此窗口不支持 ${tool.name} 的后台投递。操作已停止，不会自动切到前台。可检查元素支持的语义动作；需要前台时，在面板开启并授权本会话控制指定窗口。`
    )
  }
  if (result.isError) {
    throw new Error(text || `${tool.name} 失败`)
  }
  if (tool.kind === 'act') {
    c.snapshots.delete(key)
  }
  const mode = result.structuredContent?.delivery?.mode
  const actual = mode === 'background' ? '后台' : mode === 'foreground' ? '前台' : '未知'
  const receipt =
    tool.kind === 'act'
      ? `请求：${needsForeground ? '前台（本会话窗口已授权）' : '后台'} · 驱动回报：${actual} · 效果待重新观察`
      : undefined
  if (!needsForeground && mode === 'foreground') {
    c.onUnexpectedForeground?.()
    throw new Error('驱动回报使用了前台，与后台请求不符；请停止操作并检查窗口。动作可能已生效。')
  }
  return {
    text: `${receipt ? receipt + '\n' : ''}${(text.length > 3000 ? text.slice(0, 3000) + '…' : text) || '驱动已返回。'}`,
    images: c.seesImages ? imagesOf(result) : [],
    target: label,
    receipt
  }
}
