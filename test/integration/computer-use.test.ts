import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { BrowserUseRegistry } from '@deepseek-ai/dsh-browser-use'
import { assertSupportedJsonSchema, ToolRuntime } from '@deepseek-ai/dsh-tools'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { jsonSchemaToTs } from '@deepseek-ai/dsh-tool-registry-ptc'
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
  BROWSER_TOOLS,
  BrowserSessions,
  browserArgs,
  checkBrowserArgs,
  childEnv,
  removeQuietly,
  shapeBrowserText,
  sweepOutput,
  targetSite
} from '../../packages/dsh-px-computer/src/browser'
import { McpStdioClient } from '../../packages/dsh-px-computer/src/mcp-stdio'
import { SettingsStore } from '../../packages/dsh-px-computer/src/settings'
import { ComputerUseRefusal, SessionStates } from '../../packages/dsh-px-computer/src/runtime'
import { CuaHandleTracker, installCuaGuard } from '../../packages/dsh-px-computer/src/cua-guard'
import { createToolRuntime } from '../../packages/dsh-px-computer/src/computer-tool-runtime'
import { apply } from '../../packages/dsh-px-computer/src/index'
import { accessPolicy } from '../../packages/dsh-px-computer/src/authorization'

function temp(t: any, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep))
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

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

test('hard deny list covers terminals, security, credentials, remote control, DSH, and official CUA helpers', () => {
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
    'dsh-cua-windows.exe',
    'dsh-cua-animator.exe',
    'dsh-app-cast-helper.exe',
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

test('CuaHandleTracker enforces bounded LRU capacity (512) and monotonic denial', () => {
  const tracker = new CuaHandleTracker(3)
  tracker.record('s1', 'h1', { appName: 'notepad.exe', title: 'a.txt' })
  tracker.record('s1', 'h2', { appName: 'calc.exe', title: 'Calculator' })
  tracker.record('s1', 'h3', { appName: 'mspaint.exe', title: 'Paint' })
  // Access h1 so h2 becomes oldest
  assert.equal(tracker.get('s1', 'h1')?.appName, 'notepad.exe')
  tracker.record('s1', 'h4', { appName: 'ApplicationFrameHost.exe', title: 'Windows 安全中心' })
  assert.equal(tracker.get('s1', 'h2'), undefined)
  assert.ok(tracker.get('s1', 'h4')?.deniedReason)
  // Monotonic: updating a denied handle with a benign title cannot clear deniedReason
  tracker.record('s1', 'h4', { appName: 'ApplicationFrameHost.exe', title: '计算器' })
  assert.ok(tracker.get('s1', 'h4')?.deniedReason)
  assert.deepEqual(tracker.counts(), { tracked: 3, blocked: 1 })
  tracker.forgetSession('s1')
  assert.deepEqual(tracker.counts(), { tracked: 0, blocked: 0 })
})

test('PX CUA Guard enforces switch, audience, blacklist, untrusted launch confirmation, keys, and post-execute handle blocking across direct & nested calls', async (t) => {
  const dir = temp(t, 'px-cua-guard-')
  const settings = new SettingsStore(join(dir, 'settings.json'))
  const states = new SessionStates()
  const observedAgents = new Map<string, any>()
  const approval = Object.assign(fakeApproval(), { effectivePolicy: () => 'ask' })
  const channelBindings: Record<string, any> = {
    'sess-personal': { binding: { roleId: 'role-a' }, role: { id: 'role-a', name: 'A' } },
    'sess-public': {
      binding: {
        roleId: 'role-a',
        channel: {
          provider: 'qq',
          accountId: 'acc',
          conversationId: 'group:1',
          access: 'public',
          publicInstructions: ''
        }
      }
    },
    'sess-mail': {
      binding: {
        roleId: 'role-a',
        channel: {
          provider: 'role-mail',
          accountId: 'local',
          conversationId: 'mail:1',
          access: 'owner',
          publicInstructions: ''
        }
      }
    }
  }
  let roleToolDeny: string | undefined
  const hostServices: Record<string, unknown> = {
    approval,
    pxMemoryChannels: { inspect: (id: string) => channelBindings[id] },
    pxAudiencePolicies: {
      check: (_exec: unknown, binding: { channel: { provider: string } }) =>
        binding.channel.provider === 'qq' ? '公共群聊会话禁止操作本机桌面' : undefined
    },
    pxRoleResources: {
      tool: (_agent: unknown, _name: string) => roleToolDeny
    }
  }

  const root = new Context()
  root.provide('systemPrompt', { tools: () => () => {} })
  const runtime = root.plugin(ToolRuntime)
  const native = root.plugin(nativeToolRegistry)
  await runtime.await()
  await native.await()
  const dispatched: Array<{ name: string; args: any }> = []
  let cuaResponder: (args: any) => unknown = () => ({ ok: true })

  let completed!: () => void
  let failed!: (err: unknown) => void
  const done = new Promise<void>((res, rej) => {
    completed = res
    failed = rej
  })

  const mounted = root.inject(['tools'], (host: any) => {
    const run = async () => {
      const fakeCtx: any = {
        get: (k: string) => hostServices[k],
        on: host.on.bind(host),
        inject: host.inject.bind(host),
        effect: host.effect.bind(host)
      }
      const { askOrRefuse } = createToolRuntime({
        pluginName: 'dsh-px-computer',
        ctx: fakeCtx,
        settings,
        states,
        observedAgents,
        available: () => true
      })
      const guard = installCuaGuard(host, {
        ctx: fakeCtx,
        settings,
        states,
        observedAgents,
        askOrRefuse,
        env: {
          USERPROFILE: 'D:\\Profile',
          LOCALAPPDATA: 'D:\\Profile\\AppData\\Local',
          SystemRoot: 'C:\\Windows',
          ProgramFiles: 'C:\\Program Files',
          TEMP: 'D:\\Profile\\AppData\\Local\\Temp'
        }
      })

      const offCua = host.tools.register({
        name: 'cua',
        description: 'Official CUA tool',
        parameters: {
          type: 'object',
          properties: { method: { type: 'string' }, params: { type: 'object' } }
        },
        output: {
          schema: {},
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        async execute(args: any) {
          dispatched.push({ name: 'cua', args })
          return cuaResponder(args)
        }
      })
      const offRunCode = host.tools.register({
        name: 'cua_run_code',
        description: 'Official CUA program runner',
        parameters: { type: 'object', properties: { nested: { type: 'object' } } },
        output: {
          schema: {},
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        async execute(args: any, exec: any) {
          dispatched.push({ name: 'cua_run_code', args })
          if (args.nested) {
            const batch = await host.tools.execute({
              calls: [
                {
                  type: 'tool-call',
                  id: `${exec.callId}:nested`,
                  name: 'cua',
                  arguments: JSON.stringify(args.nested)
                }
              ],
              agent: exec.agent,
              signal: exec.signal
            })
            const inner = batch.results[0].result
            return { innerError: inner.isError, message: inner.isError ? inner.error.message : 'ok' }
          }
          return { ok: true }
        }
      })

      try {
        const makeAgent = (id: string) => ({ session: { id, header: { id } } })
        const invoke = async (sessionId: string, name: string, args: unknown) => {
          const batch = await host.tools.execute({
            calls: [
              {
                type: 'tool-call',
                id: `call-${Math.random()}`,
                name,
                arguments: JSON.stringify(args)
              }
            ],
            agent: makeAgent(sessionId),
            signal: new AbortController().signal
          })
          return batch.results[0].result
        }

        // 1. Hard blacklist on getApp & findApps (direct + nested inside cua_run_code)
        for (const selector of [
          'cmd.exe',
          'WindowsTerminal',
          'dsh-cua-windows.exe',
          'dsh-cua-animator.exe',
          'dsh-app-cast-helper.exe',
          'D:\\tools\\run.ps1',
          'KeePassXC.exe',
          'Windows 安全中心'
        ]) {
          const res = await invoke('sess-personal', 'cua', { method: 'getApp', params: { selector } })
          assert.equal(res.isError, true, `getApp should deny ${selector}`)
        }
        const findDenied = await invoke('sess-personal', 'cua', {
          method: 'findApps',
          params: { query: 'powershell.exe' }
        })
        assert.equal(findDenied.isError, true)
        const nestedDenied = await invoke('sess-personal', 'cua_run_code', {
          nested: { method: 'getApp', params: { selector: 'cmd.exe' } }
        })
        assert.equal(nestedDenied.isError, false)
        assert.equal(nestedDenied.value.innerError, true)
        assert.equal(dispatched.filter((d) => d.name === 'cua').length, 0)

        // 2. Denied keys (pressKey, sendKeyEvent, keyPress, toggleKey, click win modifier)
        for (const call of [
          { method: 'pressKey', params: { appHandle: 'h-ok', key: 'r', modifiers: ['win'] } },
          { method: 'sendKeyEvent', params: { appHandle: 'h-ok', key: 'Super_L', direction: 'down' } },
          { method: 'keyPress', params: { appHandle: 'h-ok', keys: ['ctrl', 'alt', 'delete'] } },
          { method: 'toggleKey', params: { appHandle: 'h-ok', key: 'meta' } },
          { method: 'click', params: { appHandle: 'h-ok', x: 1, y: 1, modifiers: ['win'] } }
        ]) {
          const res = await invoke('sess-personal', 'cua', call)
          assert.equal(res.isError, true, `should deny key call ${JSON.stringify(call)}`)
        }
        const okKey = await invoke('sess-personal', 'cua', {
          method: 'pressKey',
          params: { appHandle: 'h-ok', key: 's', modifiers: ['ctrl'] }
        })
        assert.equal(okKey.isError, false)

        // 3. Untrusted launch confirmation in tools/pre-execute (reject vs allow-once)
        const dlPath = 'D:\\Profile\\Downloads\\tool.exe'
        cuaResponder = () => ({ appHandle: 'h-dl', name: 'tool.exe', running: true })
        const pendingReject = invoke('sess-personal', 'cua', {
          method: 'getApp',
          params: { selector: dlPath }
        })
        await until(() => approval.pending.length === 1)
        assert.match(approval.pending[0].req.displayReason.zh, /运行新下载的程序/)
        approval.pending[0].answer('rejected')
        const rejectedRes = await pendingReject
        assert.equal(rejectedRes.isError, true)

        const pendingAllow = invoke('sess-personal', 'cua', {
          method: 'getApp',
          params: { selector: dlPath }
        })
        await until(() => approval.pending.length === 2)
        approval.pending[1].answer('allowed-once')
        const allowedRes = await pendingAllow
        assert.equal(allowedRes.isError, false)
        assert.equal(allowedRes.value.appHandle, 'h-dl')

        // 4. Post-execute blocking: UWP ApplicationFrameHost revealing Windows Security in listWindows
        cuaResponder = () => ({ appHandle: 'h-uwp', name: 'ApplicationFrameHost.exe', running: true })
        const uwpApp = await invoke('sess-personal', 'cua', {
          method: 'getApp',
          params: { selector: 'ApplicationFrameHost.exe' }
        })
        assert.equal(uwpApp.isError, false)

        cuaResponder = () => [
          {
            windowId: 'w1',
            appName: 'ApplicationFrameHost.exe',
            title: 'Windows 安全中心',
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            isOnScreen: true,
            onCurrentSpace: true
          }
        ]
        const uwpWindows = await invoke('sess-personal', 'cua', {
          method: 'listWindows',
          params: { appHandle: 'h-uwp' }
        })
        assert.equal(uwpWindows.isError, true)
        assert.match(uwpWindows.error.message, /身份验证与安全软件/)

        // Subsequent direct and nested calls on the now-denied appHandle are hard-denied before dispatch!
        const beforeCount = dispatched.filter((d) => d.name === 'cua').length
        const afterClick = await invoke('sess-personal', 'cua', {
          method: 'click',
          params: { appHandle: 'h-uwp', x: 10, y: 10 }
        })
        assert.equal(afterClick.isError, true)
        assert.match(afterClick.error.message, /受保护的应用或窗口/)
        const nestedAfterClick = await invoke('sess-personal', 'cua_run_code', {
          nested: { method: 'getState', params: { appHandle: 'h-uwp' } }
        })
        assert.equal(nestedAfterClick.value.innerError, true)
        assert.equal(dispatched.filter((d) => d.name === 'cua').length, beforeCount)

        // 5. Post-execute blocking: Explorer Program Manager in getState & DSH-PX in getApp
        cuaResponder = () => ({
          appHandle: 'h-shell',
          windowId: 'w-shell',
          snapshotId: 'snap1',
          tree: '',
          windows: [
            {
              windowId: 'w-shell',
              appName: 'explorer.exe',
              title: 'Program Manager',
              bounds: { x: 0, y: 0, width: 1920, height: 1080 },
              isOnScreen: true,
              onCurrentSpace: true
            }
          ],
          truncated: false
        })
        const shellState = await invoke('sess-personal', 'cua', {
          method: 'getState',
          params: { appHandle: 'h-shell' }
        })
        assert.equal(shellState.isError, true)
        assert.match(shellState.error.message, /任务栏与桌面/)
        assert.equal(
          (
            await invoke('sess-personal', 'cua', {
              method: 'click',
              params: { appHandle: 'h-shell', x: 1, y: 1 }
            })
          ).isError,
          true
        )

        cuaResponder = () => ({ appHandle: 'h-dsh', name: 'DSH-PX Desktop.exe', running: true })
        const dshApp = await invoke('sess-personal', 'cua', {
          method: 'getApp',
          params: { selector: 'opaque-id-99' }
        })
        assert.equal(dshApp.isError, true)
        assert.equal(
          (await invoke('sess-personal', 'cua', { method: 'activate', params: { appHandle: 'h-dsh' } }))
            .isError,
          true
        )

        // 6. Post-execute filtering for listApps & blocking for findApps returning only denied apps
        cuaResponder = () => [
          { id: 'notepad.exe', identity: 'notepad.exe', displayName: 'Notepad', isRunning: true },
          { id: 'cmd.exe', identity: 'cmd.exe', displayName: 'Command Prompt', isRunning: true },
          { id: 'dsh-cua-windows.exe', identity: null, displayName: 'dsh-cua-windows.exe', isRunning: true }
        ]
        const listedApps = await invoke('sess-personal', 'cua', { method: 'listApps', params: {} })
        assert.equal(listedApps.isError, false)
        assert.deepEqual(
          listedApps.value.map((a: any) => a.id),
          ['notepad.exe']
        )

        cuaResponder = () => [
          { id: 'dsh-cua-animator.exe', identity: null, displayName: 'Animator', isRunning: true }
        ]
        const foundOnlyDenied = await invoke('sess-personal', 'cua', {
          method: 'findApps',
          params: { query: 'animator' }
        })
        assert.equal(foundOnlyDenied.isError, true)

        // 7. External public channel, role-mail, and role resources deny both cua and cua_run_code
        const pubRes = await invoke('sess-public', 'cua', { method: 'listApps', params: {} })
        assert.equal(pubRes.isError, true)
        assert.match(pubRes.error.message, /公共群聊会话禁止操作本机桌面/)
        const pubCode = await invoke('sess-public', 'cua_run_code', {})
        assert.equal(pubCode.isError, true)
        const mailRes = await invoke('sess-mail', 'cua_run_code', {})
        assert.equal(mailRes.isError, true)

        roleToolDeny = '角色未获准使用 cua'
        const roleRes = await invoke('sess-personal', 'cua', { method: 'listApps', params: {} })
        assert.equal(roleRes.isError, true)
        assert.match(roleRes.error.message, /未获准/)
        roleToolDeny = undefined

        // 8. Pause and desktop=false deny both cua and cua_run_code
        states.pause('sess-personal')
        assert.equal((await invoke('sess-personal', 'cua', { method: 'listApps', params: {} })).isError, true)
        assert.equal((await invoke('sess-personal', 'cua_run_code', {})).isError, true)
        states.resume('sess-personal')

        settings.change(settings.read().revision, (s) => {
          s.desktop = false
        })
        assert.equal((await invoke('sess-personal', 'cua', { method: 'listApps', params: {} })).isError, true)
        assert.equal((await invoke('sess-personal', 'cua_run_code', {})).isError, true)
      } finally {
        offCua()
        offRunCode()
        guard.dispose()
      }
    }
    void run().then(completed, failed)
  })

  try {
    await done
  } finally {
    await mounted.dispose()
    await native.dispose()
    await runtime.dispose()
  }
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

test('settings default desktop ON, preserve existing desktop=false, reject stale edits, and fail closed on corruption', (t) => {
  const dir = temp(t, 'px-computer-settings-')
  const file = join(dir, 'settings.json')
  const store = new SettingsStore(file)
  assert.equal(store.read().desktop, true)
  assert.equal(store.read().browser, 'off')
  const next = store.change(0, (s) => {
    s.desktop = false
    s.browser = 'isolated'
  })
  assert.equal(next.revision, 1)
  assert.throws(() => store.change(0, () => {}), /其他窗口/)
  assert.throws(() => store.change(1, (s) => ((s as any).browser = 'cdp')), /无效/)
  const reloaded = new SettingsStore(file).read()
  assert.equal(reloaded.desktop, false)
  assert.equal(reloaded.browser, 'isolated')
  writeFileSync(file, '{broken')
  assert.equal(new SettingsStore(file).read().desktop, false)
  assert.equal(new SettingsStore(file).read().browser, 'off')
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

function hostFixture(t: any, services: Record<string, unknown> = {}) {
  const dir = temp(t, 'px-computer-host-'),
    old = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  })
  const tools = new Map<string, any>(),
    guards: any[] = [],
    sections: any[] = [],
    events = new Map<string, Array<(...args: any[]) => unknown>>(),
    cleanups: Array<() => unknown> = []
  let handler: any
  const host: any = {
    on: (name: string, listener: (...args: any[]) => unknown) => {
      events.set(name, [...(events.get(name) ?? []), listener])
      return () =>
        events.set(
          name,
          (events.get(name) ?? []).filter((fn) => fn !== listener)
        )
    },
    effect: (fn: any) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    get: (name: string) => services[name],
    browserUse: services.browserUse,
    connection: { requestRejection: () => undefined },
    webServer: { register: (route: any) => ((handler = route.handler), () => {}) },
    systemPrompt: { section: (s: any) => (sections.push(s), () => {}) },
    tools: {
      register: (definition: any) => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      guard: (fn: any) => {
        guards.push(fn)
        return () => {
          const i = guards.indexOf(fn)
          if (i >= 0) guards.splice(i, 1)
        }
      }
    },
    inject: (names: string[], cb: any) => {
      if (names.includes('browserUse') && !services.browserUse) return
      return cb(host)
    }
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
    guards,
    sections,
    events,
    request,
    dispose: async () => {
      for (const fn of cleanups.splice(0).reverse()) await fn()
    }
  }
}

test(
  'plugin defaults desktop CUA ON, exposes confirm/browser/instance/role_vm tools cleanly, and omits retired desktop tools',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { tools, guards, sections, request, dispose } = hostFixture(t)
    t.after(() => dispose())
    let view = (await request('GET')).json
    assert.equal(view.settings.desktop, true)
    assert.equal(view.status.cuaGuardActive, true)
    assert.equal(guards.length, 1)
    assert.ok(tools.has('computer_confirm'))
    assert.ok(!tools.has('computer_click'))
    assert.ok(!tools.has('computer_desktop_resource'))
    assert.ok(!tools.has('browser_navigate'))
    assert.ok(!tools.has('computer_list_instances'))
    assert.match(sections[0].text(), /官方 Windows CUA/)

    view = (
      await request('POST', {
        action: 'settings',
        revision: view.settings.revision,
        browser: 'isolated',
        independentInstances: true,
        roleVm: true
      })
    ).json
    assert.ok(tools.has('browser_snapshot') && !tools.has('browser_evaluate'))
    assert.ok(tools.has('computer_browser_resource'))
    assert.ok(tools.has('computer_list_instances'))
    assert.ok(tools.has('computer_instance_input'))
    assert.ok(tools.has('role_vm'))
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
        .get('computer_instance_input')
        .execute({ instance: 'id', frame_id: 'f', duration_ms: 10001 }, run),
      /maximum=10000/
    )
    await assert.rejects(
      tools.get('computer_confirm').execute({ action: 'x'.repeat(301), category: 'send' }, run),
      /maxLength=300/
    )

    // Turning desktop off while keeping independentInstances ON keeps INSTANCE_TOOLS registered.
    view = (
      await request('POST', {
        action: 'settings',
        revision: view.settings.revision,
        desktop: false,
        browser: 'off',
        roleVm: false
      })
    ).json
    assert.ok(!tools.has('browser_snapshot'))
    assert.ok(!tools.has('role_vm'))
    assert.ok(tools.has('computer_list_instances'))
    assert.ok(tools.has('computer_confirm'))

    // Turning everything off removes all tools and clears guidance.
    await request('POST', {
      action: 'settings',
      revision: view.settings.revision,
      independentInstances: false
    })
    assert.equal(tools.size, 0)
    assert.equal(sections[0].text(), '')
  }
)

test(
  'browserUse registration claims dsh-px-edge when browser is enabled and awaits browsers.closeAll before releasing',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const order: string[] = []
    let releaseClose!: () => void
    let closeGate: Promise<void> | undefined
    const originalCloseAll = BrowserSessions.prototype.closeAll
    BrowserSessions.prototype.closeAll = async function () {
      order.push('closeAll:start')
      if (closeGate) await closeGate
      order.push('closeAll:done')
      return originalCloseAll.call(this)
    }
    t.after(() => {
      BrowserSessions.prototype.closeAll = originalCloseAll
    })

    const cordisCtx = new Context()
    const registry = new BrowserUseRegistry(cordisCtx)
    const wrappedBrowserUse = {
      get providerName() {
        return registry.providerName
      },
      register(name: any) {
        order.push(`register:${String(name)}`)
        const unregister = registry.register(name)
        return async () => {
          order.push('browserUse:release')
          await unregister()
        }
      }
    }

    const { request, dispose } = hostFixture(t, { browserUse: wrappedBrowserUse })
    t.after(() => dispose())

    assert.equal(registry.providerName, undefined)
    let view = (await request('POST', { action: 'settings', revision: 0, browser: 'isolated' })).json
    assert.equal(registry.providerName, 'dsh-px-edge')
    assert.equal(view.status.browserUseClaimed, true)

    // Switch browser off: must await closeAll BEFORE releasing browserUse registration
    closeGate = new Promise<void>((res) => {
      releaseClose = res
    })
    view = (await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'off' }))
      .json
    await until(() => order.includes('closeAll:start'))
    assert.equal(registry.providerName, 'dsh-px-edge', 'must stay registered while browsers are closing')
    assert.ok(!order.includes('browserUse:release'))
    releaseClose()
    await until(() => registry.providerName === undefined)
    assert.ok(order.indexOf('closeAll:done') < order.indexOf('browserUse:release'))

    // Re-enable and verify disposal also closes browsers before releasing browserUse
    order.length = 0
    closeGate = new Promise<void>((res) => {
      releaseClose = res
    })
    await request('POST', { action: 'settings', revision: view.settings.revision, browser: 'profile' })
    assert.equal(registry.providerName, 'dsh-px-edge')
    const disposing = dispose()
    await until(() => order.includes('closeAll:start'))
    assert.equal(registry.providerName, 'dsh-px-edge')
    releaseClose()
    await disposing
    assert.equal(registry.providerName, undefined)
    assert.ok(order.indexOf('closeAll:done') < order.indexOf('browserUse:release'))
  }
)

test(
  'panel actions cannot authorize identities the session never observed, and pause blocks tools',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { tools, request, dispose } = hostFixture(t)
    t.after(() => dispose())
    const enabled = (await request('POST', { action: 'settings', revision: 0, independentInstances: true }))
      .json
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
        .get('computer_list_instances')
        .execute({}, { agent, signal: new AbortController().signal, name: 'computer_list_instances' }),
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
    const { tools, request, dispose } = hostFixture(t)
    t.after(() => dispose())
    const confirm = tools.get('computer_confirm')
    const agent = { session: { id: 's1', header: { id: 's1' } } }
    const run = { agent, signal: new AbortController().signal, name: 'computer_confirm', callId: 'c1' }
    await assert.rejects(
      confirm.execute({ action: '发送邮件', category: 'send' }, run),
      /未收到本次操作的有效确认/
    )
    const log = (await request('GET')).json.session.log
    assert.equal(log[0].outcome, 'rejected')
  }
)

const agentRun = (name: string, callId: string) => ({
  agent: { session: { id: 's1', header: { id: 's1' } } },
  signal: new AbortController().signal,
  name,
  callId
})

for (const [variant, honorsSignal] of [
  ['the host cancels the card', true],
  ['a late allow on the stale card', false]
] as const)
  test(
    `turning browser use off ends a call waiting for site approval and the old card cannot start a browser (${variant})`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const approval = fakeApproval(honorsSignal)
      const { tools, request, dispose } = hostFixture(t, { approval })
      t.after(() => dispose())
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
      await assert.rejects(
        navigate.execute({ url: 'http://localhost:8123/' }, agentRun('browser_navigate', 'c2')),
        /关闭/
      )
      assert.equal(approval.pending.length, 1)
    }
  )

test('browser output cleanup never throws and sweeps only folders of exited hosts', (t) => {
  const parent = temp(t, 'px-computer-sweep-')
  for (const name of ['111', '222', 'notes']) mkdirSync(join(parent, name, 'inner'), { recursive: true })
  sweepOutput(parent, (pid) => pid === 222)
  assert.deepEqual(readdirSync(parent).sort(), ['222', 'notes'])
  assert.doesNotThrow(() => removeQuietly(join(parent, 'missing', 'deeper')))
})
