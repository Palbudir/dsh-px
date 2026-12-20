import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { PxRoleVmService, RoleVmState, RoleVmSummary } from '../packages/shared/role-vm-contract'
import type {
  PxChannelProactiveTarget,
  PxScheduleChannelsBridge,
  ScheduleProactiveReportInput
} from '../packages/shared/schedule-role-contract'
import type { DevHostRig, RigAgent } from './host-rig'

export function simulateCompaction(rig: DevHostRig, sessionId: string, summaryText: string): void {
  rig.appendEvent(sessionId, {
    type: 'compact/checkpoint',
    surfaceOp: { op: 'replace' },
    data: {
      summary: summaryText,
      compactedAt: new Date().toISOString()
    }
  })
}

export interface MockRoleVmController {
  service: PxRoleVmService
  setState(roleId: string, state: RoleVmState, note?: string): void
}

export function installMockRoleVm(rig: DevHostRig): MockRoleVmController {
  const states = new Map<string, { state: RoleVmState; takeoverNote?: string }>()
  const dropzones = new Map<string, { inbox: Record<string, string>; outbox: Record<string, string> }>()
  const listeners = new Set<
    (event: {
      eventId: string
      roleId: string
      kind: 'vm-alert' | 'dropzone-arrival' | 'takeover-requested' | 'takeover-returned'
      text: string
      at: string
    }) => void
  >()

  const summary = (roleId: string): RoleVmSummary => {
    const cur = states.get(roleId)
    return {
      roleId,
      distroName: `px-vm-${roleId.slice(0, 12)}`,
      state: cur?.state ?? 'unprovisioned',
      storageDir: join(rig.home, 'mock-vms', roleId),
      autonomousInVm: true,
      ...(cur?.takeoverNote ? { takeoverNote: cur.takeoverNote } : {}),
      snapshotAvailable: false,
      updatedAt: new Date().toISOString()
    }
  }

  const ensureBox = (roleId: string) => {
    let box = dropzones.get(roleId)
    if (!box) {
      box = { inbox: {}, outbox: {} }
      dropzones.set(roleId, box)
    }
    return box
  }

  const service: PxRoleVmService = {
    version: 1,
    isToolEnabled: () => true,
    hostStatus: async () => ({
      platformSupported: true,
      wslInstalled: true,
      wslVersion: 'WSL 2 (mock)',
      detail: 'Mock WSL2 host ready'
    }),
    list: () => [...states.keys()].map((id) => summary(id)),
    inspect: (roleId) => summary(roleId),
    provision: async (roleId) => {
      states.set(roleId, { state: 'stopped' })
      return summary(roleId)
    },
    start: async (roleId) => {
      if (states.get(roleId)?.state === 'taken-over') {
        throw new Error('虚拟空间当前处于人工接管状态，已暂停角色执行')
      }
      states.set(roleId, { state: 'running' })
      return summary(roleId)
    },
    stop: async (roleId) => {
      states.set(roleId, { state: 'stopped' })
      return summary(roleId)
    },
    exec: async (roleId, command) => {
      const cur = states.get(roleId)
      if (!cur || cur.state === 'unprovisioned') {
        throw new Error('该角色尚未初始化专属虚拟空间')
      }
      if (cur.state === 'taken-over') {
        throw new Error('虚拟空间当前处于人工接管状态，已暂停角色执行')
      }
      states.set(roleId, { state: 'running' })
      return { code: 0, stdout: `mock-vm:${command}`, stderr: '', truncated: false }
    },
    requestTakeover: (roleId, reason) => {
      states.set(roleId, { state: 'taken-over', takeoverNote: reason })
      return summary(roleId)
    },
    returnControl: (roleId) => {
      states.set(roleId, { state: 'running' })
      return summary(roleId)
    },
    dropFile: (roleId, box, fileName, content) => {
      ensureBox(roleId)[box][fileName] = content
      return {
        name: fileName,
        bytes: Buffer.byteLength(content, 'utf8'),
        updatedAt: new Date().toISOString()
      }
    },
    listDropzone: (roleId) => {
      const box = ensureBox(roleId)
      const mapEntries = (rec: Record<string, string>) =>
        Object.entries(rec).map(([name, content]) => ({
          name,
          bytes: Buffer.byteLength(content, 'utf8'),
          updatedAt: new Date().toISOString()
        }))
      return { inbox: mapEntries(box.inbox), outbox: mapEntries(box.outbox) }
    },
    readDropzone: (roleId, box, fileName) => {
      const content = ensureBox(roleId)[box][fileName]
      if (content === undefined) {
        throw new Error(`交换区文件不存在：${fileName}`)
      }
      return { name: fileName, content, bytes: Buffer.byteLength(content, 'utf8') }
    },
    snapshot: async (roleId) => summary(roleId),
    restoreSnapshot: async (roleId) => summary(roleId),
    subscribeEvents: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }

  rig.provideCustomService('pxRoleVm', service)
  return {
    service,
    setState(roleId: string, state: RoleVmState, note?: string) {
      states.set(roleId, { state, ...(note ? { takeoverNote: note } : {}) })
    }
  }
}

export interface MockScheduleEntry {
  id: string
  title: string
  prompt: string
  status: 'active' | 'paused' | 'ended'
  scheduledAt: string
  target: { kind: 'session' | 'new_once' | 'new'; sessionId?: string }
  involvedSessionIds: string[]
}

export interface MockScheduleHarness {
  entries: Map<string, MockScheduleEntry>
  deliveredReports: ScheduleProactiveReportInput[]
  createTask(input: {
    id: string
    title: string
    prompt: string
    target: { kind: 'session' | 'new_once' | 'new'; sessionId?: string }
    actorSessionId?: string
  }): MockScheduleEntry
  triggerDelivery(id: string, targetAgent: RigAgent, occurrenceAt?: string): void
}

export function installMockScheduleAndProactiveBridge(
  rig: DevHostRig,
  authorizedTargetsByRole: Record<string, PxChannelProactiveTarget[]>
): MockScheduleHarness {
  const entries = new Map<string, MockScheduleEntry>()
  const deliveredReports: ScheduleProactiveReportInput[] = []

  const scheduleService = {
    catalog: async () => [...entries.values()],
    view: async ({ id }: { id: string }) => entries.get(id) ?? { id, code: 'schedule_not_found' }
  }
  const bridge: PxScheduleChannelsBridge = {
    version: 1,
    listAuthorizedTargets: (roleId) => authorizedTargetsByRole[roleId] ?? [],
    deliverScheduleReport: async (input) => {
      const allowed = authorizedTargetsByRole[input.roleId] ?? []
      if (!allowed.some((t) => JSON.stringify(t.target) === JSON.stringify(input.target))) {
        return { delivered: false, detail: '未授权目标' }
      }
      deliveredReports.push(input)
      return { delivered: true, detail: `mock delivered to ${input.target.kind}` }
    }
  }

  rig.provideCustomService('schedule', scheduleService)
  rig.provideCustomService('pxScheduleChannels', bridge)
  rig.registerCustomTool({
    name: 'schedule_create',
    description: 'Create a Host scheduled task',
    execute: (args, exec) => {
      const payload = (args ?? {}) as {
        id?: string
        title?: string
        prompt?: string
        target?: 'new' | 'new_once' | 'this_session'
      }
      const id = payload.id ?? `schedule-${entries.size + 1}`
      const kind = payload.target === 'this_session' ? 'session' : (payload.target ?? 'new')
      const entry = createTask({
        id,
        title: payload.title ?? 'Untitled task',
        prompt: payload.prompt ?? 'Run check',
        target:
          kind === 'session'
            ? { kind: 'session', sessionId: exec.agent?.session.id }
            : kind === 'new_once'
              ? { kind: 'new_once', sessionId: `reserved-${id}` }
              : { kind: 'new' },
        actorSessionId: exec.agent?.session.id
      })
      return entry
    }
  })

  const createTask = (input: {
    id: string
    title: string
    prompt: string
    target: { kind: 'session' | 'new_once' | 'new'; sessionId?: string }
    actorSessionId?: string
  }): MockScheduleEntry => {
    const entry: MockScheduleEntry = {
      id: input.id,
      title: input.title,
      prompt: input.prompt,
      status: 'active',
      scheduledAt: new Date(Date.now() + 60_000).toISOString(),
      target: input.target,
      involvedSessionIds: input.actorSessionId ? [input.actorSessionId] : []
    }
    entries.set(entry.id, entry)
    rig.emit('schedule/changed')
    return entry
  }

  const triggerDelivery = (
    id: string,
    targetAgent: RigAgent,
    occurrenceAt = new Date().toISOString()
  ): void => {
    const entry = entries.get(id)
    if (!entry) {
      throw new Error(`Unknown mock schedule: ${id}`)
    }
    const text = [
      '[SCHEDULE REMINDER]',
      'A scheduled task has fired.',
      `schedule_id_json: ${JSON.stringify(entry.id)}`,
      `occurrence_at: ${occurrenceAt}`,
      `reminder_prompt_json: ${JSON.stringify(entry.prompt)}`
    ].join('\n')
    rig.startTurn(targetAgent, text, { kind: 'schedule' })
  }

  return { entries, deliveredReports, createTask, triggerDelivery }
}

export function registerSandboxWorkspaceTools(rig: DevHostRig, sandboxDir: string): () => void {
  mkdirSync(sandboxDir, { recursive: true })
  const safeResolve = (relPath: string): string => {
    const target = resolve(sandboxDir, relPath)
    const rel = relative(sandboxDir, target)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('路径超出隔离沙箱目录')
    }
    return target
  }
  const offs = [
    rig.registerCustomTool({
      name: 'sandbox_write',
      description: 'Write a UTF-8 file inside the isolated evaluation sandbox workspace',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content']
      },
      execute: (args) => {
        const { path: relPath, content } = (args ?? {}) as { path: string; content: string }
        const target = safeResolve(relPath)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, String(content ?? ''), 'utf8')
        return { ok: true, path: relPath, bytes: Buffer.byteLength(String(content ?? ''), 'utf8') }
      }
    }),
    rig.registerCustomTool({
      name: 'sandbox_read',
      description: 'Read a UTF-8 file from the isolated evaluation sandbox workspace',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path']
      },
      execute: (args) => {
        const { path: relPath } = (args ?? {}) as { path: string }
        const target = safeResolve(relPath)
        if (!existsSync(target)) {
          return { ok: false, error: '文件不存在' }
        }
        return { ok: true, path: relPath, content: readFileSync(target, 'utf8') }
      }
    }),
    rig.registerCustomTool({
      name: 'sandbox_list',
      description: 'List files in the isolated evaluation sandbox workspace',
      parameters: { type: 'object', properties: {} },
      execute: () => ({
        ok: true,
        files: existsSync(sandboxDir) ? readdirSync(sandboxDir).sort() : []
      })
    })
  ]
  return () => {
    for (const off of offs) {
      off()
    }
  }
}
