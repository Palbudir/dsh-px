import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { AudiencePolicies } from '../../shared/audience-policy'
import { rejectUnauthenticatedRequest, type HostAuthentication } from '../../shared/request-trust'
import {
  isValidDropzoneBox,
  type PxRoleVmService,
  type RoleVmPresetId,
  type VmSpaceEvent
} from '../../shared/role-vm-contract'
import { ChannelInbox } from './core/channel-inbox'
import { readJsonBody } from './http'
import { ChannelError } from './channel-settings'

interface VmSpaceHost {
  pxRoleVm: PxRoleVmService
  pxMemoryChannels: { roles: () => Array<{ id: string; name: string }> }
  pxAudiencePolicies: AudiencePolicies
  connection: HostAuthentication
  webServer: {
    register: (route: {
      kind: 'exact'
      path: string
      handler: (req: VmSpaceReq, res: VmSpaceRes) => Promise<void>
    }) => () => void
  }
  effect: (fn: () => (() => void) | void, label?: string) => unknown
}

interface VmSpaceReq extends AsyncIterable<Uint8Array | string> {
  method?: string
  url?: string
  headers: Record<string, string | string[] | undefined>
}

interface VmSpaceRes {
  writeHead: (status: number, headers: Record<string, string>) => unknown
  end: (body: string) => unknown
}

const VM_SPACE_OWNER = {
  provider: 'vm-space',
  accountId: 'local-role-vm',
  fingerprint: createHash('sha256').update('dsh-px:vm-space:local-role-vm').digest('hex')
}

export function registerVmSpaceChannel(ctx: {
  inject: (deps: string[], fn: (host: unknown) => unknown) => unknown
}): void {
  ctx.inject(
    ['pxRoleVm', 'pxMemoryChannels', 'pxAudiencePolicies', 'connection', 'webServer'],
    (rawHost: unknown) => {
      const host = rawHost as VmSpaceHost
      const home = process.env.DSH_HOME
      if (!home) {
        return
      }
      const inbox = new ChannelInbox(
        join(home, 'storages', 'dsh-px-channels', 'vm-space-inbox.sqlite'),
        VM_SPACE_OWNER
      )
      host.effect(() => () => inbox.close(), 'vm-space: channel inbox lifecycle')

      const recent: VmSpaceEvent[] = []
      const recordEvent = (event: VmSpaceEvent): void => {
        recent.push(event)
        if (recent.length > 50) {
          recent.shift()
        }
        inbox.accept(
          {
            ...VM_SPACE_OWNER,
            eventId: event.eventId,
            messageId: event.eventId,
            conversationId: `vm:${event.roleId}`,
            actorId: event.kind === 'takeover-requested' ? `role:${event.roleId}` : 'owner',
            kind: 'direct',
            mentioned: true,
            at: event.at,
            text: `[${event.kind}] ${event.text}`,
            reply: { roleId: event.roleId, kind: event.kind }
          },
          { roleId: event.roleId, routeRevision: 1 }
        )
      }

      host.effect(() => host.pxRoleVm.subscribeEvents(recordEvent), 'vm-space: role VM event bridge')
      host.effect(
        () =>
          host.pxAudiencePolicies.register('vm-space', {
            section: 'px-vm-space-role',
            check: (exec: { name?: string }) =>
              exec.name === 'role_vm' || exec.name === 'role_history'
                ? undefined
                : '虚拟空间渠道事件会话仅限访问角色虚拟空间与历史核对'
          }),
        'vm-space: audience policy'
      )

      const send = (res: VmSpaceRes, status: number, data: unknown) => {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(JSON.stringify(data))
      }

      host.effect(
        () =>
          host.webServer.register({
            kind: 'exact',
            path: '/dsh-px-vm-space',
            handler: async (req, res) => {
              if (rejectUnauthenticatedRequest(req, res, host.connection)) {
                return
              }
              try {
                const roles = host.pxMemoryChannels.roles()
                if (req.method === 'POST') {
                  if (req.headers['x-dsh-px-request'] !== '1') {
                    throw new ChannelError('请从虚拟空间面板提交操作', 403)
                  }
                  const body = (await readJsonBody(req as never, 128000)) as Record<string, unknown>
                  const roleId = typeof body.roleId === 'string' ? body.roleId : ''
                  if (!roles.some((role) => role.id === roleId)) {
                    throw new ChannelError('角色不存在或不可用', 404)
                  }
                  if (body.type === 'takeover') {
                    if (body.reason !== undefined && typeof body.reason !== 'string') {
                      throw new ChannelError('接管说明必须是文本')
                    }
                    const reason =
                      typeof body.reason === 'string' && body.reason.trim()
                        ? body.reason.trim()
                        : '用户接管虚拟空间'
                    host.pxRoleVm.requestTakeover(roleId, reason)
                  } else if (body.type === 'return-control') {
                    host.pxRoleVm.returnControl(
                      roleId,
                      typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined
                    )
                  } else if (body.type === 'drop-note') {
                    if (typeof body.text !== 'string' || !body.text.trim()) {
                      throw new ChannelError('投递便签内容不能为空')
                    }
                    const fileName =
                      typeof body.fileName === 'string' && body.fileName.trim()
                        ? body.fileName.trim()
                        : `note-${Date.now()}.txt`
                    host.pxRoleVm.dropFile(roleId, 'inbox', fileName, body.text)
                  } else if (body.type === 'bootstrap-provision') {
                    if (!host.pxRoleVm.bootstrapProvision) {
                      throw new ChannelError('当前版本不支持一键初始化虚拟空间', 501)
                    }
                    const presetId =
                      typeof body.presetId === 'string' ? (body.presetId as RoleVmPresetId) : undefined
                    await host.pxRoleVm.bootstrapProvision(roleId, presetId)
                  } else if (body.type === 'open-takeover-terminal') {
                    if (!host.pxRoleVm.openTakeoverTerminal) {
                      throw new ChannelError('当前版本不支持打开接管终端', 501)
                    }
                    const reason =
                      typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined
                    await host.pxRoleVm.openTakeoverTerminal(roleId, reason)
                  } else if (body.type === 'read-dropzone') {
                    const box = body.box
                    const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : ''
                    if (!isValidDropzoneBox(box) || !fileName) {
                      throw new ChannelError('请指定合法的交换区目录和文件名')
                    }
                    if (box === 'outbox') {
                      await host.pxRoleVm.syncDropzone?.(roleId).catch(() => {})
                    }
                    const file = host.pxRoleVm.readDropzone(roleId, box, fileName)
                    return send(res, 200, { file })
                  } else if (body.type === 'sync-dropzone') {
                    await host.pxRoleVm.syncDropzone?.(roleId)
                  } else if (body.type === 'read-bg-job') {
                    if (!host.pxRoleVm.readBackground) {
                      throw new ChannelError('当前版本不支持查看虚拟空间后台作业日志', 501)
                    }
                    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
                    if (!jobId) {
                      throw new ChannelError('请指定后台作业编号')
                    }
                    const jobOutput = await host.pxRoleVm.readBackground(roleId, jobId, 8000)
                    return send(res, 200, { jobOutput })
                  } else if (body.type === 'stop-bg-job') {
                    if (!host.pxRoleVm.stopBackground) {
                      throw new ChannelError('当前版本不支持停止虚拟空间后台作业', 501)
                    }
                    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
                    if (!jobId) {
                      throw new ChannelError('请指定后台作业编号')
                    }
                    await host.pxRoleVm.stopBackground(roleId, jobId)
                  } else {
                    throw new ChannelError('未知的虚拟空间渠道操作')
                  }
                } else if (req.method !== 'GET') {
                  return send(res, 405, { error: '请使用 GET 或 POST' })
                }
                const vms = await Promise.all(
                  roles.map(async (role) => {
                    const vm = host.pxRoleVm.inspect(role.id)
                    const bgJobs =
                      vm.state !== 'unprovisioned' && host.pxRoleVm.listBackground
                        ? await host.pxRoleVm.listBackground(role.id).catch(() => [])
                        : []
                    return {
                      roleId: role.id,
                      roleName: role.name,
                      vm,
                      dropzone: host.pxRoleVm.listDropzone(role.id),
                      bgJobs
                    }
                  })
                )
                send(res, 200, {
                  host: await host.pxRoleVm.hostStatus(),
                  presets: host.pxRoleVm.listPresets?.() ?? [],
                  roles: vms,
                  events: [...recent].reverse(),
                  pendingInboxCount: inbox.counts().inputs.received
                })
              } catch (error: unknown) {
                send(res, error instanceof ChannelError ? error.status : 400, {
                  error: error instanceof Error ? error.message : '虚拟空间渠道暂不可用'
                })
              }
            }
          }),
        'vm-space: HTTP route'
      )
    }
  )
}
