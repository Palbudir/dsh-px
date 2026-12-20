import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryError } from '../role/store'
import { roleSkillDirectory } from './role-skills'

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** Verify ancestor chain contains no symlinks and role private skill directory stays within 100 skills. */
export function assertRoleSkillAdoptTarget(
  home: string,
  roleId: string,
  skillName: string,
  isUpdate: boolean
): void {
  if (!SKILL_NAME_RE.test(skillName) || skillName.length > 80) {
    throw new MemoryError('技能名无效')
  }
  const ownerRoot = roleSkillDirectory(home, roleId)
  const paths = [
    join(home, 'storages'),
    join(home, 'storages', 'dsh-px-role-skills'),
    ownerRoot,
    join(ownerRoot, skillName),
    join(ownerRoot, skillName, 'SKILL.md')
  ]
  for (const target of paths) {
    try {
      if (lstatSync(target).isSymbolicLink()) {
        throw new MemoryError('角色技能保存位置包含链接，请使用所属角色的受管目录', 409)
      }
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        throw error
      }
    }
  }
  if (!isUpdate) {
    try {
      const existing = readdirSync(ownerRoot, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory() && SKILL_NAME_RE.test(entry.name)
      )
      if (existing.length >= 100) {
        throw new MemoryError('每个角色最多管理 100 个私有技能', 409)
      }
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        throw error
      }
    }
  }
}

/**
 * Stamp PX ownership metadata (`dsh-px-managed: true` and optional `dsh-px-role`)
 * onto a Skill draft's YAML frontmatter prior to native adoption.
 */
export async function stampAdoptedSkillFrontmatter(
  rawContent: string,
  skillName: string,
  roleId: string | undefined
): Promise<string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(rawContent)
  if (!match) {
    throw new MemoryError('Skill 草稿缺少标准 frontmatter', 422)
  }
  const { parse, stringify } = await import('yaml')
  const parsed: unknown = parse(match[1])
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryError('Skill 草稿元数据无效', 422)
  }
  const meta = { ...(parsed as Record<string, unknown>) }
  const needsRoleStamp = roleId !== undefined
  const alreadyMatches =
    meta.name === skillName &&
    meta['dsh-px-managed'] === true &&
    (needsRoleStamp ? meta['dsh-px-role'] === roleId : meta['dsh-px-role'] === undefined)
  if (alreadyMatches) {
    return rawContent
  }
  meta.name = skillName
  meta['dsh-px-managed'] = true
  if (needsRoleStamp) {
    meta['dsh-px-role'] = roleId
  } else {
    delete meta['dsh-px-role']
  }
  const body = rawContent.slice(match[0].length).trim()
  if (!body) {
    throw new MemoryError('Skill 草稿正文不能为空', 422)
  }
  const stamped = '---\n' + stringify(meta) + '---\n\n' + body + '\n'
  if (stamped.length > 64000) {
    throw new MemoryError('Skill 草稿过长，未采纳', 422)
  }
  return stamped
}
