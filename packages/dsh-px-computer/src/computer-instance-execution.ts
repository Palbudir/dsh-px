/**
 * Optional isolated application input bridge tool builder (`px-input-bridge` / Minecraft Fabric).
 */
import { accessPolicy } from './authorization'
import type {
  AskOrRefuse,
  ComputerHostContext,
  RegisteredComputerTool,
  ToolBuilder
} from './computer-tool-runtime'
import type { InputInstances, INSTANCE_TOOLS } from './instances'
import { appKey, appLabel, deniedWindow, type WindowIdentity } from './policy'
import { ComputerUseRefusal, modelSeesImages, type SessionStates } from './runtime'
import type { SettingsStore } from './settings'

export interface InstanceExecutionDeps {
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  instances: InputInstances
  askOrRefuse: AskOrRefuse
  tool: ToolBuilder
}

export function createInstanceTool(
  deps: InstanceExecutionDeps,
  spec: (typeof INSTANCE_TOOLS)[number]
): RegisteredComputerTool {
  const { ctx, settings, states, instances, askOrRefuse, tool } = deps
  return tool(
    'instance',
    spec,
    (args) => String(args.instance ?? '独立实例'),
    ['instance', 'duration_ms', 'keys', 'buttons'],
    async (args, run, s, signal) => {
      if (!settings.read().independentInstances) {
        throw new ComputerUseRefusal('独立应用输入桥未开启')
      }
      const listed = await instances.list(signal)
      const available = listed
        .map((entry) => ({ ...entry, identity: { appName: entry.application } as WindowIdentity }))
        .filter((entry) => !deniedWindow(entry.identity))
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
        throw new ComputerUseRefusal('独立实例已关闭或不可操作，请重新列出')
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
