import { readFile } from 'node:fs/promises'
export { qqAtomicText } from '../../packages/shared/atomic-fs'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate before loading: a damaged mapping must never become an empty, writable replacement. */
export async function qqReadMetadata(
  file: string,
  kind: 'mapping' | 'retired' | 'switchable'
): Promise<string> {
  const text = await readFile(file, 'utf8')
  const id = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 300 && !/[\r\n\0]/.test(v)
  const chat = (v: string) => /^(private|group):[1-9]\d{4,19}$/.test(v)
  try {
    if (text.length > 4_000_000) {
      throw Error('size')
    }
    const value: unknown = JSON.parse(text)
    if (kind === 'retired') {
      if (!Array.isArray(value) || !value.every(id)) {
        throw Error('retired')
      }
    } else {
      if (!isPlainObject(value)) {
        throw Error('object')
      }
      for (const [key, row] of Object.entries(value)) {
        if (!chat(key)) {
          throw Error('chat')
        }
        if (kind === 'switchable') {
          if (
            !Array.isArray(row) ||
            !row.every(
              (r: unknown) =>
                isPlainObject(r) &&
                id(r.id) &&
                typeof r.retiredAt === 'number' &&
                Number.isFinite(r.retiredAt)
            )
          ) {
            throw Error('list')
          }
        } else if (typeof row === 'string') {
          if (!id(row)) {
            throw Error('id')
          }
        } else if (
          !isPlainObject(row) ||
          !id(row.session) ||
          (row.interimOverride !== undefined && typeof row.interimOverride !== 'boolean') ||
          ['goal', 'workspacePath'].some((k) => row[k] !== undefined && typeof row[k] !== 'string')
        ) {
          throw Error('mapping')
        }
      }
    }
  } catch {
    throw Error('QQ 接续记录格式损坏，原文件已保留；请恢复记录后重新启用 QQ 组件')
  }
  return text
}
