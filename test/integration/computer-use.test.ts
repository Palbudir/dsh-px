import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { jsonSchemaToTs } from '@deepseek-ai/dsh-tool-executor-ptc'
import {
  appKey,
  BLOCKED_ORIGINS,
  commandProgram,
  deniedKeys,
  deniedUrl,
  deniedWindow,
  launchDecision,
  launchFolders
} from '../../packages/dsh-px-computer/src/policy'
import {
  DESKTOP_TOOLS,
  DesktopDriver,
  runDesktopTool,
  type DesktopContext,
  type DriverLike
} from '../../packages/dsh-px-computer/src/desktop'
import {
  BROWSER_TOOLS,
  BrowserSessions,
  browserArgs,
  checkBrowserArgs,
  childEnv,
  currentTabUrl,
  keepsPage,
  redactTabTitles,
  removeQuietly,
  shapeBrowserText,
  sweepOutput,
  targetSite
} from '../../packages/dsh-px-computer/src/browser'
import { McpStdioClient } from '../../packages/dsh-px-computer/src/mcp-stdio'
import { SettingsStore } from '../../packages/dsh-px-computer/src/settings'
import { ComputerUseRefusal, SessionStates } from '../../packages/dsh-px-computer/src/runtime'
import { apply } from '../../packages/dsh-px-computer/src/index'
import { accessPolicy } from '../../packages/dsh-px-computer/src/authorization'

test('recently re-observed refused targets remain available when the bounded consent list fills', () => {
  const states = new SessionStates()
  for (let i = 0; i < 200; i++) states.observe('s', `site|target-${i}`, `target-${i}`)
  states.observe('s', 'site|target-0', 'target-0 refreshed')
  states.observe('s', 'new-app', 'New app')
  assert.equal(states.observedApps('s').length, 200)
  assert.ok(states.observedApps('s').some((target) => target.label === 'target-0 refreshed'))
  assert.ok(!states.observedApps('s').some((target) => target.key === 'site|target-1'))
  states.forget('s')
  assert.deepEqual(states.observedApps('s'), [])
})

test('ordinary full access requires the effective native full-access bundle and never trusts Auto or missing metadata', () => {
  const agent = { session: { id: 's', header: { id: 's' } } }
  let approval = 'never',
    sandbox = 'danger-full-access',
    selected = 'danger-full-access'
  const ctx = {
    approval: { effectivePolicy: () => approval },
    permissionPresets: { current: () => selected, resolve: () => ({ sandbox, approval }) }
  }
  assert.equal(accessPolicy(ctx, agent), 'full')
  sandbox = 'workspace-write'
  assert.equal(accessPolicy(ctx, agent), 'never')
  approval = 'ask'
  assert.equal(accessPolicy(ctx, agent), 'ask')
  approval = 'never'
  sandbox = 'danger-full-access'
  selected = 'auto'
  assert.equal(accessPolicy(ctx, agent), 'never')
  selected = 'custom'
  assert.equal(accessPolicy(ctx, agent), 'never')
  assert.equal(accessPolicy({}, agent), 'unknown')
  assert.equal(accessPolicy(ctx), 'unknown')
})

const contract = JSON.parse(readFileSync('test/fixtures/cua-driver-0.28.0-tools.json', 'utf8'))

test('pointer observations expose edge trouble without claiming game capture or applying recovery input', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'java.exe', title: 'Game' }], {
    get_window_state: () => ({
      structuredContent: {
        px_window: {
          foreground: true,
          pointer_state: {
            source: 'win32_cursor_observation',
            visible: false,
            hit_target: true,
            inside_client: true,
            near_client_edge: true,
            confined_to_client: null
          }
        }
      }
    })
  })
  const { c } = context(driver)
  const result = await runDesktopTool(tool('computer_get_window_state'), { pid: 20, window_id: 2 }, c)
  assert.match(result.text, /可见=否.*接近边缘=是.*限制在客户区=未知/)
  assert.match(result.text, /不能证明游戏已捕获相对鼠标/)
  assert.match(result.text, /不要把绝对指针居中当作无副作用/)
  assert.ok(calls.every((call) => ['list_windows', 'get_window_state'].includes(call.name)))
})

function temp(t: any, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep))
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('hard deny list covers terminals, security, credentials, remote control and agent apps', () => {
  for (const appName of [
    'cmd.exe',
    'WindowsTerminal.exe',
    'pwsh.exe',
    'regedit.exe',
    'KeePassXC.exe',
    'ToDesk.exe',
    'DSH-PX Desktop.exe',
    'ChatGPT.exe',
    'codex-computer-use.exe',
    'cua-driver.exe',
    'C:\\PX\\native\\px-windows-input.exe',
    'C:\\Windows\\System32\\consent.exe'
  ])
    assert.ok(deniedWindow({ appName }), appName)
  assert.ok(deniedWindow({ appName: 'ApplicationFrameHost.exe', title: 'Windows 安全中心' }))
  assert.ok(deniedWindow({ appName: 'explorer.exe', title: '运行' }))
  assert.equal(deniedWindow({ appName: 'notepad.exe', title: '终端配置说明.txt - 记事本' }), undefined)
  assert.equal(deniedWindow({ appName: 'ApplicationFrameHost.exe', title: '计算器' }), undefined)
})

test('UWP windows are granted per app title, not for the whole frame host', () => {
  const calculator = appKey({ appName: 'ApplicationFrameHost.exe', title: '计算器' })
  const settings = appKey({ appName: 'ApplicationFrameHost.exe', title: '设置' })
  assert.notEqual(calculator, settings)
  assert.equal(
    appKey({ appName: 'Notepad.exe', title: 'a.txt - 记事本' }),
    appKey({ appName: 'notepad.exe' })
  )
})

test('Windows key chords and the secure attention sequence are refused', () => {
  assert.ok(deniedKeys(['win', 'r']))
  assert.ok(deniedKeys(['Super_L+r']))
  assert.ok(deniedKeys(['meta']))
  assert.ok(deniedKeys(['ctrl', 'alt', 'delete']))
  assert.equal(deniedKeys(['ctrl', 's']), undefined)
  assert.equal(deniedKeys(['return']), undefined)
})

test('launch checks deny shells and scripts and confirm installers, fresh downloads and unknown folders', () => {
  const downloads = {
    downloads: ['D:\\Profile\\Downloads'],
    trusted: ['C:\\Windows', 'C:\\Program Files', 'D:\\Profile\\AppData\\Local\\Programs']
  }
  assert.equal(launchDecision({ name: 'cmd' }, downloads).kind, 'deny')
  assert.equal(launchDecision({ name: 'Windows Terminal' }, downloads).kind, 'deny')
  assert.equal(
    launchDecision({ path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }, downloads)
      .kind,
    'deny'
  )
  assert.equal(
    launchDecision({ launch_path: '"C:\\Windows\\System32\\cmd.exe" /c whoami' }, downloads).kind,
    'deny'
  )
  assert.equal(launchDecision({ path: 'D:\\tools\\setup.bat' }, downloads).kind, 'deny')
  assert.equal(launchDecision({ path: 'D:\\tools\\run.lnk' }, downloads).kind, 'deny')
  assert.deepEqual(launchDecision({ path: 'D:\\Profile\\Downloads\\tool.exe' }, downloads), {
    kind: 'confirm',
    reason: '运行新下载的程序'
  })
  assert.equal(launchDecision({ path: 'D:\\pkg\\app.msi' }, downloads).kind, 'confirm')
  // A renamed copy of a denied binary is not recognizable by name, so its location decides.
  assert.deepEqual(launchDecision({ path: 'D:\\Users\\Public\\mytool.exe' }, downloads), {
    kind: 'confirm',
    reason: '运行不在常用程序目录中的程序'
  })
  assert.equal(
    launchDecision({ path: 'D:\\Profile\\AppData\\Local\\Programs\\Editor\\editor.exe' }, downloads).kind,
    'allow'
  )
  assert.equal(
    launchDecision(
      { launch_path: 'shell:appsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
      downloads
    ).kind,
    'allow'
  )
  assert.equal(
    launchDecision({ launch_path: '"C:\\Program Files\\App\\app.exe" --profile x' }, downloads).kind,
    'allow'
  )
  const folders = launchFolders({
    USERPROFILE: 'D:\\Profile',
    LOCALAPPDATA: 'D:\\Profile\\AppData\\Local',
    SystemRoot: 'C:\\Windows',
    ProgramFiles: 'C:\\Program Files',
    TEMP: 'D:\\Profile\\AppData\\Local\\Temp'
  })
  assert.ok(folders.downloads.includes('D:\\Profile\\Desktop'))
  assert.ok(folders.trusted.includes('D:\\Profile\\AppData\\Local\\Programs'))
  assert.equal(commandProgram('"C:\\Program Files\\App\\app.exe" --x'), 'C:\\Program Files\\App\\app.exe')
  assert.equal(commandProgram('C:\\Apps\\tool.exe --x'), 'C:\\Apps\\tool.exe')
})

test('Start, search, the taskbar, the desktop and localized Run dialogs are shell surfaces', () => {
  for (const window of [
    { appName: 'StartMenuExperienceHost.exe', title: '开始' },
    { appName: 'SearchHost.exe', title: '搜索' },
    { appName: 'Microsoft.CmdPal.UI.exe', title: '命令面板' },
    { appName: 'PowerToys.PowerLauncher.exe', title: 'PowerToys Run' },
    { appName: 'explorer.exe', title: '' },
    { appName: 'explorer.exe', title: 'Program Manager' },
    { appName: 'explorer.exe', title: 'Ausführen' },
    { appName: 'explorer.exe', title: '実行' }
  ])
    assert.ok(deniedWindow(window), JSON.stringify(window))
  assert.equal(deniedWindow({ appName: 'explorer.exe', title: '下载' }), undefined)
})

test('browser URLs are limited to web pages and never reach password managers', () => {
  assert.equal(deniedUrl('https://example.com/a?b=1'), undefined)
  assert.equal(deniedUrl('about:blank'), undefined)
  for (const url of [
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
    'edge://settings/passwords',
    'chrome://extensions',
    'https://user:pass@example.com/',
    'https://vault.bitwarden.com/#/vault',
    'https://my.1password.com/',
    'https://passwords.google.com/',
    'not a url'
  ])
    assert.ok(deniedUrl(url), url)
  assert.ok(BLOCKED_ORIGINS.every((origin) => /^https:\/\/[a-z0-9.-]+$/.test(origin)))
})

test('every curated desktop tool maps onto the pinned Cua Driver contract', () => {
  assert.equal(contract.driverVersion, '0.28.0')
  const pxOnly: Record<string, string[]> = { computer_list_apps: ['query'] }
  for (const tool of DESKTOP_TOOLS) {
    if (['bounded_input', 'move_pointer'].includes(tool.driver)) continue // PX native executors have separate contract and permission tests.
    const driver = contract.tools[tool.driver]
    assert.ok(driver, `${tool.name} → ${tool.driver}`)
    const props = (tool.parameters as any).properties ?? {}
    for (const key of Object.keys(props)) {
      if (pxOnly[tool.name]?.includes(key)) continue
      assert.ok(key in driver.properties, `${tool.name}.${key} is not a ${tool.driver} parameter`)
      if (props[key].enum)
        for (const value of props[key].enum)
          assert.ok(driver.properties[key].enum?.includes(value), `${tool.name}.${key}=${value}`)
    }
    for (const key of tool.pass) assert.ok(key in props, `${tool.name} passes undeclared ${key}`)
    const required = new Set([...((tool.parameters as any).required ?? []), 'session', 'snapshot_id'])
    for (const key of driver.required) assert.ok(required.has(key), `${tool.name} leaves ${key} unset`)
    if (tool.session) assert.ok('session' in driver.properties, `${tool.driver} has no session`)
  }
  for (const name of ['click', 'type_text', 'press_key', 'set_value'])
    assert.ok('snapshot_id' in contract.tools[name].properties)
  for (const name of ['start_session', 'set_agent_cursor_enabled', 'end_session'])
    assert.ok('session' in contract.tools[name].properties)
  const exposed = DESKTOP_TOOLS.map((tool) => tool.driver)
  for (const unsafe of [
    'kill_app',
    'get_desktop_state',
    'clipboard_read',
    'replay_trajectory',
    'set_config',
    'browser_navigate'
  ])
    assert.ok(!exposed.includes(unsafe), unsafe)
  const launch = DESKTOP_TOOLS.find((tool) => tool.name === 'computer_launch_app')!
  assert.deepEqual(Object.keys((launch.parameters as any).properties).sort(), [
    'aumid',
    'launch_path',
    'name',
    'path'
  ])
})

/** A scripted stand-in for the in-process driver. */
function fakeDriver(windows: any[], extra: Record<string, (args: any) => any> = {}) {
  const calls: Array<{ name: string; args: any }> = []
  const driver: DriverLike = {
    async callTool(name, json) {
      const args = JSON.parse(json)
      calls.push({ name, args })
      const body =
        extra[name]?.(args) ??
        (name === 'list_windows'
          ? {
              structuredContent: {
                windows: windows.filter((w) => args.pid === undefined || w.pid === args.pid)
              }
            }
          : name === 'get_window_state'
            ? {
                content: [
                  { type: 'text', text: 'tree' },
                  ...(args.include_screenshot ? [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] : [])
                ],
                structuredContent: {
                  snapshot_id: 's00000007',
                  tree_markdown: '- [0] Button "确定"',
                  element_count: 1,
                  total_element_count: 1,
                  returned_element_count: 1
                }
              }
            : { content: [{ type: 'text', text: `${name} ok` }] })
      return { rawJson: JSON.stringify(body) }
    },
    async shutdown() {}
  }
  return { calls, driver: new DesktopDriver(async () => driver) }
}

function context(driver: DesktopDriver, overrides: Partial<DesktopContext> = {}) {
  const authorized: string[] = [],
    launches: Array<[string, string | undefined]> = []
  const c: DesktopContext = {
    driver,
    sessionId: 'session-a',
    signal: new AbortController().signal,
    seesImages: true,
    foregroundAllowed: true,
    authorizeForeground: async () => {},
    snapshots: new Map(),
    env: { USERPROFILE: 'D:\\Profile', TEMP: 'D:\\Profile\\AppData\\Local\\Temp' },
    authorize: async (_window, label) => {
      authorized.push(label)
    },
    authorizeLaunch: async (label, confirm) => {
      launches.push([label, confirm])
    },
    grantLaunched: () => {},
    beginSession: async () => {},
    ...overrides
  }
  return { c, authorized, launches }
}
const tool = (name: string) => DESKTOP_TOOLS.find((t) => t.name === name)!

test('window observations distinguish reported IME modes from unknown and warn about omitted overlays', async () => {
  for (const [open, native, expected] of [
    [null, true, '本地文字转换位为开（字母键可能进入组词）'],
    [true, false, '本地文字转换位为关'],
    [null, null, '模式未知'],
    [false, true, '开关位为关闭']
  ] as const) {
    const { driver, calls } = fakeDriver(
      [{ pid: 20, window_id: 2, app_name: 'java.exe', title: '3D view' }],
      {
        get_window_state: () => ({
          content: [{ type: 'text', text: 'current window' }],
          structuredContent: {
            px_window: {
              foreground: true,
              current_desktop: true,
              input_state: {
                source: 'window_thread_imm_compatibility',
                ime_open_reported: open,
                ime_native_reported: native
              }
            }
          }
        })
      }
    )
    const { c } = context(driver)
    const result = await runDesktopTool(tool('computer_get_window_state'), { pid: 20, window_id: 2 }, c)
    assert.ok(result.text.includes(expected))
    assert.match(result.text, /不是按键已到达应用的证明/)
    assert.match(result.text, /可能不包含输入法候选栏等独立浮层/)
    assert.match(result.text, /不保证当前实际效果/)
    if (open !== false) assert.doesNotMatch(result.text, /开关位为关闭/)
    assert.ok(calls.every((call) => ['list_windows', 'get_window_state'].includes(call.name)))
  }
})

test('UIA timeout falls back to an independent image without keeping stale element IDs', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'java.exe', title: '3D view' }], {
    get_window_state: (args) =>
      args.include_accessibility_tree === false
        ? {
            content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }],
            structuredContent: { screenshot_width: 856, screenshot_height: 525 }
          }
        : {
            isError: true,
            content: [
              {
                type: 'text',
                text: "Error: get_window_state timed out after 4s (UIA provider unresponsive on hwnd 0x2, class 'SDL_app')."
              }
            ]
          }
  })
  const { c } = context(driver)
  c.snapshots.set('20:2', 'old-snapshot')
  const result = await runDesktopTool(tool('computer_get_window_state'), { pid: 20, window_id: 2 }, c)
  assert.equal(result.images.length, 1)
  assert.match(result.text, /UIA 元素树未响应/)
  assert.match(result.text, /截图 856×525/)
  assert.equal(c.snapshots.has('20:2'), false)
  assert.deepEqual(
    calls
      .filter((call) => call.name === 'get_window_state')
      .map((call) => call.args.include_accessibility_tree),
    [true, false]
  )
  await assert.rejects(
    runDesktopTool(tool('computer_click'), { pid: 20, window_id: 2, element_index: 0 }, c),
    /先调用/
  )
})

test('capture fallback never retries a denial, and capture-only never requests UIA', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'java.exe', title: 'view' }], {
    get_window_state: () => ({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'permission denied: get_window_state timed out after 4s (UIA provider unresponsive on hwnd 0x2'
        }
      ]
    })
  })
  const { c } = context(driver)
  await assert.rejects(
    runDesktopTool(tool('computer_get_window_state'), { pid: 20, window_id: 2 }, c),
    /permission denied/
  )
  assert.equal(calls.filter((call) => call.name === 'get_window_state').length, 1)
  calls.length = 0
  await assert.rejects(
    runDesktopTool(
      tool('computer_get_window_state'),
      { pid: 20, window_id: 2, include_accessibility_tree: false },
      c
    ),
    /permission denied/
  )
  assert.deepEqual(
    calls
      .filter((call) => call.name === 'get_window_state')
      .map((call) => call.args.include_accessibility_tree),
    [false]
  )
  calls.length = 0
  await assert.rejects(
    runDesktopTool(
      tool('computer_get_window_state'),
      { pid: 20, window_id: 2, include_accessibility_tree: false },
      { ...c, seesImages: false }
    ),
    /可用截图/
  )
  assert.equal(calls.filter((call) => call.name === 'get_window_state').length, 0)
})

test('bounded input requires foreground window authorization and sends a finite native plan', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'notepad.exe', title: 'x' }])
  let grants = 0
  const { c } = context(driver, {
    authorizeForeground: async () => {
      grants++
    }
  })
  const input = {
    pid: 20,
    window_id: 2,
    keys: ['w', 'space'],
    duration_ms: 250,
    dx: 50,
    delivery_mode: 'foreground'
  }
  await assert.rejects(
    runDesktopTool(tool('computer_bounded_input'), input, { ...c, foregroundAllowed: false }),
    /仅允许后台/
  )
  assert.equal(calls.length, 0)
  await runDesktopTool(tool('computer_bounded_input'), input, c)
  assert.equal(grants, 1)
  assert.deepEqual(calls.find((call) => call.name === 'bounded_input')?.args, {
    pid: 20,
    window_id: 2,
    keys: [87, 32],
    buttons: [],
    duration_ms: 250,
    dx: 50,
    dy: 0
  })
  assert.ok(!calls.some((call) => call.name === 'bring_to_front'))
})

test('background chords are rejected before any driver call; foreground chords remain available', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'notepad.exe', title: 'x' }])
  let grants = 0
  const { c } = context(driver, {
    authorizeForeground: async () => {
      grants++
    }
  })
  for (const delivery_mode of [undefined, 'background']) {
    for (const [name, input] of [
      ['computer_hotkey', { keys: ['ctrl', 'a'] }],
      ['computer_press_key', { key: 'a', modifiers: ['ctrl'] }],
      ['computer_press_key', { key: 'Ctrl+A' }],
      ['computer_press_key', { key: 'Shift_L' }]
    ] as const)
      await assert.rejects(
        runDesktopTool(tool(name), { pid: 20, window_id: 2, ...input, delivery_mode }, c),
        /后台组合键和修饰键.*操作未发送/
      )
  }
  assert.equal(calls.length, 0)
  assert.equal(grants, 0)
  await runDesktopTool(
    tool('computer_hotkey'),
    { pid: 20, window_id: 2, keys: ['ctrl', 'a'], delivery_mode: 'foreground' },
    c
  )
  assert.equal(grants, 1)
  assert.equal(calls.find((call) => call.name === 'hotkey')?.args.delivery_mode, 'foreground')
  await runDesktopTool(tool('computer_press_key'), { pid: 20, window_id: 2, key: 'tab' }, c)
  assert.equal(calls.find((call) => call.name === 'press_key')?.args.delivery_mode, 'background')
})

test('background-only forces explicit delivery and never falls back or focuses', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'notepad.exe', title: 'x' }], {
    click: () => ({ isError: true, content: [{ type: 'text', text: 'background_unavailable' }] })
  })
  const { c } = context(driver, { foregroundAllowed: false })
  await assert.rejects(
    runDesktopTool(tool('computer_click'), { pid: 20, window_id: 2, x: 1, y: 2 }, c),
    /background_unavailable/
  )
  assert.equal(calls.find((v) => v.name === 'click')?.args.delivery_mode, 'background')
  for (const name of ['computer_bring_to_front', 'computer_invoke_menu', 'computer_launch_app'])
    await assert.rejects(runDesktopTool(tool(name), {}, c), /仅允许后台/)
  await assert.rejects(
    runDesktopTool(tool('computer_click'), { pid: 20, window_id: 2, delivery_mode: 'foreground' }, c),
    /仅允许后台/
  )
  assert.equal(calls.filter((v) => v.name === 'click').length, 1)
  assert.ok(
    !calls.some((v) => ['bring_to_front', 'start_session', 'invoke_menu', 'launch_app'].includes(v.name))
  )
})

test('foreground requires window control; a declined grant never reaches driver action', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'notepad.exe', title: 'x' }])
  let approvals = 0
  const { c } = context(driver, {
    authorizeForeground: async () => {
      approvals++
      throw Error('foreground declined')
    }
  })
  await assert.rejects(
    runDesktopTool(
      tool('computer_click'),
      { pid: 20, window_id: 2, x: 1, y: 2, delivery_mode: 'foreground' },
      c
    ),
    /declined/
  )
  assert.equal(approvals, 1)
  assert.ok(!calls.some((v) => v.name === 'click'))
})

test('an explicitly invalid capture is not presented as the target window screenshot', async () => {
  const { driver } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'java.exe', title: 'Minecraft' }], {
    get_window_state: () => ({
      content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }],
      structuredContent: {
        snapshot_id: 's-invalid',
        screenshot_frame_valid: false,
        tree_markdown: '- [0] Button'
      }
    })
  })
  const { c } = context(driver)
  const result = await runDesktopTool(tool('computer_get_window_state'), { pid: 20, window_id: 2 }, c)
  assert.deepEqual(result.images, [])
  assert.match(result.text, /不提供图片/)
  assert.match(result.text, /Button/)
})

test('a window replaced while approval is pending cannot receive the approved input', async () => {
  const windows = [{ pid: 20, window_id: 2, app_name: 'notepad.exe', title: 'draft' }]
  const { driver, calls } = fakeDriver(windows)
  let revoked = false
  const { c } = context(driver, {
    authorizeForeground: async () => {
      windows[0].app_name = 'cmd.exe'
    },
    onWindowGone: () => {
      revoked = true
    }
  })
  await assert.rejects(
    runDesktopTool(
      tool('computer_click'),
      { pid: 20, window_id: 2, x: 1, y: 2, delivery_mode: 'foreground' },
      c
    ),
    /窗口.*变化/
  )
  assert.equal(revoked, true)
  assert.ok(!calls.some((call) => call.name === 'click'))
})

test('desktop actions resolve the exact window, refuse protected apps and never touch them', async () => {
  const { driver, calls } = fakeDriver([
    { pid: 10, window_id: 1, app_name: 'cmd.exe', title: 'C:\\WINDOWS\\system32\\cmd.exe' },
    { pid: 20, window_id: 2, app_name: 'notepad.exe', title: '无标题 - 记事本' }
  ])
  const { c, authorized } = context(driver)
  await assert.rejects(
    runDesktopTool(tool('computer_type_text'), { pid: 10, window_id: 1, text: 'dir' }, c),
    /终端/
  )
  assert.ok(!calls.some((call) => call.name === 'type_text'))
  assert.deepEqual(authorized, [])
  await assert.rejects(
    runDesktopTool(tool('computer_click'), { pid: 20, window_id: 99, element_index: 0 }, c),
    /找不到/
  )
  const listed = await runDesktopTool(tool('computer_list_windows'), {}, c)
  assert.ok(!listed.text.includes('cmd.exe'))
  assert.match(listed.text, /另有 1 个受保护的窗口/)
  await assert.rejects(
    runDesktopTool(tool('computer_click'), { pid: 20, window_id: 2, command: 'x' }, c),
    /不接受参数/
  )
})

test('element actions need a fresh observation and reuse its snapshot id once', async () => {
  const { driver, calls } = fakeDriver([
    { pid: 20, window_id: 2, app_name: 'notepad.exe', title: 'a.txt - 记事本' }
  ])
  const { c, authorized } = context(driver)
  await assert.rejects(
    runDesktopTool(tool('computer_click'), { pid: 20, window_id: 2, element_index: 0 }, c),
    /先调用/
  )
  const state = await runDesktopTool(tool('computer_get_window_state'), { pid: 20, window_id: 2 }, c)
  assert.match(state.text, /snapshot=s00000007/)
  assert.match(state.text, /只作数据/)
  assert.equal(state.images.length, 1)
  await runDesktopTool(tool('computer_click'), { pid: 20, window_id: 2, element_index: 0 }, c)
  const click = calls.find((call) => call.name === 'click')!
  assert.equal(click.args.snapshot_id, 's00000007')
  assert.match(click.args.session, /^px-[0-9a-f]{16}$/)
  await assert.rejects(
    runDesktopTool(tool('computer_click'), { pid: 20, window_id: 2, element_index: 0 }, c),
    /先调用/
  )
  assert.ok(authorized.every((label) => label.includes('notepad.exe')))
  await assert.rejects(
    runDesktopTool(tool('computer_hotkey'), { pid: 20, window_id: 2, keys: ['win', 'd'] }, c),
    /Windows 键/
  )
  await assert.rejects(
    runDesktopTool(tool('computer_press_key'), { pid: 20, window_id: 2, key: 'r', modifiers: ['win'] }, c),
    /Windows 键/
  )
})

test('text-only models never request screenshots and cannot zoom', async () => {
  const { driver, calls } = fakeDriver([{ pid: 20, window_id: 2, app_name: 'notepad.exe', title: 'x' }])
  const { c } = context(driver, { seesImages: false })
  const state = await runDesktopTool(
    tool('computer_get_window_state'),
    { pid: 20, window_id: 2, include_screenshot: true },
    c
  )
  assert.equal(calls.find((call) => call.name === 'get_window_state')!.args.include_screenshot, false)
  assert.equal(state.images.length, 0)
  assert.match(state.text, /不支持图片/)
  await assert.rejects(
    runDesktopTool(tool('computer_zoom'), { pid: 20, window_id: 2, x1: 0, y1: 0, x2: 9, y2: 9 }, c),
    /不支持图片/
  )
})

test('launch refuses shells, confirms fresh downloads and grants only the windows it opened', async () => {
  const { driver, calls } = fakeDriver([{ pid: 30, window_id: 3, app_name: 'tool.exe', title: 'Tool' }], {
    launch_app: () => ({ structuredContent: { pid: 30, windows: [{ window_id: 3, title: 'Tool' }] } })
  })
  const granted: string[][] = []
  const { c, launches } = context(driver, { grantLaunched: (w) => granted.push(w.map((x) => x.appName)) })
  await assert.rejects(runDesktopTool(tool('computer_launch_app'), { name: 'powershell' }, c), /终端/)
  await assert.rejects(runDesktopTool(tool('computer_launch_app'), { path: 'C:\\x\\a.ps1' }, c), /脚本/)
  assert.ok(!calls.some((call) => call.name === 'launch_app'))
  const result = await runDesktopTool(
    tool('computer_launch_app'),
    { path: 'D:\\Profile\\Downloads\\tool.exe' },
    c
  )
  assert.deepEqual(launches, [['D:\\Profile\\Downloads\\tool.exe', '运行新下载的程序']])
  assert.deepEqual(granted, [['tool.exe']])
  assert.match(result.text, /pid=30/)
})

test('a UWP launch grants only its own window, never other apps in the shared frame host', async () => {
  const { driver } = fakeDriver(
    [
      { pid: 7, window_id: 70, app_name: 'ApplicationFrameHost.exe', title: '计算器' },
      { pid: 7, window_id: 71, app_name: 'ApplicationFrameHost.exe', title: '设置' }
    ],
    { launch_app: () => ({ structuredContent: { pid: 7, windows: [{ window_id: 70, title: '计算器' }] } }) }
  )
  const granted: string[] = []
  const { c } = context(driver, { grantLaunched: (w) => granted.push(...w.map((x) => appKey(x))) })
  await runDesktopTool(
    tool('computer_launch_app'),
    { aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
    c
  )
  assert.deepEqual(granted, ['applicationframehost.exe|计算器'])
  const { driver: quiet } = fakeDriver(
    [{ pid: 7, window_id: 71, app_name: 'ApplicationFrameHost.exe', title: '设置' }],
    {
      launch_app: () => ({ structuredContent: { pid: 7, windows: [] } })
    }
  )
  granted.length = 0
  const second = context(quiet, { grantLaunched: (w) => granted.push(...w.map((x) => appKey(x))) })
  await runDesktopTool(tool('computer_launch_app'), { name: 'Calculator' }, second.c)
  assert.deepEqual(granted, [])
})

test('driver calls are serialized and a failed load is retried', async () => {
  let attempts = 0,
    running = 0,
    peak = 0
  const driver = new DesktopDriver(async () => {
    attempts += 1
    if (attempts === 1) throw new Error('missing dll')
    return {
      async callTool() {
        running += 1
        peak = Math.max(peak, running)
        await new Promise((r) => setTimeout(r, 5))
        running -= 1
        return { rawJson: '{"content":[]}' }
      },
      async shutdown() {}
    }
  })
  const signal = new AbortController().signal
  await assert.rejects(driver.call('list_apps', {}, signal), /无法加载 Cua Driver：missing dll/)
  await Promise.all([1, 2, 3].map(() => driver.call('list_apps', {}, signal)))
  assert.equal(attempts, 2)
  assert.equal(peak, 1)
})

test('cancelling a queued desktop call returns without waiting for another session or interrupting it', async () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const calls: string[] = []
  const driver = new DesktopDriver(async () => ({
    callTool: async (name: string) => {
      calls.push(name)
      if (name === 'held') await pending
      return { rawJson: '{"content":[]}' }
    },
    shutdown: async () => {}
  }))
  const first = driver.call('held', {}, new AbortController().signal, 'owner-a')
  await new Promise((resolve) => setImmediate(resolve))
  const stop = new AbortController()
  const second = driver.call('queued', {}, stop.signal, 'owner-b')
  const rejection = assert.rejects(second, /cancel queued/)
  stop.abort(Error('cancel queued'))
  await rejection
  assert.deepEqual(calls, ['held'])
  assert.equal(driver.occupancy().active?.sessionId, 'owner-a')
  assert.equal(driver.occupancy().queued.length, 0)
  release()
  await first
  await driver.call('new', {}, new AbortController().signal, 'owner-c')
  assert.deepEqual(calls, ['held', 'new'])
  assert.equal(driver.occupancy().active, null)
  await driver.close()
})

test('browser launches keep files out of the project and never skip the extension consent', () => {
  const base = { headless: false, cli: 'C:/m/cli.js', node: 'node.exe', electron: true, profileDir: 'D:/p' }
  const isolated = browserArgs({ ...base, mode: 'isolated' }, 'T:/out')
  assert.deepEqual(isolated.slice(0, 7), [
    'C:/m/cli.js',
    '--browser',
    'msedge',
    '--codegen',
    'none',
    '--output-dir',
    'T:/out'
  ])
  assert.ok(isolated.includes('--isolated') && !isolated.includes('--headless'))
  assert.ok(browserArgs({ ...base, mode: 'isolated', headless: true }, 'T').includes('--headless'))
  const profile = browserArgs({ ...base, mode: 'profile' }, 'T')
  assert.equal(profile[profile.indexOf('--user-data-dir') + 1], 'D:/p')
  const extension = browserArgs({ ...base, mode: 'extension', headless: true }, 'T')
  assert.ok(
    extension.includes('--extension') &&
      !extension.includes('--headless') &&
      !extension.includes('--isolated')
  )
  const env = childEnv(
    {
      Path: 'C:/bin',
      LOCALAPPDATA: 'L',
      DEEPSEEK_API_KEY: 'secret',
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'skip-consent',
      PLAYWRIGHT_MCP_CDP_ENDPOINT: 'ws://x',
      DSH_HOME: 'H'
    },
    true
  )
  assert.deepEqual(env, { Path: 'C:/bin', LOCALAPPDATA: 'L', ELECTRON_RUN_AS_NODE: '1' })
})

test('browser tool surface excludes code execution and caller-chosen output files', () => {
  const names = BROWSER_TOOLS.map((t) => t.name)
  for (const unsafe of [
    'browser_evaluate',
    'browser_run_code_unsafe',
    'browser_network_request',
    'browser_network_requests'
  ])
    assert.ok(!names.includes(unsafe), unsafe)
  for (const t of BROWSER_TOOLS) {
    assert.ok(!('filename' in (t.parameters.properties ?? {})), t.name)
    assert.ok(!(t.parameters.required ?? []).includes('filename'), t.name)
  }
  assert.throws(() => checkBrowserArgs('browser_snapshot', { filename: 'C:/Windows/x.md' }), /filename/)
  assert.throws(() => checkBrowserArgs('browser_navigate', { url: 'file:///C:/' }), /http/)
  assert.throws(
    () => checkBrowserArgs('browser_tabs', { action: 'new', url: 'https://vault.bitwarden.com' }),
    /密码/
  )
  assert.doesNotThrow(() => checkBrowserArgs('browser_tabs', { action: 'list' }))
  assert.equal(targetSite('browser_navigate', { url: 'https://www.Example.com/x' }, undefined), 'example.com')
  assert.equal(
    targetSite('browser_click', { target: 'e1' }, 'https://mail.example.com/inbox'),
    'mail.example.com'
  )
  assert.equal(targetSite('browser_click', { target: 'e1' }, undefined), undefined)
  const shaped = shapeBrowserText(
    '### Page\n- Page URL: https://e.com/\n### Snapshot\n- [Snapshot](..\\..\\out\\page-1.yml)\n### Result\n- [Screenshot of viewport](C:\\out\\a.png)'
  )
  assert.ok(!shaped.includes('page-1.yml') && !shaped.includes('a.png'))
  assert.match(shaped, /^\[以下内容来自屏幕或网页/)
})

test('the stdio MCP client answers roots, cancels requests and fails pending calls on exit', async (t) => {
  const dir = temp(t, 'px-mcp-')
  const server = join(dir, 'server.mjs')
  writeFileSync(
    server,
    `import { createInterface } from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let roots
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {} } })
  if (m.id === 'r1') { roots = m.result.roots; return }
  if (m.method === 'tools/call' && m.params.name === 'roots') {
    send({ jsonrpc: '2.0', id: 'r1', method: 'roots/list' })
    return setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(roots) }] } }), 50)
  }
  if (m.method === 'tools/call' && m.params.name === 'slow') return
  if (m.method === 'notifications/cancelled') return send({ jsonrpc: '2.0', method: 'log', params: { cancelled: m.params.requestId } })
  if (m.method === 'tools/call' && m.params.name === 'exit') process.exit(3)
})
`
  )
  const client = new McpStdioClient({
    command: process.execPath,
    args: [server],
    cwd: dir,
    env: { ...process.env } as any,
    roots: [dir]
  })
  const signal = new AbortController().signal
  await client.start(signal)
  const roots = JSON.parse((await client.callTool('roots', {}, signal)).content[0].text!)
  assert.equal(roots.length, 1)
  assert.ok(roots[0].uri.startsWith('file:///'))
  const ac = new AbortController()
  const slow = client.callTool('slow', {}, ac.signal)
  ac.abort(new Error('stop'))
  await assert.rejects(slow, /stop/)
  await assert.rejects(client.callTool('slow', {}, signal, 50), /超时/)
  await assert.rejects(client.callTool('exit', {}, signal), /已退出/)
  assert.equal(client.alive, false)
  await client.close()
})

test('settings start disabled, reject stale or invalid edits and survive corruption', (t) => {
  const dir = temp(t, 'px-computer-settings-')
  const file = join(dir, 'settings.json')
  const store = new SettingsStore(file)
  assert.equal(store.read().desktop, false)
  assert.equal(store.read().browser, 'off')
  const next = store.change(0, (s) => {
    s.desktop = true
    s.browser = 'isolated'
  })
  assert.equal(next.revision, 1)
  assert.throws(() => store.change(0, () => {}), /其他窗口/)
  assert.throws(() => store.change(1, (s) => ((s as any).browser = 'cdp')), /无效/)
  assert.equal(new SettingsStore(file).read().browser, 'isolated')
  writeFileSync(file, '{broken')
  assert.equal(new SettingsStore(file).read().desktop, false)
})

test('session state pauses and aborts running calls and forgets a finished session', async () => {
  const states = new SessionStates()
  let aborted = false
  const running = states.track('s', 'desktop', new AbortController().signal, (signal) => {
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => {
        aborted = true
        reject(signal.reason)
      })
    )
  })
  assert.equal(states.pause('s'), 1)
  await assert.rejects(running, /停止/)
  assert.ok(aborted)
  await assert.rejects(
    states.track('s', 'desktop', new AbortController().signal, async () => 1),
    /暂停/
  )
  states.resume('s')
  assert.equal(await states.track('s', 'desktop', new AbortController().signal, async () => 1), 1)
  states.grant('s', 'notepad.exe', '记事本')
  states.forget('s')
  assert.equal(states.granted('s', 'notepad.exe'), false)
})

test('foreground window grants are reused, isolated per window/session, and ended by pause or revocation', async () => {
  const states = new SessionStates(),
    signal = new AbortController().signal
  let asks = 0
  const ask = async () => {
    asks++
  }
  const authorize = (session: string, key: string) =>
    states.authorizeForeground(session, key, 'java.exe', 'Minecraft 26.3', signal, ask)
  await authorize('a', 'window|10|20|java.exe')
  await authorize('a', 'window|10|20|java.exe')
  assert.equal(asks, 1, 'ordinary repeat actions reuse the approved window')
  await authorize('a', 'window|10|21|java.exe')
  await authorize('b', 'window|10|20|java.exe')
  assert.equal(asks, 3)
  states.pause('a')
  states.resume('a')
  assert.equal(states.foregroundWindows('a').length, 0)
  await authorize('a', 'window|10|20|java.exe')
  assert.equal(asks, 4)
  states.revoke('a', 'java.exe')
  assert.equal(states.foregroundWindows('a').length, 0)
  assert.equal(states.foregroundWindows('b').length, 1)
  states.clearForeground()
  assert.equal(states.foregroundWindows('b').length, 0)
  const ac = new AbortController()
  await assert.rejects(
    states.authorizeForeground('a', 'stale', 'java.exe', 'Minecraft', ac.signal, async () => ac.abort()),
    /abort/i
  )
  assert.equal(states.foregroundGranted('a', 'stale'), false)
})

test('stopping a capability aborts only its calls, in every session', async () => {
  const states = new SessionStates()
  const hang = (signal: AbortSignal) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  const browserA = states.track('a', 'browser', new AbortController().signal, hang)
  const browserB = states.track('b', 'browser', new AbortController().signal, hang)
  let desktopDone = false
  const desktop = states.track('a', 'desktop', new AbortController().signal, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return (desktopDone = true)
  })
  assert.equal(states.stop('browser', new ComputerUseRefusal('浏览器操作已关闭')), 2)
  await assert.rejects(browserA, /已关闭/)
  await assert.rejects(browserB, /已关闭/)
  assert.equal(await desktop, true)
  assert.ok(desktopDone)
  states.grant('a', 'site|example.com')
  states.grant('b', 'site|example.org')
  states.grant('a', 'notepad.exe')
  states.revokeAll((key) => key.startsWith('site|'))
  assert.deepEqual(
    [...states.grantedApps('a'), ...states.grantedApps('b')].map((app) => app.key),
    ['notepad.exe']
  )
})

test('a browser with its setting turned off can never be started', async (t) => {
  const sessions = new BrowserSessions(() => undefined, temp(t, 'px-computer-off-'), {})
  assert.equal(sessions.holder(), undefined)
  await assert.rejects(
    sessions.call(
      's',
      undefined,
      'px-s',
      'browser_navigate',
      { url: 'https://example.com/' },
      new AbortController().signal
    ),
    /已关闭/
  )
  assert.deepEqual(sessions.active, [])
})

/** An approval service that, like DSH, answers `cancelled` when the request signal aborts. */
function fakeApproval(honorsSignal = true) {
  const pending: Array<{ req: any; answer: (outcome: string) => void }> = []
  return {
    pending,
    request: (req: any) =>
      new Promise<string>((resolve) => {
        if (honorsSignal) {
          if (req.signal?.aborted) return resolve('cancelled')
          req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
        }
        pending.push({ req, answer: resolve })
      })
  }
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(condition(), 'condition not reached')
}

function hostFixture(t: any, services: Record<string, unknown> = {}) {
  const dir = temp(t, 'px-computer-host-'),
    old = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  })
  const tools = new Map<string, any>(),
    sections: any[] = [],
    events = new Map<string, Array<(...args: any[]) => void>>()
  let handler: any
  const host: any = {
    on: (name: string, listener: (...args: any[]) => void) => {
      events.set(name, [...(events.get(name) ?? []), listener])
      return () =>
        events.set(
          name,
          (events.get(name) ?? []).filter((fn) => fn !== listener)
        )
    },
    effect: (fn: any) => fn(),
    get: (name: string) => services[name],
    connection: { requestRejection: () => undefined },
    webServer: { register: (route: any) => ((handler = route.handler), () => {}) },
    systemPrompt: { section: (s: any) => (sections.push(s), () => {}) },
    tools: {
      register: (definition: any) => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      }
    },
    inject: (_names: string[], cb: any) => cb(host)
  }
  apply(host)
  const request = async (method: string, body?: unknown) => {
    const bytes = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req: any = Readable.from(bytes)
    Object.assign(req, {
      method,
      url: '/dsh-px-computer?sessionId=s1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-dsh-px-request': '1' }
    })
    let status = 0,
      json: any
    await handler(req, { writeHead: (n: number) => (status = n), end: (v: string) => (json = JSON.parse(v)) })
    return { status, json }
  }
  return {
    dir,
    tools,
    sections,
    request,
    emit: (name: string, ...args: any[]) => {
      for (const listener of events.get(name) ?? []) listener(...args)
    }
  }
}

test(
  'native terminal turn events release idle foreground reservations on abort/error without touching another session',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { tools, request, emit } = hostFixture(t)
    await request('POST', { action: 'settings', revision: 0, desktop: true, desktopForeground: true })
    const resource = tools.get('computer_desktop_resource')
    const run = (id: string) => ({
      agent: { session: { id, header: { id } } },
      signal: new AbortController().signal
    })
    for (const kind of ['aborted', 'error', 'blocked', 'max-tokens', 'completed']) {
      await resource.execute({ action: 'acquire', duration_ms: 60000 }, run('s1'))
      assert.equal((await request('GET')).json.status.desktop.foreground.sessionId, 's1')
      // No normal agent/turn-stopping callback occurs in the native abort/error path.
      emit('session/event', { id: 's1' }, { type: 'turn/end', data: { reason: { kind } } })
      assert.equal((await request('GET')).json.status.desktop.foreground, null, kind)
    }
    await resource.execute({ action: 'acquire' }, run('s2'))
    emit('session/event', { id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    const owner = (await request('GET')).json.status.desktop.foreground
    assert.equal(owner.sessionId, 's2')
    await resource.execute({ action: 'release', generation: owner.generation }, run('s2'))
  }
)

test(
  'foreground panel release pauses only its exact owner and releases that owners browser',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const closed: string[] = [],
      original = BrowserSessions.prototype.close
    BrowserSessions.prototype.close = async function (owner: string) {
      closed.push(owner)
      return original.call(this, owner)
    }
    t.after(() => {
      BrowserSessions.prototype.close = original
    })
    const { tools, request } = hostFixture(t)
    await request('POST', { action: 'settings', revision: 0, desktop: true, desktopForeground: true })
    const run = (id: string) => ({
      agent: { session: { id, header: { id } } },
      signal: new AbortController().signal
    })
    const tool = tools.get('computer_desktop_resource')
    await tool.execute({ action: 'acquire' }, run('owner-a'))
    const current = (await request('GET')).json.status.desktop.foreground
    assert.equal(current.sessionId, 'owner-a')
    assert.equal(
      (
        await request('POST', {
          action: 'release-foreground',
          owner: 'owner-a',
          generation: current.generation
        })
      ).status,
      200
    )
    assert.deepEqual(closed, ['owner-a'])
    await assert.rejects(tool.execute({ action: 'status' }, run('owner-a')), /暂停/)
    await tool.execute({ action: 'acquire' }, run('s1'))
    const next = (await request('GET')).json.status.desktop.foreground
    assert.equal(
      (
        await request('POST', {
          action: 'release-foreground',
          owner: 'owner-a',
          generation: current.generation
        })
      ).status,
      400
    )
    assert.equal((await request('GET')).json.status.desktop.foreground.generation, next.generation)
    assert.deepEqual(closed, ['owner-a'])
    await tool.execute({ action: 'release', generation: next.generation }, run('s1'))
  }
)

test(
  'tools and guidance appear only after the user enables them, on Windows',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { tools, sections, request } = hostFixture(t)
    assert.equal(tools.size, 0)
    assert.equal(sections[0].text(), '')
    let view = (await request('GET')).json
    assert.equal(view.settings.desktop, false)
    view = (await request('POST', { action: 'settings', revision: 0, desktop: true })).json
    assert.ok(tools.has('computer_click') && tools.has('computer_confirm') && !tools.has('browser_navigate'))
    assert.match(sections[0].text(), /computer_\*/)
    view = (
      await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'isolated' })
    ).json
    assert.ok(tools.has('browser_snapshot') && !tools.has('browser_evaluate'))
    for (const definition of tools.values()) {
      assertSupportedJsonSchema(definition.parameters)
      assert.notEqual(jsonSchemaToTs(definition.parameters), 'unknown', definition.name)
    }
    const run = {
      agent: { session: { id: 's1', header: { id: 's1' } } },
      signal: new AbortController().signal
    }
    await assert.rejects(
      tools
        .get('computer_bounded_input')
        .execute({ pid: 1, window_id: 2, duration_ms: 10001, delivery_mode: 'foreground' }, run),
      /maximum=10000/
    )
    await assert.rejects(
      tools.get('computer_confirm').execute({ action: 'x'.repeat(301), category: 'send' }, run),
      /maxLength=300/
    )
    await request('POST', {
      action: 'settings',
      revision: view.settings.revision,
      desktop: false,
      browser: 'off'
    })
    assert.equal(tools.size, 0)
    assert.equal(sections[0].text(), '')
  }
)

test(
  'panel actions cannot authorize identities the session never observed, and pause blocks tools',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { tools, request } = hostFixture(t)
    const enabled = (await request('POST', { action: 'settings', revision: 0, desktop: true })).json
    const forged = await request('POST', {
      action: 'always-allow-app',
      revision: enabled.settings.revision,
      key: 'cmd.exe',
      label: 'cmd'
    })
    assert.equal(forged.status, 400)
    assert.equal((await request('POST', { action: 'nope' })).status, 400)
    await request('POST', { action: 'pause' })
    const agent = { session: { id: 's1', header: { id: 's1' } } }
    await assert.rejects(
      tools
        .get('computer_list_windows')
        .execute({}, { agent, signal: new AbortController().signal, name: 'computer_list_windows' }),
      /暂停/
    )
    const log = (await request('GET')).json.session.log
    assert.equal(log[0].outcome, 'denied')
    await request('POST', { action: 'resume' })
    assert.equal((await request('GET')).json.session.paused, false)
  }
)

test(
  'the confirmation tool proceeds only on an explicit one-time grant',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { tools, request } = hostFixture(t)
    await request('POST', { action: 'settings', revision: 0, desktop: true })
    const confirm = tools.get('computer_confirm')
    const agent = { session: { id: 's1', header: { id: 's1' } } }
    const run = { agent, signal: new AbortController().signal, name: 'computer_confirm', callId: 'c1' }
    // No approval service is mounted in this host: the request fails closed.
    await assert.rejects(
      confirm.execute({ action: '发送邮件', category: 'send' }, run),
      /未收到本次操作的有效确认/
    )
    const log = (await request('GET')).json.session.log
    assert.equal(log[0].outcome, 'rejected')
  }
)

// Whether a real driver or browser could start if a call got past its checks; tests that let a
// call through after a grant run only where neither can.
const resolvable = (specifier: string): boolean => {
  try {
    import.meta.resolve(specifier)
    return true
  } catch {
    return false
  }
}
const noRealDrivers = !resolvable('@playwright/mcp/package.json') && !resolvable('@trycua/cua-driver')
const agentRun = (name: string, callId: string) => ({
  agent: { session: { id: 's1', header: { id: 's1' } } },
  signal: new AbortController().signal,
  name,
  callId
})

test(
  'full-access ordinary browsing skips approval without leaving grants after downgrade',
  { skip: process.platform !== 'win32' || !noRealDrivers },
  async (t) => {
    let policy = 'never',
      sandbox = 'danger-full-access'
    const approval = Object.assign(fakeApproval(), { effectivePolicy: () => policy })
    const permissionPresets = { current: () => sandbox, resolve: () => ({ sandbox, approval: policy }) }
    const { tools, request } = hostFixture(t, { approval, permissionPresets })
    await request('POST', { action: 'settings', revision: 0, browser: 'profile' })
    const navigate = tools.get('browser_navigate')
    await assert.rejects(
      navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'full')),
      /@playwright\/mcp/
    )
    assert.equal(approval.pending.length, 0)
    let view = (await request('GET')).json
    assert.equal(view.session.policy, 'full')
    assert.deepEqual(view.session.sites, [])
    assert.deepEqual(view.session.observedSites, ['localhost'])
    policy = 'ask'
    sandbox = 'workspace-write'
    const waiting = navigate.execute(
      { url: 'http://localhost:8123/' },
      agentRun('browser_navigate', 'downgraded')
    )
    await until(() => approval.pending.length === 1)
    approval.pending[0].answer('rejected')
    await assert.rejects(waiting, /用户没有允许/)
    assert.deepEqual((await request('GET')).json.session.sites, [])
    policy = 'never'
    sandbox = 'danger-full-access'
    await assert.rejects(
      tools
        .get('computer_confirm')
        .execute({ action: '发送消息', category: 'send' }, agentRun('computer_confirm', 'sensitive')),
      /单独确认/
    )
    assert.equal(approval.pending.length, 1)
    await request('POST', { action: 'pause' })
    await assert.rejects(
      navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'paused')),
      /暂停/
    )
    view = (await request('GET')).json
    await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'off' })
    await request('POST', { action: 'resume' })
    await assert.rejects(
      navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'disabled')),
      /关闭/
    )
  }
)

test(
  'a first refused site can be allowed in the panel without a prior successful grant',
  { skip: process.platform !== 'win32' || !noRealDrivers },
  async (t) => {
    const approval = Object.assign(fakeApproval(), { effectivePolicy: () => 'never' })
    const permissionPresets = { current: () => 'custom' }
    const { tools, request } = hostFixture(t, { approval, permissionPresets })
    let view = (await request('POST', { action: 'settings', revision: 0, browser: 'profile' })).json
    const navigate = tools.get('browser_navigate')
    await assert.rejects(
      navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'first')),
      /应用与网站授权/
    )
    assert.equal(approval.pending.length, 0)
    view = (await request('GET')).json
    assert.deepEqual(view.session.observedSites, ['localhost'])
    assert.deepEqual(view.session.sites, [])
    await request('POST', { action: 'pause' })
    for (const action of ['allow-site', 'always-allow-site'])
      assert.equal(
        (await request('POST', { action, site: 'localhost', revision: view.settings.revision })).status,
        400
      )
    view = (await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'off' }))
      .json
    await request('POST', { action: 'resume' })
    assert.equal((await request('POST', { action: 'allow-site', site: 'localhost' })).status, 400)
    view = (
      await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'profile' })
    ).json
    assert.equal(
      (
        await request('POST', {
          action: 'always-allow-site',
          site: 'not-observed.example',
          revision: view.settings.revision
        })
      ).status,
      400
    )
    assert.equal((await request('POST', { action: 'allow-site', site: 'localhost' })).status, 200)
    await assert.rejects(
      navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'allowed')),
      /@playwright\/mcp/
    )
    view = (
      await request('POST', {
        action: 'always-allow-site',
        site: 'localhost',
        revision: view.settings.revision
      })
    ).json
    assert.deepEqual(view.settings.alwaysAllowSites, ['localhost'])
    await request('POST', { action: 'forget-site', site: 'localhost', revision: view.settings.revision })
    await assert.rejects(
      navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'revoked')),
      /尚未授权/
    )
  }
)

test(
  'delivery-mode changes cancel a pending launch grant and a late approval cannot restore it',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const approval = fakeApproval(false),
      { tools, request } = hostFixture(t, { approval })
    let view = (
      await request('POST', { action: 'settings', revision: 0, desktop: true, desktopForeground: true })
    ).json
    const launch = tools.get('computer_launch_app')
    const first = launch.execute({ name: 'Notepad' }, agentRun('computer_launch_app', 'mode-1'))
    await until(() => approval.pending.length === 1)
    assert.match(approval.pending[0].req.displayReason.zh, /前台/)
    view = (
      await request('POST', {
        action: 'settings',
        revision: view.settings.revision,
        desktopForeground: false
      })
    ).json
    approval.pending[0].answer('allowed-once') // A late answer cannot revive the cancelled call.
    await assert.rejects(first, /桌面操作模式已更改/)
    assert.equal((await request('GET')).json.status.driverLoaded, false)
    view = (
      await request('POST', { action: 'settings', revision: view.settings.revision, desktopForeground: true })
    ).json
    const next = launch.execute({ name: 'Notepad' }, agentRun('computer_launch_app', 'mode-2'))
    await until(() => approval.pending.length === 2)
    assert.match(
      approval.pending[1].req.displayReason.zh,
      /前台/,
      'a new launch must request a fresh session-window grant'
    )
    approval.pending[1].answer('rejected')
    await assert.rejects(next, /没有允许/)
    assert.equal((await request('GET')).json.status.driverLoaded, false)
  }
)

for (const [variant, honorsSignal] of [
  ['the host cancels the card', true],
  ['a late allow on the stale card', false]
] as const)
  test(
    `pausing during a pending confirmation stops the call, starts nothing and asks again after resume (${variant})`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const approval = fakeApproval(honorsSignal)
      const { tools, request } = hostFixture(t, { approval })
      await request('POST', { action: 'settings', revision: 0, desktop: true, desktopForeground: true })
      const launch = tools.get('computer_launch_app')
      const first = launch.execute({ name: 'Notepad' }, agentRun('computer_launch_app', 'c1'))
      await until(() => approval.pending.length === 1)
      assert.ok(!approval.pending[0].req.signal.aborted)
      await request('POST', { action: 'pause' })
      if (honorsSignal) assert.ok(approval.pending[0].req.signal.aborted)
      else approval.pending[0].answer('allowed-once')
      await assert.rejects(first, /用户已停止电脑操作/)
      let view = (await request('GET')).json
      assert.equal(view.session.paused, true)
      assert.equal(view.session.log[0].outcome, 'denied')
      await request('POST', { action: 'resume' })
      // No grant survived the stopped request: the next launch asks again.
      const second = launch.execute({ name: 'Notepad' }, agentRun('computer_launch_app', 'c2'))
      await until(() => approval.pending.length === 2)
      approval.pending[1].answer('rejected')
      await assert.rejects(second, /没有允许/)
      view = (await request('GET')).json
      assert.equal(view.status.driverLoaded, false)
    }
  )

for (const [variant, honorsSignal] of [
  ['the host cancels the card', true],
  ['a late allow on the stale card', false]
] as const)
  test(
    `turning browser use off ends a call waiting for site approval and the old card cannot start a browser (${variant})`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const approval = fakeApproval(honorsSignal)
      const { tools, request } = hostFixture(t, { approval })
      let view = (await request('POST', { action: 'settings', revision: 0, browser: 'profile' })).json
      const navigate = tools.get('browser_navigate')
      const pending = navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'c1'))
      await until(() => approval.pending.length === 1)
      view = (await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'off' }))
        .json
      assert.equal(view.settings.browser, 'off')
      assert.ok(!tools.has('browser_navigate'))
      if (!honorsSignal) approval.pending[0].answer('allowed-once')
      await assert.rejects(pending, /浏览器操作已在「电脑操作」面板关闭/)
      view = (await request('GET')).json
      assert.equal(view.settings.browser, 'off')
      assert.equal(view.status.browserOpen, false)
      assert.deepEqual(view.session.sites, [])
      assert.equal(view.session.log[0].outcome, 'denied')
      // A call the host dispatched before unregistering the tool is refused before it asks.
      await assert.rejects(
        navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'c2')),
        /关闭/
      )
      assert.equal(approval.pending.length, 1)
    }
  )

test(
  'changing the browser mode stops pending site approvals and ends grants made for the old browser',
  { skip: process.platform !== 'win32' || !noRealDrivers },
  async (t) => {
    const approval = fakeApproval()
    const { tools, request } = hostFixture(t, { approval })
    let view = (await request('POST', { action: 'settings', revision: 0, browser: 'profile' })).json
    const navigate = tools.get('browser_navigate')
    // Granted in the PX profile; the browser itself cannot start in this test environment.
    const granted = navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'c1'))
    await until(() => approval.pending.length === 1)
    approval.pending[0].answer('allowed-once')
    await assert.rejects(granted, /@playwright\/mcp/)
    assert.deepEqual((await request('GET')).json.session.sites, ['localhost'])
    const waiting = navigate.execute({ url: 'http://127.0.0.1:8123/' }, agentRun('browser_navigate', 'c2'))
    await until(() => approval.pending.length === 2)
    view = (
      await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'extension' })
    ).json
    await assert.rejects(waiting, /浏览器模式已在「电脑操作」面板更改/)
    // The grant named the PX profile; the user's Edge asks again.
    assert.deepEqual(view.session.sites, [])
    const again = tools
      .get('browser_navigate')
      .execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'c3'))
    await until(() => approval.pending.length === 3)
    assert.match(approval.pending[2].req.displayReason.zh, /你的 Edge/)
    approval.pending[2].answer('rejected')
    await assert.rejects(again, /没有允许/)
  }
)

test(
  'turning desktop use off stops a pending launch confirmation and ends the session app grants',
  { skip: process.platform !== 'win32' || !noRealDrivers },
  async (t) => {
    const approval = fakeApproval()
    const { tools, request } = hostFixture(t, { approval })
    let view = (
      await request('POST', { action: 'settings', revision: 0, desktop: true, desktopForeground: true })
    ).json
    // Granted, then the driver itself cannot load in this test environment.
    const granted = tools
      .get('computer_launch_app')
      .execute({ name: 'Notepad' }, agentRun('computer_launch_app', 'c1'))
    await until(() => approval.pending.length === 1)
    approval.pending[0].answer('allowed-once')
    await assert.rejects(granted, /Cua Driver/)
    const waiting = tools
      .get('computer_launch_app')
      .execute({ name: 'Paint' }, agentRun('computer_launch_app', 'c2'))
    await until(() => approval.pending.length === 2)
    view = (await request('POST', { action: 'settings', revision: view.settings.revision, desktop: false }))
      .json
    await assert.rejects(waiting, /桌面应用操作已在「电脑操作」面板关闭/)
    assert.equal(tools.size, 0)
    await request('POST', { action: 'settings', revision: view.settings.revision, desktop: true })
    // The earlier launch grant ended with the switch: the same app asks again.
    const again = tools
      .get('computer_launch_app')
      .execute({ name: 'Notepad' }, agentRun('computer_launch_app', 'c3'))
    await until(() => approval.pending.length === 3)
    approval.pending[2].answer('rejected')
    await assert.rejects(again, /没有允许/)
  }
)

test('browser output cleanup never throws and sweeps only folders of exited hosts', (t) => {
  const parent = temp(t, 'px-computer-sweep-')
  for (const name of ['111', '222', 'notes']) mkdirSync(join(parent, name, 'inner'), { recursive: true })
  sweepOutput(parent, (pid) => pid === 222)
  assert.deepEqual(readdirSync(parent).sort(), ['222', 'notes'])
  assert.doesNotThrow(() => removeQuietly(join(parent, 'missing', 'deeper')))
  assert.doesNotThrow(() => sweepOutput(join(parent, 'absent'), () => false))
})

test('signed-in browsing re-probes the page after actions that do not report where they landed', () => {
  const list =
    '### Result\n- 0: (current) [Inbox [3]](https://mail.example.com/u/0)\n- 1: [Docs](https://docs.example.com/)'
  assert.equal(currentTabUrl(list), 'https://mail.example.com/u/0')
  assert.equal(currentTabUrl('### Result\n- 0: [A](https://a.example/)'), undefined)
  const redacted = redactTabTitles(list, (site) => site === 'docs.example.com')
  assert.ok(!redacted.includes('Inbox'))
  assert.ok(redacted.includes('[（未获准的网站）](https://mail.example.com/…)'))
  assert.ok(!redacted.includes('/u/0'))
  assert.ok(redacted.includes('[Docs](https://docs.example.com/)'))
  for (const name of [
    'browser_find',
    'browser_console_messages',
    'browser_take_screenshot',
    'browser_snapshot'
  ])
    assert.ok(keepsPage(name, {}), name)
  assert.ok(keepsPage('browser_tabs', { action: 'list' }))
  for (const name of ['browser_type', 'browser_press_key', 'browser_handle_dialog', 'browser_select_option'])
    assert.ok(!keepsPage(name, {}), name)
  assert.ok(!keepsPage('browser_tabs', { action: 'select', index: 1 }))
})
