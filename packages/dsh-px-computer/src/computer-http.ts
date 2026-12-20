/**
 * HTTP control panel route (`/dsh-px-computer`), action dispatcher, and status snapshot view.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { getHostService } from '../../shared/host-contracts'
import type { RoleVmBgJob } from '../../shared/role-vm-contract'
import { rejectUnauthenticatedRequest } from '../../shared/request-trust'
import { accessPolicy } from './authorization'
import type { BrowserSessions } from './browser'
import type { ComputerHostContext } from './computer-tool-runtime'
import type { DesktopEnvironmentRegistry } from './environment-provider'
import type { InputInstances } from './instances'
import type { Agent, Capability, SessionStates } from './runtime'
import { SettingsError, type ComputerSettings, type SettingsStore } from './settings'
import type { RoleVmManager } from './vm-wsl-manager'

const PLAYWRIGHT_EXTENSION = 'mmlmfjhmonkocbjadbfplnigmagldckm'
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,160}$/

interface PanelRequest extends AsyncIterable<Uint8Array | string> {
  url?: string
  method?: string
  headers: Record<string, string | string[] | undefined>
}
interface PanelResponse {
  writeHead: (status: number, headers: Record<string, string>) => unknown
  end: (body: string) => unknown
}

export function edgeExtensionInstalled(env: NodeJS.ProcessEnv): boolean {
  const root = env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'User Data')
  if (!root || !existsSync(root)) {
    return false
  }
  try {
    return readdirSync(root)
      .filter((entry) => entry === 'Default' || /^Profile \d+$/.test(entry))
      .some((profile) => existsSync(join(root, profile, 'Extensions', PLAYWRIGHT_EXTENSION)))
  } catch {
    return false
  }
}

export interface ComputerHttpDeps {
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  observedAgents: Map<string, Agent>
  instances: InputInstances
  browsers: BrowserSessions
  environments: DesktopEnvironmentRegistry
  roleVm: RoleVmManager
  available: (capability: Capability, current: ComputerSettings) => boolean
  cuaGuardStatus?: () => { active: boolean; tracked: number; blocked: number }
  browserUseStatus?: () => { claimed: boolean; providerName?: string }
}

async function readJsonBody(req: PanelRequest): Promise<Record<string, unknown>> {
  if (!String(req.headers['content-type']).startsWith('application/json')) {
    throw new SettingsError('请使用 JSON', 415)
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk)
    if (size > 16000) {
      throw new SettingsError('请求过大', 413)
    }
    chunks.push(Buffer.from(chunk))
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
}

export function registerComputerHttp(d: ComputerHttpDeps): void {
  const {
    ctx,
    settings,
    states,
    observedAgents,
    instances,
    browsers,
    environments,
    roleVm,
    available,
    cuaGuardStatus,
    browserUseStatus
  } = d
  const resolveSessionRoleId = (sessionId: string): string | undefined => {
    const memory = getHostService<ComputerHostContext['pxMemoryChannels']>(ctx, 'pxMemoryChannels')
    try {
      return memory?.inspect?.(sessionId)?.role?.id
    } catch {
      return undefined
    }
  }
  const pauseSession = async (targetId: string): Promise<void> => {
    instances.forget(targetId)
    states.pause(targetId)
    const agent = observedAgents.get(targetId)
    const cuaPrograms = ctx.get?.('cuaPrograms') as { release?: (a: Agent) => Promise<void> } | undefined
    await Promise.all([
      browsers.close(targetId),
      agent && typeof cuaPrograms?.release === 'function'
        ? cuaPrograms.release(agent).catch(() => undefined)
        : Promise.resolve()
    ])
  }

  async function act(sessionId: string, body: Record<string, unknown>): Promise<void> {
    switch (body.action) {
      case 'settings':
        settings.change(body.revision, (next) => {
          next.desktop = typeof body.desktop === 'boolean' ? body.desktop : next.desktop
          next.desktopForeground =
            typeof body.desktopForeground === 'boolean' ? body.desktopForeground : next.desktopForeground
          next.independentInstances =
            typeof body.independentInstances === 'boolean'
              ? body.independentInstances
              : next.independentInstances
          next.roleVm = typeof body.roleVm === 'boolean' ? body.roleVm : next.roleVm
          next.browser =
            typeof body.browser === 'string' ? (body.browser as ComputerSettings['browser']) : next.browser
          next.headless = typeof body.headless === 'boolean' ? body.headless : next.headless
        })
        return
      case 'allow-app':
      case 'always-allow-app': {
        const current = settings.read()
        if (
          states.isPaused(sessionId) ||
          (!available('desktop', current) && !available('instance', current))
        ) {
          throw new SettingsError('请先开启桌面或独立实例能力并恢复本会话，再授予应用权限')
        }
        const key = String(body.key ?? '')
        const observed = states.observedApps(sessionId).find((app) => app.key === key)
        if (!observed || key.startsWith('launch|') || key.startsWith('site|')) {
          throw new SettingsError('只能允许本会话已识别且可操作的应用')
        }
        if (body.action === 'allow-app') {
          states.grant(sessionId, key, observed.label)
          return
        }
        settings.change(body.revision, (next) => {
          if (!next.alwaysAllowApps.some((app) => app.key === key)) {
            next.alwaysAllowApps.push({ key, label: observed.label.slice(0, 300) })
          }
        })
        return
      }
      case 'forget-app':
        settings.change(body.revision, (next) => {
          next.alwaysAllowApps = next.alwaysAllowApps.filter((app) => app.key !== body.key)
        })
        states.revoke(sessionId, String(body.key ?? ''))
        return
      case 'allow-site':
      case 'always-allow-site': {
        if (states.isPaused(sessionId) || !available('browser', settings.read())) {
          throw new SettingsError('请先开启浏览器能力并恢复本会话，再授予网站权限')
        }
        const site = String(body.site ?? '')
        if (!states.observedApps(sessionId).some((app) => app.key === `site|${site}`)) {
          throw new SettingsError('只能允许本会话已识别的网站')
        }
        if (body.action === 'allow-site') {
          states.grant(sessionId, `site|${site}`, site)
          return
        }
        settings.change(body.revision, (next) => {
          if (!next.alwaysAllowSites.includes(site)) {
            next.alwaysAllowSites.push(site)
          }
        })
        return
      }
      case 'forget-site':
        settings.change(body.revision, (next) => {
          next.alwaysAllowSites = next.alwaysAllowSites.filter((site) => site !== body.site)
        })
        states.revoke(sessionId, `site|${String(body.site ?? '')}`)
        return
      case 'pause':
        await pauseSession(sessionId)
        return
      case 'resume':
        instances.forget(sessionId)
        states.resume(sessionId)
        return
      case 'release-browser':
        if (typeof body.owner !== 'string' || typeof body.generation !== 'string') {
          throw new SettingsError('请刷新并选择具体的浏览器占用记录')
        }
        await browsers.release(body.owner, body.generation)
        return
      case 'vm-probe': {
        await roleVm.hostStatus(true)
        return
      }
      case 'vm-provision': {
        const roleId = resolveSessionRoleId(sessionId)
        if (!roleId) {
          throw new SettingsError('当前会话尚未绑定角色，无法初始化专属虚拟空间')
        }
        await roleVm.provision(roleId, String(body.rootfsArchivePath ?? ''))
        return
      }
      case 'vm-bootstrap': {
        const roleId = resolveSessionRoleId(sessionId)
        if (!roleId) {
          throw new SettingsError('当前会话尚未绑定角色，无法一键初始化专属虚拟空间')
        }
        const presetId =
          typeof body.presetId === 'string' ? (body.presetId as 'alpine-3.21-x86_64') : undefined
        await roleVm.bootstrapProvision(roleId, presetId)
        return
      }
      case 'vm-open-terminal': {
        const roleId = resolveSessionRoleId(sessionId)
        if (!roleId) {
          throw new SettingsError('当前会话尚未绑定角色')
        }
        const reason = typeof body.reason === 'string' ? body.reason : undefined
        await roleVm.openTakeoverTerminal(roleId, reason)
        return
      }
      case 'vm-start':
      case 'vm-stop':
      case 'vm-takeover':
      case 'vm-return':
      case 'vm-snapshot':
      case 'vm-restore':
      case 'vm-sync-dropzone':
      case 'vm-bg-stop': {
        const roleId = resolveSessionRoleId(sessionId)
        if (!roleId) {
          throw new SettingsError('当前会话尚未绑定角色')
        }
        if (body.action === 'vm-start') await roleVm.start(roleId)
        else if (body.action === 'vm-stop') await roleVm.stop(roleId)
        else if (body.action === 'vm-takeover')
          roleVm.requestTakeover(roleId, String(body.reason ?? '用户手动接管'))
        else if (body.action === 'vm-return')
          roleVm.returnControl(roleId, typeof body.note === 'string' ? body.note : undefined)
        else if (body.action === 'vm-snapshot') await roleVm.snapshot(roleId)
        else if (body.action === 'vm-restore') await roleVm.restoreSnapshot(roleId)
        else if (body.action === 'vm-sync-dropzone') await roleVm.syncDropzone(roleId)
        else {
          if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
            throw new SettingsError('请指定要停止的后台作业编号')
          }
          await roleVm.stopBackground(roleId, body.jobId.trim())
        }
        return
      }
      default:
        throw new SettingsError('操作无效')
    }
  }

  function view(sessionId: string, roleVmBgJobs: RoleVmBgJob[] = []) {
    const granted = states.grantedApps(sessionId)
    const holder = browsers.holder()
    const titles = getHostService<ComputerHostContext['sessionTitle']>(ctx, 'sessionTitle')
    const memory = getHostService<ComputerHostContext['pxMemoryChannels']>(ctx, 'pxMemoryChannels')
    const observed = states.observedApps(sessionId)
    const roleId = resolveSessionRoleId(sessionId)
    const vmHost = roleVm.cachedHostStatus()
    const current = settings.read()
    const guard = cuaGuardStatus?.() ?? { active: false, tracked: 0, blocked: 0 }
    const browserUse = browserUseStatus?.() ?? { claimed: false, providerName: undefined }
    return {
      settings: current,
      environments: environments.list(),
      vmHost,
      vmPresets: roleVm.listPresets(),
      roleVm: roleId ? roleVm.inspect(roleId) : undefined,
      roleVmBgJobs,
      roleVmDropzone: roleId ? roleVm.listDropzone(roleId) : undefined,
      session: {
        policy: accessPolicy(ctx, observedAgents.get(sessionId)),
        observedApps: observed.filter((app) => !app.key.startsWith('site|')),
        observedSites: observed.filter((app) => app.key.startsWith('site|')).map((app) => app.label),
        paused: states.isPaused(sessionId),
        apps: granted.filter((app) => !app.key.startsWith('launch|') && !app.key.startsWith('site|')),
        sites: granted.filter((app) => app.key.startsWith('site|')).map((app) => app.key.slice(5)),
        log: states.log(sessionId).slice(-80).reverse()
      },
      status: {
        cuaEnabled: process.platform === 'win32' && current.desktop,
        cuaGuardActive: guard.active,
        cuaTrackedHandles: guard.tracked,
        cuaBlockedHandles: guard.blocked,
        browserOpen: browsers.active.includes(sessionId),
        browserHeldElsewhere: !!holder && holder !== sessionId,
        browserUseClaimed: browserUse.claimed,
        browserUseProvider: browserUse.providerName,
        browsers: browsers.ownership().map((row) => {
          const agent = observedAgents.get(row.sessionId)
          let role: string | undefined
          try {
            role = memory?.inspect?.(row.sessionId)?.role?.name
          } catch {
            /* status is still useful without identity service */
          }
          return { ...row, title: agent && titles?.get?.(agent.session)?.title, role }
        }),
        edgeExtension: edgeExtensionInstalled(process.env),
        platform: process.platform
      }
    }
  }

  ctx.inject(['connection', 'webServer'], (host) =>
    host.effect(() => {
      return host.webServer!.register({
        kind: 'exact',
        path: '/dsh-px-computer',
        handler: async (rawReq: unknown, rawRes: unknown) => {
          const req = rawReq as PanelRequest
          const res = rawRes as PanelResponse
          if (rejectUnauthenticatedRequest(req, res, host.connection)) {
            return
          }
          const send = (status: number, data: unknown) => {
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store'
            })
            res.end(JSON.stringify(data))
          }
          try {
            const sessionId = new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('sessionId') ?? ''
            if (!SESSION_ID.test(sessionId)) {
              throw new SettingsError('会话无效')
            }
            if (req.method === 'POST') {
              const body = await readJsonBody(req)
              if (body.action === 'vm-bg-read') {
                const roleId = resolveSessionRoleId(sessionId)
                if (!roleId) {
                  throw new SettingsError('当前会话尚未绑定角色')
                }
                if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
                  throw new SettingsError('请指定要查看的后台作业编号')
                }
                const bgOutput = await roleVm.readBackground(roleId, body.jobId.trim(), 8000)
                send(200, { bgOutput })
                return
              }
              await act(sessionId, body)
            } else if (req.method === 'GET') {
              await roleVm.hostStatus()
            } else {
              throw new SettingsError('请使用 GET 或 POST', 405)
            }
            const roleId = resolveSessionRoleId(sessionId)
            const bgJobs =
              roleId && roleVm.inspect(roleId).state !== 'unprovisioned'
                ? await roleVm.listBackground(roleId).catch(() => [])
                : []
            send(200, view(sessionId, bgJobs))
          } catch (error) {
            send(error instanceof SettingsError ? error.status : 400, {
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
      })
    }, 'computer: panel route')
  )
}
