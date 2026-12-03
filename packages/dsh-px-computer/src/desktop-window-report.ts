/**
 * Formatting helpers for desktop discovery (windows/apps) and window-state observations.
 */
import { deniedKeys, deniedWindow, launchDecision, type WindowIdentity } from './policy'
import { ComputerUseRefusal, UNTRUSTED, type Image } from './runtime'
import { imagesOf, windowsLine, type DriverResult, type DriverStructuredContent } from './desktop-driver'
import type { DesktopTool } from './desktop-tools-catalog'

const MODIFIER_KEY_RE = /^(ctrl|control|shift|alt|menu)([_ -]?(left|right|l|r))?$/i

export function validateDesktopKeyArgs(
  tool: DesktopTool,
  args: Record<string, unknown>,
  needsForeground: boolean
): void {
  if (tool.driver === 'press_key') {
    const mods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
    const reason = deniedKeys([String(args.key ?? ''), ...mods])
    if (reason) {
      throw new ComputerUseRefusal(reason)
    }
  }
  if (tool.driver === 'hotkey') {
    const reason = deniedKeys(Array.isArray(args.keys) ? args.keys.map(String) : [])
    if (reason) {
      throw new ComputerUseRefusal(reason)
    }
  }
  const keyText = String(args.key ?? '')
  const modifiedKey =
    tool.driver === 'press_key' &&
    ((Array.isArray(args.modifiers) && args.modifiers.length > 0) ||
      keyText.includes('+') ||
      MODIFIER_KEY_RE.test(keyText.trim()))
  if (!needsForeground && (tool.driver === 'hotkey' || modifiedKey)) {
    throw new ComputerUseRefusal(
      '后台组合键和修饰键无法可靠投递，操作未发送。可用 computer_set_value 替换支持的文本控件；需要快捷键时，明确使用 foreground 并取得本会话窗口授权。'
    )
  }
}

export interface WindowStateReportInput {
  pid: number
  windowId: number
  identity: WindowIdentity & { minimized?: boolean }
  label: string
  query: unknown
  seesImages: boolean
  screenshot: boolean
  treeRequested: boolean
  pixelFallback: boolean
  result: DriverResult
}

export function formatWindowList(result: DriverResult): {
  text: string
  images: Image[]
  target: string
} {
  const windows = result.structuredContent?.windows ?? []
  const visible = windows.filter((w) => !deniedWindow({ appName: String(w.app_name ?? ''), title: w.title }))
  const hidden = windows.length - visible.length
  const lines = visible.slice(0, 80).map(windowsLine)
  if (visible.length > 80) {
    lines.push(`…另有 ${visible.length - 80} 个窗口，用 pid 过滤`)
  }
  if (hidden > 0) {
    lines.push(`另有 ${hidden} 个受保护的窗口未列出（终端、安全软件、密码管理器等不能操作）。`)
  }
  return { text: lines.join('\n') || '没有可操作的窗口。', images: [], target: '窗口列表' }
}

export function formatAppList(
  result: DriverResult,
  rawQuery: unknown
): { text: string; images: Image[]; target: string } {
  const apps = result.structuredContent?.apps ?? []
  const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : ''
  const allowed = apps.filter((app) => {
    const exe = app.bundle_id && /\.exe$/i.test(app.bundle_id) ? app.bundle_id : app.name
    return (
      !deniedWindow({ appName: String(exe ?? '') }) &&
      launchDecision({ name: app.name }, { downloads: [], trusted: [] }).kind !== 'deny'
    )
  })
  const picked = query
    ? allowed
        .filter((app) =>
          String(app.name ?? '')
            .toLowerCase()
            .includes(query)
        )
        .slice(0, 40)
    : allowed.filter((app) => app.running).slice(0, 60)
  const lines = picked.map((app) => {
    const state = app.running ? `运行中 pid=${app.pid}` : '未运行'
    return `- ${app.name} | ${state} | launch_path=${JSON.stringify(app.launch_path ?? app.bundle_id ?? '')}`
  })
  return {
    text: lines.join('\n') || (query ? `没有找到名称包含「${rawQuery}」的应用。` : '没有正在运行的应用。'),
    images: [],
    target: '应用列表'
  }
}

export function formatWindowStateReport(p: WindowStateReportInput): {
  text: string
  images: Image[]
  target: string
} {
  const s: Partial<DriverStructuredContent> = p.result.structuredContent ?? {}
  const head = [
    UNTRUSTED,
    `pid=${p.pid} window_id=${p.windowId} snapshot=${s.snapshot_id ?? '-'} 应用=${p.identity.appName} 标题=${JSON.stringify(p.identity.title ?? '')}`,
    `元素 ${s.returned_element_count ?? s.element_count ?? 0}/${s.total_element_count ?? s.element_count ?? 0}${p.query ? `（query=${JSON.stringify(p.query)}）` : ''}`
  ]
  const validFrame = s.screenshot_frame_valid !== false
  if (
    p.screenshot &&
    validFrame &&
    imagesOf(p.result).length > 0 &&
    Number.isInteger(s.screenshot_width) &&
    Number.isInteger(s.screenshot_height) &&
    (s.screenshot_width ?? 0) > 0 &&
    (s.screenshot_height ?? 0) > 0
  ) {
    head.push(
      `截图 ${s.screenshot_width}×${s.screenshot_height}；点击和放大使用这张图的像素坐标（x: 0～${s.screenshot_width! - 1}，y: 0～${s.screenshot_height! - 1}），不是屏幕绝对坐标。`
    )
  }
  const notes: string[] = []
  if (p.pixelFallback) {
    notes.push(
      'UIA 元素树未响应，已通过独立截图路径重新观察。没有新的元素编号时，请按当前截图操作，不复用旧编号。'
    )
  } else if (!p.treeRequested) {
    notes.push('本次已跳过 UIA 元素树，使用当前截图观察。')
  }
  if (s.px_window) {
    const placement =
      s.px_window.current_desktop === false
        ? '另一个虚拟桌面'
        : s.px_window.current_desktop === true
          ? '当前虚拟桌面'
          : '桌面归属未知'
    notes.push(
      `窗口状态：${placement}；${s.px_window.foreground ? '前台' : '后台'}${s.px_window.cloaked ? '；系统暂时隐藏窗口' : ''}。截图可用不代表后台键鼠投递可用。`
    )
    const pointer = s.px_window.pointer_state
    if (pointer?.source === 'win32_cursor_observation') {
      const reported = (value: unknown) => (value === true ? '是' : value === false ? '否' : '未知')
      notes.push(
        `系统指针：可见=${reported(pointer.visible)}；命中目标=${reported(pointer.hit_target)}；位于客户区=${reported(pointer.inside_client)}；接近边缘=${reported(pointer.near_client_edge)}；限制在客户区=${reported(pointer.confined_to_client)}。这是系统光标状态，不能证明游戏已捕获相对鼠标，也不能证明转向成功。`
      )
      if (pointer.near_client_edge === true || pointer.inside_client === false) {
        notes.push(
          '相对转向停滞时先检查游戏是否处于菜单、失去鼠标捕获或有覆盖窗口；用短动作和新画面校准。不要把绝对指针居中当作无副作用的转向修复。'
        )
      }
    }
    const input = s.px_window.input_state
    if (input?.source === 'window_thread_imm_compatibility') {
      const native = input.ime_native_reported
      notes.push(
        `输入法兼容接口报告：${input.ime_open_reported === false ? '开关位为关闭' : native === true ? '本地文字转换位为开（字母键可能进入组词）' : native === false ? '本地文字转换位为关' : '模式未知'}。这只是输入法报告的状态，不保证当前实际效果，也不是按键已到达应用的证明；不同输入法可能不支持此查询。`
      )
    }
    notes.push('这是目标窗口截图，可能不包含输入法候选栏等独立浮层；前台窗口不等于每个坐标都可点击。')
  }
  if (!validFrame) {
    notes.push(
      '驱动未能确认截图与目标窗口匹配，本次不提供图片。请使用可访问性元素或重新获取有效窗口画面，不要按旧截图坐标操作。'
    )
  }
  if (s.degraded && s.degraded_reason) {
    notes.push(`注意：${String(s.degraded_reason).split('.')[0]}`)
  }
  if (p.identity.minimized) {
    notes.push('窗口已最小化，无法截图；可先读取元素树，需要恢复到前台时必须另行确认。')
  } else if (!p.seesImages) {
    notes.push('当前模型不支持图片，只返回元素树。')
  }
  const tree = String(s.tree_markdown ?? '').trim()
  return {
    text: [...head, '', tree || '（没有可识别的元素）', ...(notes.length ? ['', ...notes] : [])].join('\n'),
    images: p.screenshot && validFrame ? imagesOf(p.result) : [],
    target: p.label
  }
}
