import { join, dirname, resolve } from 'node:path'
import { lstat } from 'node:fs/promises'
import { MemoryError, publicSession } from '../persona/store'
import { service } from '../history/history'
import type { FileReference, KnowledgeCaller } from '../knowledge/knowledge'
import { personaSkillDirectory } from './persona-skills'

type SessionBindingParam = Parameters<typeof publicSession>[0]

interface NativeFsTarget {
  targetKey?: string
}

interface NativeFsService {
  resolve?: (path: string, options?: { cwd?: string }) => Promise<NativeFsTarget>
  stat?: (target: NativeFsTarget) => Promise<{ type?: string; version?: string | number } | undefined | null>
  processPath: (target: NativeFsTarget) => string
  readText: (target: NativeFsTarget) => Promise<string>
  contains: (parent: NativeFsTarget, target: NativeFsTarget) => boolean
  writeText?: (
    target: NativeFsTarget,
    content: string,
    precondition:
      { kind: 'replaceIfVersion'; version: string | number | undefined } | { kind: 'createIfAbsent' },
    encoding: undefined,
    policy: Record<string, unknown>
  ) => Promise<{ version?: string | number }>
}

interface NativeSkillItem {
  name: string
  path?: string
  description?: string
  content?: string
  source?: string
  invocation?: { modelInvocable?: boolean; userInvocable?: boolean }
}

interface NativeSkillsService {
  list?: (options: Record<string, unknown>) => Promise<NativeSkillItem[]>
  get?: (name: string, options: Record<string, unknown>) => Promise<NativeSkillItem | undefined>
}

interface NativeAgentLike {
  session?: unknown
  ctx?: { get?: (name: string) => unknown }
}

interface PersonaChannelIdentity {
  binding: SessionBindingParam & { pending?: boolean; purpose?: string }
  persona?: { id?: string; archived?: boolean }
}

interface SkillActionArgs {
  action?: unknown
  name?: unknown
  scope?: unknown
  description?: unknown
  body?: unknown
  enabled?: unknown
  expectedRoot?: unknown
  version?: unknown
  knowledge?: unknown
}

function resolveSkillServices(host: unknown, caller: KnowledgeCaller) {
  const agents = service(host, 'agents') as { get?: (id: string) => NativeAgentLike | undefined } | undefined
  return {
    skills: scopedService(host, caller, 'skills') as NativeSkillsService | undefined,
    fs: scopedService(host, caller, 'fs') as NativeFsService | undefined,
    agent: agents?.get?.(caller.sessionId)
  }
}

export function scopedService(host: unknown, caller: KnowledgeCaller, name: string): unknown {
  const agents = service(host, 'agents') as { get?: (id: string) => NativeAgentLike | undefined } | undefined
  const agent = agents?.get?.(caller.sessionId)
  if (agent?.ctx) {
    const presets = service(host, 'agentPresets') as
      { serviceFor?: (target: NativeAgentLike, serviceName: string) => unknown } | undefined
    const scoped = presets?.serviceFor?.(agent, name) ?? agent.ctx.get?.(name)
    if (scoped !== undefined) {
      return scoped
    }
  }
  return service(host, name)
}

export async function observeFile(
  host: unknown,
  caller: KnowledgeCaller,
  path: string
): Promise<FileReference | undefined> {
  if (typeof path !== 'string' || !path.trim() || path.length > 4096) {
    throw new MemoryError('文件路径无效')
  }
  const fs = scopedService(host, caller, 'fs') as NativeFsService | undefined
  if (!fs?.resolve || !fs?.stat) {
    throw new MemoryError('当前会话的原生文件服务不可用', 503)
  }
  const target = await fs.resolve(path, { cwd: caller.project })
  const info = await fs.stat(target)
  if (!info) {
    return undefined
  }
  if (info.type !== 'file') {
    throw new MemoryError('来源必须是文件')
  }
  return { path: fs.processPath(target), version: String(info.version), observedAt: new Date().toISOString() }
}

function skillName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
    throw new MemoryError('技能名需使用小写英文、数字和连字符')
  }
  return value
}

/** A human save may target one managed file, never a redirected ancestor or another persona. */
async function assertPrivateSkillPath(home: string, personaId: string, name: string): Promise<void> {
  const ownerRoot = personaSkillDirectory(home, personaId)
  for (const path of [
    join(home, 'storages'),
    join(home, 'storages', 'dsh-px-persona-skills'),
    ownerRoot,
    join(ownerRoot, name),
    join(ownerRoot, name, 'SKILL.md')
  ]) {
    try {
      if ((await lstat(path)).isSymbolicLink()) {
        throw new MemoryError('人格技能保存位置包含链接，请使用所属人格的受管目录', 409)
      }
    } catch (error: unknown) {
      const code =
        typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
      if (code !== 'ENOENT') {
        throw error
      }
    }
  }
}

/** Match the pinned native filesystem provider: nearest .git ancestor, otherwise the selected cwd. */
export async function nativeSkillProjectRoot(fs: unknown, cwd: string): Promise<string> {
  const nativeFs = fs as NativeFsService
  let current = resolve(cwd)
  for (;;) {
    try {
      if (
        nativeFs.resolve &&
        nativeFs.stat &&
        (await nativeFs.stat(await nativeFs.resolve(join(current, '.git'))))
      ) {
        return current
      }
    } catch {}
    const parent = dirname(current)
    if (parent === current) {
      return resolve(cwd)
    }
    current = parent
  }
}

async function frontmatter(raw: string): Promise<{ metadata: Record<string, unknown>; body: string }> {
  const { parse: parseYaml } = await import('yaml')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw)
  if (!match) {
    throw new MemoryError('技能没有标准 frontmatter')
  }
  const metadata: unknown = parseYaml(match[1])
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new MemoryError('技能元数据无效')
  }
  return { metadata: metadata as Record<string, unknown>, body: raw.slice(match[0].length) }
}

/** File adoption and provider discovery are distinct; report pending when the native cache has not caught up. */
export async function awaitSkillDiscovery(
  host: unknown,
  caller: KnowledgeCaller,
  expected: { name: string; path: string; content: string }
): Promise<'ready' | 'pending'> {
  const { skills, fs, agent } = resolveSkillServices(host, caller)
  if (!skills?.get || typeof expected?.content !== 'string') {
    return 'pending'
  }
  const parsed = await frontmatter(expected.content)
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const current = await skills.get(expected.name, {
        cwd: caller.project,
        ...(agent ? { scope: agent } : {})
      })
      let samePath = current?.path === expected.path
      if (!samePath && typeof current?.path === 'string' && fs?.resolve) {
        const [found, wanted] = await Promise.all([
          fs.resolve(current.path, { cwd: caller.project }),
          fs.resolve(expected.path, { cwd: caller.project })
        ])
        // Resolve both through the same native filesystem; do not lowercase paths
        // or compare content-version tokens that may be shared by different files.
        samePath =
          typeof found.targetKey === 'string' &&
          found.targetKey.length > 0 &&
          found.targetKey === wanted.targetKey
      }
      if (
        samePath &&
        current &&
        current.description === parsed.metadata.description &&
        current.content?.trim() === parsed.body.trim()
      ) {
        return 'ready'
      }
    } catch {
      return 'pending'
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  return 'pending'
}

/** All discovery/loading remains owned by the native registry; only explicit human edits write managed filesystem skills. */
export async function skillAction(
  host: unknown,
  caller: KnowledgeCaller,
  home: string,
  args: unknown
): Promise<Record<string, unknown>> {
  const input = args as SkillActionArgs
  const personaSkills = service(host, 'pxPersonaSkills') as { invalidate: () => void } | undefined
  personaSkills?.invalidate()
  const { skills, fs, agent } = resolveSkillServices(host, caller)
  if (!skills?.list || !skills?.get) {
    throw new MemoryError('原生 Skills 服务不可用', 503)
  }
  const options = { cwd: caller.project, ...(agent ? { scope: agent } : {}) }
  const identities = service(host, 'pxMemoryChannels') as
    { inspect?: (sessionId: string) => PersonaChannelIdentity | undefined } | undefined
  const identity = identities?.inspect?.(caller.sessionId)
  const privatePersona =
    identity?.binding &&
    !identity.binding.pending &&
    !identity.binding.purpose &&
    !publicSession(identity.binding) &&
    !identity.persona?.archived
      ? identity.persona?.id
      : undefined
  const projectRoot = caller.project && fs ? await nativeSkillProjectRoot(fs, caller.project) : undefined
  const directories = {
    project: projectRoot ? join(projectRoot, '.dsh', 'skills') : null,
    global: join(home, 'skills'),
    persona: privatePersona ? personaSkillDirectory(home, privatePersona) : null
  }
  if (input.action === 'list') {
    return { skills: await skills.list(options), directories }
  }
  const name = skillName(input.name)
  if (input.action === 'read') {
    const item = await skills.get(name, options)
    if (!item) {
      throw new MemoryError('原生技能不存在', 404)
    }
    let version: string | number | undefined
    let managed = false
    if (item.path && fs?.resolve && fs.stat) {
      const target = await fs.resolve(item.path, { cwd: caller.project })
      version = (await fs.stat(target))?.version
      try {
        managed = (await frontmatter(await fs.readText(target))).metadata['dsh-px-managed'] === true
      } catch {}
    }
    return {
      skill: item,
      version,
      managed: managed && ['project-dsh', 'user-dsh', 'persona-private'].includes(item.source ?? ''),
      directories
    }
  }
  if (
    input.action !== 'save' ||
    typeof input.scope !== 'string' ||
    !['project', 'global', 'persona'].includes(input.scope)
  ) {
    throw new MemoryError('技能操作或范围无效')
  }
  if (!fs?.writeText || !fs.resolve || !fs.stat) {
    throw new MemoryError('原生文件写入服务不可用', 503)
  }
  const sandbox = scopedService(host, caller, 'sandboxPolicy') as
    { resolve?: (spec: { session: unknown }) => Record<string, unknown> } | undefined
  if (!agent || !sandbox?.resolve) {
    throw new MemoryError('当前会话的原生文件权限暂不可用，请重新打开会话', 503)
  }
  const policy = sandbox.resolve({ session: agent.session })
  const manualPrivateSave = input.scope === 'persona' && caller.actor === 'human'
  if (input.scope === 'persona' && !privatePersona) {
    throw new MemoryError('当前会话不能编辑人格私有技能', 403)
  }
  if (input.scope === 'project' && !caller.project) {
    throw new MemoryError('项目技能需要当前项目')
  }
  if (
    typeof input.description !== 'string' ||
    !input.description.trim() ||
    input.description.length > 1000 ||
    typeof input.body !== 'string' ||
    !input.body.trim() ||
    input.body.length > 64000 ||
    typeof input.enabled !== 'boolean'
  ) {
    throw new MemoryError('请填写有效的技能说明、正文和启用状态')
  }
  const base =
    input.scope === 'project'
      ? directories.project!
      : input.scope === 'persona'
        ? directories.persona!
        : directories.global
  const path = join(base, name, 'SKILL.md')
  if (input.expectedRoot !== base) {
    throw new MemoryError('技能目录已变化，请刷新列表并确认保存位置', 409)
  }
  const [parent, target] = await Promise.all([
    fs.resolve(base, { cwd: caller.project }),
    fs.resolve(path, { cwd: caller.project })
  ])
  if (!fs.contains(parent, target)) {
    throw new MemoryError('技能路径超出受管目录')
  }
  if (input.scope === 'project' && !fs.contains(await fs.resolve(projectRoot!), target)) {
    throw new MemoryError('技能路径不在项目内')
  }
  const info = await fs.stat(target)
  if (info) {
    if (info.type !== 'file' || !input.version || info.version !== input.version) {
      throw new MemoryError('技能文件已变化，请重新读取', 409)
    }
    const existing = (await frontmatter(await fs.readText(target))).metadata
    if (existing['dsh-px-managed'] !== true) {
      throw new MemoryError('此技能由其他来源管理，请使用原文件编辑入口', 409)
    }
    if (input.scope === 'persona' && existing['dsh-px-persona'] !== privatePersona) {
      throw new MemoryError('技能不属于本会话人格', 403)
    }
  } else if (input.version) {
    throw new MemoryError('原技能文件已不存在，请刷新', 409)
  }
  const metadata = {
    name,
    description: input.description.trim(),
    'disable-model-invocation': !input.enabled,
    'user-invocable': input.enabled,
    'dsh-px-managed': true,
    ...(input.scope === 'persona' ? { 'dsh-px-persona': privatePersona } : {}),
    ...(input.knowledge ? { 'dsh-px-knowledge': input.knowledge } : {})
  }
  const { stringify: stringifyYaml } = await import('yaml')
  let result: { version?: string | number }
  try {
    let writeTarget = target
    if (manualPrivateSave) {
      await assertPrivateSkillPath(home, privatePersona!, name)
      writeTarget = await fs.resolve(path, { cwd: caller.project })
      if (!target.targetKey || target.targetKey !== writeTarget.targetKey) {
        throw new MemoryError('技能保存位置已变化，请刷新后核对', 409)
      }
    }
    if (input.scope === 'persona') {
      const fresh = identities?.inspect?.(caller.sessionId)
      if (
        !fresh ||
        fresh.persona?.id !== privatePersona ||
        fresh.persona?.archived ||
        publicSession(fresh.binding)
      ) {
        throw new MemoryError('人格或资料范围已经改变，草稿未写入', 409)
      }
    }
    result = await fs.writeText(
      writeTarget,
      '---\n' + stringifyYaml(metadata) + '---\n\n' + input.body.trim() + '\n',
      info ? { kind: 'replaceIfVersion', version: info.version } : { kind: 'createIfAbsent' },
      undefined,
      // Per-call native policy only. The authenticated settings handler supplies actor;
      // neither request-body fields nor model calls can change the session policy.
      manualPrivateSave ? { ...policy, mode: 'danger-full-access' } : policy
    )
  } catch (error: unknown) {
    if (error instanceof Error && (error as { code?: unknown }).code === 'FS_SANDBOX_DENIED') {
      throw new MemoryError(
        '当前会话的原生文件权限不允许写入此技能目录。请改用允许的项目目录，或在会话访问模式中明确授权后重试；草稿仍保留。',
        403
      )
    }
    throw error
  }
  let discovery = 'pending'
  personaSkills?.invalidate()
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const listed = (await skills.list(options)).find(
        (s) => s.name === name && s.path === fs.processPath(target)
      )
      if (
        listed &&
        listed.invocation?.modelInvocable === input.enabled &&
        listed.invocation?.userInvocable === input.enabled
      ) {
        discovery = 'ready'
        break
      }
    } catch {
      break
    }
    await new Promise((done) => setTimeout(done, 80))
  }
  return {
    saved: true,
    name,
    path: fs.processPath(target),
    version: result.version,
    enabled: input.enabled,
    discovery
  }
}
