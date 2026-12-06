import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync, mkdirSync, watch } from 'node:fs'
import { join, resolve, relative, sep } from 'node:path'
import type {
  SkillCandidate,
  SkillDefinition,
  SkillProvider,
  SkillProviderControl
} from '@deepseek-ai/dsh-skill'
import { MemoryError, publicSession, validId, type MemoryStore } from '../role/store'

export const ROLE_SKILL_PROVIDER = 'dsh-px-role'
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function roleSkillDirectory(home: string, roleId: string): string {
  validId(roleId)
  return resolve(home, 'storages', 'dsh-px-role-skills', createHash('sha256').update(roleId).digest('hex'))
}

interface PrivateSkill extends SkillDefinition {
  path: string
  version: string
}

interface RoleSkillLocator {
  roleId?: unknown
  name?: unknown
  version?: unknown
}

interface DisposableFiber {
  dispose: () => void
  await?: () => Promise<unknown>
}

interface ScopedSkillsContext {
  skills: {
    registerProvider: (factory: (control: SkillProviderControl) => SkillProvider) => unknown
  }
}

interface RoleSkillAgent {
  session: { id: string }
  ctx?: {
    inject?: (deps: string[], callback: (scoped: ScopedSkillsContext) => unknown) => DisposableFiber
  }
}

interface RoleSkillInjectedHost {
  agents: {
    list: () => RoleSkillAgent[]
  }
  effect: (factory: () => Generator<unknown, void, unknown>, label: string) => unknown
  on: (event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }) => unknown
}

interface RoleSkillHostContext {
  logger?: {
    warn?: (...args: unknown[]) => void
  }
  provide: (name: string, service: unknown) => unknown
  inject: (deps: string[], callback: (host: RoleSkillInjectedHost) => unknown) => DisposableFiber
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** Only this managed root is read. Native registry scope owns discovery and invocation. */
export class RoleSkillFiles {
  constructor(private readonly home: string) {}
  directory(roleId: string): string {
    return roleSkillDirectory(this.home, roleId)
  }
  async read(roleId: string, name: string): Promise<PrivateSkill | undefined> {
    const { parse: parseYaml } = await import('yaml')
    if (!NAME.test(name) || name.length > 80) {
      throw new MemoryError('技能名无效')
    }
    const root = this.directory(roleId)
    const dir = join(root, name)
    const path = join(dir, 'SKILL.md')
    let info
    try {
      for (const target of [root, dir, path]) {
        if (lstatSync(target).isSymbolicLink()) {
          throw new MemoryError('角色技能不能通过链接读取其他位置', 409)
        }
      }
      const actual = realpathSync.native(path)
      const base = realpathSync.native(root)
      const rel = relative(base, actual)
      if (rel === '..' || rel.startsWith('..' + sep) || resolve(base, rel) !== actual) {
        throw new MemoryError('角色技能超出所属目录', 409)
      }
      info = lstatSync(path)
    } catch (error: unknown) {
      if (isEnoent(error)) {
        return
      }
      throw error
    }
    if (!info.isFile() || info.size > 96000) {
      throw new MemoryError('角色技能文件格式或大小无效', 409)
    }
    const raw = readFileSync(path, 'utf8')
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw)
    if (!match) {
      throw new MemoryError('角色技能缺少 frontmatter', 409)
    }
    const parsedMeta: unknown = parseYaml(match[1])
    const content = raw.slice(match[0].length).trim()
    if (!isPlainRecord(parsedMeta)) {
      throw new MemoryError('角色技能身份或内容无效', 409)
    }
    const meta = parsedMeta
    const description = meta.description
    if (
      meta.name !== name ||
      typeof description !== 'string' ||
      !description.trim() ||
      description.length > 1000 ||
      !content ||
      content.length > 64000 ||
      meta['dsh-px-role'] !== roleId ||
      meta['dsh-px-managed'] !== true ||
      (meta['disable-model-invocation'] !== undefined &&
        typeof meta['disable-model-invocation'] !== 'boolean') ||
      (meta['user-invocable'] !== undefined && typeof meta['user-invocable'] !== 'boolean')
    ) {
      throw new MemoryError('角色技能身份或内容无效', 409)
    }
    return {
      name,
      path,
      description: description.trim(),
      content,
      source: 'role-private',
      provider: ROLE_SKILL_PROVIDER,
      resourceBase: { kind: 'directory', path: dir },
      invocation: {
        modelInvocable: meta['disable-model-invocation'] !== true,
        userInvocable: meta['user-invocable'] !== false
      },
      metadata: { 'dsh-px-managed': true, 'dsh-px-role': roleId },
      version: createHash('sha256').update(raw).digest('hex')
    }
  }
  async list(roleId: string): Promise<PrivateSkill[]> {
    const root = this.directory(roleId)
    let names: string[]
    try {
      if (lstatSync(root).isSymbolicLink()) {
        throw new MemoryError('角色技能目录不能为链接', 409)
      }
      names = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && NAME.test(entry.name))
        .map((entry) => entry.name)
        .sort()
    } catch (error: unknown) {
      if (isEnoent(error)) {
        return []
      }
      throw error
    }
    if (names.length > 100) {
      throw new MemoryError('每个角色最多管理 100 个私有技能', 409)
    }
    return (await Promise.all(names.map((name) => this.read(roleId, name)))).filter(
      (skill): skill is PrivateSkill => Boolean(skill)
    )
  }
}

/** Register through an agent-scoped context, never on the global or shared preset layer. */
export function roleSkillProvider(
  files: RoleSkillFiles,
  owner: () => string | undefined,
  control: Pick<SkillProviderControl, 'signal'>
): SkillProvider {
  return {
    name: ROLE_SKILL_PROVIDER,
    list: async ({ signal }) => {
      control.signal.throwIfAborted()
      signal?.throwIfAborted()
      const id = owner()
      const candidates: SkillCandidate[] = id
        ? (await files.list(id)).map(({ content: _content, version, ...skill }) => ({
            ...skill,
            rank: 300,
            locator: { roleId: id, name: skill.name, version }
          }))
        : []
      control.signal.throwIfAborted()
      signal?.throwIfAborted()
      // The owner invalidates on identity/file changes and before prompt/catalog reads.
      // An incomplete catalog would let native consumers retain older private summaries.
      return { candidates: owner() === id ? candidates : [], complete: true }
    },
    get: async (candidate, { signal }) => {
      control.signal.throwIfAborted()
      signal?.throwIfAborted()
      const id = owner()
      const locator = isPlainRecord(candidate.locator) ? (candidate.locator as RoleSkillLocator) : undefined
      if (!id || locator?.roleId !== id || locator?.name !== candidate.name) {
        return
      }
      const skill = await files.read(id, candidate.name)
      control.signal.throwIfAborted()
      signal?.throwIfAborted()
      if (owner() !== id) {
        return
      }
      if (!skill || skill.version !== locator.version) {
        return
      }
      const { version: _version, ...definition } = skill
      return definition
    }
  }
}

export function installRoleSkillProviders(ctx: unknown, store: MemoryStore, home: string): () => void {
  const hostCtx = ctx as RoleSkillHostContext
  const files = new RoleSkillFiles(home)
  const mounted = new Map<RoleSkillAgent, DisposableFiber>()
  const controls = new Map<RoleSkillAgent, SkillProviderControl>()
  const invalidate = () => {
    for (const control of controls.values()) {
      control.invalidate()
    }
  }
  const root = join(home, 'storages', 'dsh-px-role-skills')
  mkdirSync(root, { recursive: true })
  const watcher = watch(root, { recursive: true }, invalidate)
  watcher.unref()
  watcher.on('error', (error) => {
    invalidate()
    hostCtx.logger?.warn?.('角色技能目录监听失败，模型请求与界面读取仍会重新核对：%s', String(error))
  })
  const unsubscribe = store.subscribe(invalidate)
  const provided = hostCtx.provide('pxRoleSkills', { invalidate })
  const injection = hostCtx.inject(['skills', 'agents'], (host) => {
    const mount = (agent: RoleSkillAgent | undefined) => {
      if (!agent?.ctx?.inject || mounted.has(agent)) {
        return
      }
      const registration = agent.ctx.inject(['skills'], (scoped) =>
        scoped.skills.registerProvider((control: SkillProviderControl) => {
          controls.set(agent, control)
          return roleSkillProvider(
            files,
            () => {
              const state = store.read()
              const binding = state.bindings[agent.session.id]
              const role = state.roles.find((p) => p.id === binding?.roleId)
              if (
                !binding ||
                binding.pending ||
                binding.purpose ||
                publicSession(binding) ||
                role?.archived
              ) {
                return
              }
              return role?.id
            },
            control
          )
        })
      )
      mounted.set(agent, registration)
    }
    return host.effect(function* () {
      yield host.on('agent/created', (({ agent }: { agent: RoleSkillAgent }) => {
        mount(agent)
      }) as (...args: never[]) => unknown)
      yield host.on(
        'system-prompt/assemble',
        (async (_assembly: unknown, context: { agent?: RoleSkillAgent }, next: () => Promise<unknown>) => {
          if (context.agent) {
            mount(context.agent)
            await mounted.get(context.agent)?.await?.()
            controls.get(context.agent)?.invalidate()
          }
          return next()
        }) as (...args: never[]) => unknown,
        { prepend: true }
      )
      yield host.on('agent/disposed', (({ agent }: { agent: RoleSkillAgent }) => {
        const fiber = mounted.get(agent)
        mounted.delete(agent)
        controls.delete(agent)
        if (fiber) {
          try {
            void Promise.resolve(fiber.dispose()).catch((error) => {
              hostCtx.logger?.warn?.('角色技能提供器卸载异常：%s', String(error))
            })
          } catch (error) {
            hostCtx.logger?.warn?.('角色技能提供器卸载异常：%s', String(error))
          }
        }
      }) as (...args: never[]) => unknown)
      for (const agent of host.agents.list()) {
        mount(agent)
      }
      yield async () => {
        const pending = [...mounted.values()].map((fiber) => fiber.dispose())
        mounted.clear()
        controls.clear()
        await Promise.all(pending)
      }
    }, 'memory: native role skill providers')
  })
  return () => {
    watcher.close()
    unsubscribe()
    if (typeof provided === 'function') {
      provided()
    }
    return injection.dispose()
  }
}
