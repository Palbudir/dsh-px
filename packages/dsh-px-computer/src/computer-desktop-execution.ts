/**
 * Desktop, isolated-instance, and foreground-resource tool builders for dsh-px-computer.
 */
import { accessPolicy } from './authorization'
import type {
  AskOrRefuse,
  ComputerHostContext,
  RegisteredComputerTool,
  ToolBuilder
} from './computer-tool-runtime'
import { driverSession, identify, runDesktopTool, type DesktopDriver, type DesktopTool } from './desktop'
import type { InputInstances, INSTANCE_TOOLS } from './instances'
import { appKey, appLabel, deniedWindow, type WindowIdentity } from './policy'
import type { ForegroundResourceWaits } from './resource-wait'
import { ComputerUseRefusal, modelSeesImages, type SessionStates } from './runtime'
import type { SettingsStore } from './settings'

const LAUNCH_REASON_EN: Record<string, string> = {
  安装软件: 'install software',
  运行新下载的程序: 'run a newly downloaded program',
  运行不在常用程序目录中的程序: 'run a program outside the usual install folders'
}

export interface DesktopExecutionDeps {
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  driver: DesktopDriver
  snapshots: Map<string, Map<string, string>>
  cursors: Set<string>
  instances: InputInstances
  foregroundWaits: ForegroundResourceWaits
  askOrRefuse: AskOrRefuse
  tool: ToolBuilder
}

export function createDesktopTool(deps: DesktopExecutionDeps, spec: DesktopTool): RegisteredComputerTool {
  const { ctx, settings, states, driver, snapshots, cursors, askOrRefuse, tool } = deps
  return tool(
    'desktop',
    spec,
    (args) => (args.pid !== undefined ? `pid=${args.pid}` : spec.name),
    spec.log,
    async (args, run, s, signal) => {
      const label = driverSession(s.id)
      const sessionSnapshots = snapshots.get(s.id) ?? new Map<string, string>()
      snapshots.set(s.id, sessionSnapshots)
      return runDesktopTool(spec, args, {
        driver: driver.forSession(s.id),
        sessionId: s.id,
        signal,
        seesImages: await modelSeesImages(ctx, s.agent, signal),
        foregroundAllowed: settings.read().desktopForeground === true,
        onUnexpectedForeground: () => states.pause(s.id),
        onWindowGone: (pid, windowId) => states.forgetForegroundWindow(s.id, pid, windowId),
        authorizeForeground: async (display, target) => {
          if (accessPolicy(ctx, s.agent) === 'full') {
            return
          }
          const app = appKey(target.identity)
          const key = `window|${target.pid}|${target.windowId}|${app}`
          await states.authorizeForeground(s.id, key, app, display, signal, () =>
            askOrRefuse(
              run,
              signal,
              `在本会话中控制「${display}」`,
              `允许本会话连续读取和操作「${display}」这个窗口，并按任务需要占用前台鼠标和键盘吗？普通动作不再逐次询问；暂停、撤销或关闭桌面能力后结束授权。删除、发送、付款等敏感动作仍单独确认。`,
              `Allow this session to read, operate and focus this exact "${display}" window? Ordinary actions will not ask again. Pause, revoke or disable desktop control to end the grant. Sensitive actions still need confirmation.`,
              'computer use: session window control',
              true
            )
          )
        },
        snapshots: sessionSnapshots,
        env: process.env,
        authorize: async (window: WindowIdentity, display: string, target) => {
          const key = appKey(window)
          states.observe(s.id, key, display)
          const allowed =
            states.granted(s.id, key) ||
            settings.alwaysAllowsApp(key) ||
            accessPolicy(ctx, s.agent) === 'full'
          if (allowed) {
            return
          }
          await askOrRefuse(
            run,
            signal,
            `操作「${display}」`,
            `允许 DSH 在本会话中读取和操作「${display}」吗？${settings.read().desktopForeground ? '包括按任务需要占用这个窗口的前台鼠标和键盘。' : ''}之后普通操作不再逐次询问；删除、发送、付款等敏感动作仍会单独确认。`,
            `Allow DSH to read and operate "${display}" in this session? ${settings.read().desktopForeground ? 'This includes focusing this window for mouse and keyboard actions. ' : ''}Ordinary operations will not ask again; sensitive actions still ask separately.`,
            `computer use: app access ${window.appName}`,
            true
          )
          states.grant(s.id, key, display)
          if (settings.read().desktopForeground && target) {
            states.grantForeground(s.id, `window|${target.pid}|${target.windowId}|${key}`, key, display)
          }
        },
        authorizeLaunch: async (display: string, confirm?: string) => {
          const key = `launch|${display.toLowerCase()}`
          await askOrRefuse(
            run,
            signal,
            `启动「${display}」`,
            confirm
              ? `即将${confirm}：${display}。允许吗？`
              : `允许 DSH 启动「${display}」并在本会话中连续操作它创建的窗口吗？这可能占用前台鼠标和键盘，普通操作不再逐次询问。`,
            confirm
              ? `About to ${LAUNCH_REASON_EN[confirm] ?? 'run a program'}: ${display}. Allow?`
              : `Allow DSH to launch "${display}" and control its new windows in this session, including foreground mouse and keyboard actions?`,
            `computer use: launch ${display}`,
            !confirm
          )
          states.grant(s.id, key)
        },
        grantLaunched: (windows, allowForeground) => {
          for (const window of windows) {
            const key = appKey(window)
            const windowLabel = appLabel(window)
            states.observe(s.id, key, windowLabel)
            if (accessPolicy(ctx, s.agent) === 'full') {
              continue
            }
            states.grant(s.id, key, windowLabel)
            if (allowForeground) {
              states.grantForeground(s.id, `window|${window.pid}|${window.windowId}|${key}`, key, windowLabel)
            }
          }
        },
        beginSession: async () => {
          if (cursors.has(label)) {
            return
          }
          cursors.add(label)
          try {
            await driver.call('start_session', { session: label }, signal, s.id)
            await driver.call('set_agent_cursor_enabled', { session: label, enabled: true }, signal, s.id)
          } catch (error) {
            ctx.logger?.warn?.('dsh-px-computer: agent cursor unavailable: %s', String(error))
          }
        }
      })
    }
  )
}

export function createInstanceTool(
  deps: DesktopExecutionDeps,
  spec: (typeof INSTANCE_TOOLS)[number]
): RegisteredComputerTool {
  const { ctx, settings, states, driver, instances, askOrRefuse, tool } = deps
  return tool(
    'desktop',
    spec,
    (args) => String(args.instance ?? '独立实例'),
    ['instance', 'duration_ms', 'keys', 'buttons'],
    async (args, run, s, signal) => {
      if (!settings.read().independentInstances) {
        throw new ComputerUseRefusal('独立应用输入桥未开启')
      }
      const listed = await instances.list(signal)
      const windows = await driver.forSession(s.id).call('list_windows', { on_screen_only: false }, signal)
      const available = []
      for (const entry of listed) {
        const rows = (windows.structuredContent?.windows ?? []).filter((w) => w.pid === entry.pid)
        if (rows.length !== 1 || typeof rows[0].window_id !== 'number') {
          continue
        }
        const identity = await identify(driver.forSession(s.id), entry.pid, rows[0].window_id, signal)
        if (!deniedWindow(identity)) {
          available.push({ ...entry, identity })
        }
      }
      if (spec.name === 'computer_list_instances') {
        return {
          text: available.length
            ? available
                .map((e) => `${e.instance} · ${appLabel(e.identity)} · pid=${e.pid} · 独立虚拟输入`)
                .join('\n')
            : '没有已启动的可操作独立实例。此入口需要应用安装可选输入桥并显式启用隔离模式；不会把普通窗口自动转换为独立实例。',
          images: []
        }
      }
      const entry = available.find((e) => e.instance === args.instance)
      if (!entry) {
        throw new ComputerUseRefusal('独立实例已关闭、窗口不唯一或不可操作，请重新列出')
      }
      const key = appKey(entry.identity)
      const label = appLabel(entry.identity)
      states.observe(s.id, key, label)
      const needsGrant =
        !states.granted(s.id, key) && !settings.alwaysAllowsApp(key) && accessPolicy(ctx, s.agent) !== 'full'
      if (needsGrant) {
        await askOrRefuse(
          run,
          signal,
          `操作独立实例「${label}」`,
          `允许本会话查看和操作独立实例「${label}」吗？此通道使用应用内虚拟输入，不占用系统鼠标。`,
          `Allow this session to control the isolated instance "${label}" using application-local input?`,
          'computer use: isolated instance',
          true
        )
        states.grant(s.id, key, label)
      }
      signal.throwIfAborted()
      if (spec.name === 'computer_instance_state') {
        if (!(await modelSeesImages(ctx, s.agent, signal))) {
          throw new ComputerUseRefusal('独立实例画面需要支持图片的模型')
        }
        return { ...(await instances.observe(s.id, entry.instance, signal)), target: label }
      }
      return { ...(await instances.input(s.id, args, signal)), target: label }
    }
  )
}

export function createForegroundResourceTool(deps: DesktopExecutionDeps): RegisteredComputerTool {
  const { settings, driver, foregroundWaits, tool } = deps
  return tool(
    'desktop',
    {
      name: 'computer_desktop_resource',
      description:
        '协调前台键鼠：status 查看占用，acquire 保留 1～60 秒的连续步骤，release 按返回的 generation 释放，wait 创建原生后台等待 Job。占用不授予窗口权限、不激活窗口；等待后重新观察，不能重放旧动作。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['status', 'acquire', 'release', 'wait'] },
          duration_ms: { type: 'integer', minimum: 1000, maximum: 60000 },
          timeout_ms: { type: 'integer', minimum: 1000, maximum: 60000 },
          generation: { type: 'string', maxLength: 100 }
        }
      }
    },
    () => '前台键鼠占用',
    ['action'],
    async (args, _run, session, signal) => {
      if (args.action === 'acquire') {
        if (!settings.read().desktopForeground) {
          throw new ComputerUseRefusal('当前仅允许后台操作，不能保留前台键鼠')
        }
        driver.foreground.reserve(
          session.id,
          Number(args.duration_ms ?? 30000),
          typeof args.generation === 'string' ? args.generation : undefined
        )
      } else if (args.action === 'release') {
        if (typeof args.generation !== 'string') {
          throw new ComputerUseRefusal('释放需要当前占用的 generation')
        }
        driver.foreground.release(session.id, args.generation)
      } else if (args.action === 'wait') {
        return {
          text: JSON.stringify(
            foregroundWaits.start(session.agent, Number(args.timeout_ms ?? 30000), signal)
          ),
          images: []
        }
      }
      return { text: JSON.stringify(driver.foreground.availability(session.id)), images: [] }
    }
  )
}
