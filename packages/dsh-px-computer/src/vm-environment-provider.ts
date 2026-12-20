import { getHostService } from '../../shared/host-contracts'
import { isValidDropzoneBox, type PxRoleVmService } from '../../shared/role-vm-contract'
import { audienceOf, type SessionChannel } from '../../shared/subject-context'
import type { DesktopEnvironmentProvider, EnvironmentCapabilities } from './environment-provider'
import { ComputerUseRefusal, type SessionStates } from './runtime'
import type { ComputerHostContext } from './computer-tool-runtime'
import type { SettingsStore } from './settings'
import { enforceToolBounds, nativeToolParameters } from './tool-schema'

const INTERNAL_SESSION_RE =
  /^px-(?:experience|(?:qq|channel)-attention)-(?:root-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

/**
 * Isolated WSL2 guest environment provider (`kind: 'vm-guest'`).
 * Unlike HostWindowsEnvironmentProvider, this environment never steals host mouse/keyboard focus
 * and isolates guest filesystems away from host drives.
 */
export class RoleVmEnvironmentProvider implements DesktopEnvironmentProvider {
  readonly id = 'vm-guest'
  readonly label = '角色专属虚拟空间（WSL2 隔离）'
  readonly capabilities: EnvironmentCapabilities = {
    kind: 'vm-guest',
    sharesHostFocus: false,
    isolatedFilesystem: true,
    isolatedNetwork: false,
    supportsBoundedInput: true
  }

  constructor(readonly manager: PxRoleVmService & { dispose: () => Promise<void> }) {}

  browserLaunchEnv(): Record<string, string> {
    return {}
  }

  async dispose(): Promise<void> {
    await this.manager.dispose()
  }
}

interface RoleVmToolArgs {
  action:
    | 'status'
    | 'exec'
    | 'exec_bg'
    | 'bg_list'
    | 'bg_read'
    | 'bg_stop'
    | 'dropzone_list'
    | 'dropzone_read'
    | 'dropzone_write'
    | 'request_takeover'
  command?: string
  cwd?: string
  timeoutMs?: number
  jobId?: string
  tailChars?: number
  box?: 'inbox' | 'outbox'
  fileName?: string
  content?: string
  reason?: string
}

interface RoleVmExecContext {
  signal: AbortSignal
  agent?: { session?: { id?: string } }
}

interface MemoryChannelInspector {
  inspect?: (sessionId: string) => {
    binding?: {
      roleId?: string
      pending?: boolean
      purpose?: string
      channel?: SessionChannel
    }
    role?: { id?: string; name?: string; archived?: boolean }
  }
}

const ROLE_VM_RAW_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [
        'status',
        'exec',
        'exec_bg',
        'bg_list',
        'bg_read',
        'bg_stop',
        'dropzone_list',
        'dropzone_read',
        'dropzone_write',
        'request_takeover'
      ]
    },
    command: { type: 'string', maxLength: 8000 },
    cwd: { type: 'string', maxLength: 512 },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
    jobId: { type: 'string', maxLength: 64 },
    tailChars: { type: 'integer', minimum: 256, maximum: 32000 },
    box: { type: 'string', enum: ['inbox', 'outbox'] },
    fileName: { type: 'string', maxLength: 128 },
    content: { type: 'string', maxLength: 200000 },
    reason: { type: 'string', maxLength: 500 }
  }
}

export function resolvePrivateRoleSessionId(
  ctx: ComputerHostContext,
  sessionId: string | undefined
): string | undefined {
  if (!sessionId || INTERNAL_SESSION_RE.test(sessionId)) {
    return undefined
  }
  const memory = getHostService<MemoryChannelInspector>(ctx, 'pxMemoryChannels')
  const inspected = memory?.inspect?.(sessionId)
  const binding = inspected?.binding
  if (!binding || binding.pending || binding.purpose) {
    return undefined
  }
  if (binding.channel) {
    try {
      const audience = audienceOf({ channel: binding.channel })
      if (audience.kind !== 'personal' || binding.channel.provider === 'role-mail' || binding.channel.task) {
        return undefined
      }
    } catch {
      return undefined
    }
  }
  const roleId = inspected?.role?.id ?? binding.roleId
  if (!roleId || inspected?.role?.archived) {
    return undefined
  }
  return roleId
}

export function createRoleVmTool(
  ctx: ComputerHostContext,
  vm: PxRoleVmService,
  runtime?: { settings?: SettingsStore; states?: SessionStates }
) {
  const resolvePrivateRoleId = (sessionId: string | undefined): string => {
    if (!sessionId) {
      throw new ComputerUseRefusal('role_vm 需要在已绑定角色的当前会话中调用。')
    }
    const roleId = resolvePrivateRoleSessionId(ctx, sessionId)
    if (!roleId) {
      throw new ComputerUseRefusal('公共渠道、内部任务、已归档或未绑定角色的会话无权访问角色专属虚拟空间。')
    }
    return roleId
  }

  return {
    name: 'role_vm',
    description:
      '在当前角色专属隔离虚拟空间（WSL2，不挂载宿主机盘符、不抢占宿主机焦点）中查看状态、同步/后台执行命令（exec/exec_bg/bg_list/bg_read/bg_stop）、读写交换区文件或请求人工接管。仅当前角色私有会话可用。',
    parameters: nativeToolParameters(ROLE_VM_RAW_PARAMETERS),
    output: {
      schema: { type: 'string' },
      render: (_: unknown, text: string) => [{ type: 'text', text }]
    },
    execute: async (rawArgs: unknown, exec: RoleVmExecContext) => {
      exec.signal.throwIfAborted()
      const sessionId = exec.agent?.session?.id
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as RoleVmToolArgs
      const runBody = async (signal: AbortSignal): Promise<string> => {
        if (runtime?.settings && runtime.settings.read().roleVm !== true) {
          throw new ComputerUseRefusal('角色专属虚拟空间已在「电脑操作」面板关闭，本次调用已中止。')
        }
        enforceToolBounds(ROLE_VM_RAW_PARAMETERS, args)
        const roleId = resolvePrivateRoleId(sessionId)
        switch (args.action) {
          case 'status': {
            const dropzone = vm.syncDropzone
              ? await vm.syncDropzone(roleId).catch(() => vm.listDropzone(roleId))
              : vm.listDropzone(roleId)
            return JSON.stringify({
              host: await vm.hostStatus(),
              vm: vm.inspect(roleId),
              dropzone
            })
          }
          case 'exec':
            return JSON.stringify(
              await vm.exec(roleId, args.command ?? '', {
                cwd: args.cwd,
                timeoutMs: args.timeoutMs,
                signal
              })
            )
          case 'exec_bg':
            if (!vm.execBackground) {
              throw new ComputerUseRefusal('当前虚拟空间宿主不支持后台作业执行。')
            }
            return JSON.stringify(await vm.execBackground(roleId, args.command ?? '', { cwd: args.cwd }))
          case 'bg_list':
            return JSON.stringify(vm.listBackground ? await vm.listBackground(roleId) : [])
          case 'bg_read':
            if (!vm.readBackground) {
              throw new ComputerUseRefusal('当前虚拟空间宿主不支持读取后台作业日志。')
            }
            return JSON.stringify(await vm.readBackground(roleId, args.jobId ?? '', args.tailChars))
          case 'bg_stop':
            if (!vm.stopBackground) {
              throw new ComputerUseRefusal('当前虚拟空间宿主不支持停止后台作业。')
            }
            return JSON.stringify(await vm.stopBackground(roleId, args.jobId ?? ''))
          case 'dropzone_list': {
            const dropzone = vm.syncDropzone ? await vm.syncDropzone(roleId) : vm.listDropzone(roleId)
            return JSON.stringify(dropzone)
          }
          case 'dropzone_read': {
            const box = args.box === undefined ? 'inbox' : args.box
            if (!isValidDropzoneBox(box)) {
              throw new ComputerUseRefusal('交换区目录无效，仅允许 inbox 或 outbox。')
            }
            if (box === 'outbox' && vm.syncDropzone) {
              await vm.syncDropzone(roleId).catch(() => {})
            }
            return JSON.stringify(vm.readDropzone(roleId, box, args.fileName ?? ''))
          }
          case 'dropzone_write':
            return JSON.stringify(vm.dropFile(roleId, 'outbox', args.fileName ?? '', args.content ?? ''))
          case 'request_takeover':
            return JSON.stringify(vm.requestTakeover(roleId, args.reason ?? '等待人工接管处理'))
          default:
            throw new ComputerUseRefusal(
              'role_vm 操作无效，请使用 status/exec/exec_bg/bg_list/bg_read/bg_stop/dropzone_list/dropzone_read/dropzone_write/request_takeover。'
            )
        }
      }
      if (!runtime?.states || !sessionId) {
        return runBody(exec.signal)
      }
      try {
        const result = await runtime.states.track(sessionId, 'vm', exec.signal, runBody)
        runtime.states.record(sessionId, {
          at: Date.now(),
          tool: 'role_vm',
          target: String(args.action ?? 'vm'),
          detail: args.fileName ?? args.cwd ?? '',
          outcome: 'ok'
        })
        return result
      } catch (error: unknown) {
        runtime.states.record(sessionId, {
          at: Date.now(),
          tool: 'role_vm',
          target: String(args.action ?? 'vm'),
          detail: args.fileName ?? args.cwd ?? '',
          outcome: error instanceof ComputerUseRefusal ? 'denied' : 'error',
          message: (error instanceof Error ? error.message : String(error)).slice(0, 300)
        })
        throw error
      }
    }
  }
}
