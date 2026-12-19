import { isMap, isSeq, parseDocument } from 'yaml'
import { FEATURE_BUNDLES, FOUNDATION_PLUGINS } from '../shared/distribution'

export interface ChannelsPatchMigrationOptions {
  channelsOwned: boolean
  qqRetiredOwned: boolean
  qqRemovedIn09: boolean
  qqWasDisabled: boolean
  retiredOwned?: string[]
}

function parsePatchDocument(text: string) {
  const doc = parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }]
  })
  if (doc.errors.length > 0) {
    throw Error('Profile patch cannot be migrated')
  }
  return doc
}

function matchesPackageOwner(name: unknown, pkgName: string): boolean {
  if (typeof name !== 'string') {
    return false
  }
  if (name === pkgName) {
    return true
  }
  return name.replaceAll('\\', '/').endsWith(`/node_modules/${pkgName}/lib/index.js`)
}

export function migratePatch(
  text: string,
  bundles: string[],
  owned: Set<string>,
  packEnabled: boolean
): string {
  const doc = parsePatchDocument(text)
  if (doc.contents === null) {
    return text
  }
  if (!isSeq(doc.contents)) {
    throw Error('Profile patch must be a sequence')
  }
  const names = new Set<string>([
    ...FOUNDATION_PLUGINS,
    ...FEATURE_BUNDLES.filter((name) => name !== 'dsh-px-files'),
    'dsh-better-sidebar'
  ])
  let changed = false
  const switches = new Map<string, Array<{ index: number; value: unknown }>>()
  for (const [index, row] of doc.contents.items.entries()) {
    if (!isMap(row)) {
      continue
    }
    const id = doc.getIn([index, 'id'])
    const name = doc.getIn([index, 'name'])
    const expected = id === 'better-sidebar' ? 'dsh-better-sidebar' : id
    if (typeof name === 'string' && typeof expected === 'string' && names.has(expected)) {
      const normalizedPath = name.replaceAll('\\', '/')
      if (normalizedPath.endsWith(`/node_modules/${expected}/lib/index.js`)) {
        doc.setIn([index, 'name'], expected)
        changed = true
      }
    }
    const mapped = expected === 'dsh-better-sidebar' ? 'dsh-px-files' : expected
    const normalized = doc.getIn([index, 'name'])
    if (
      typeof mapped === 'string' &&
      owned.has(mapped) &&
      (normalized === undefined || normalized === expected) &&
      row.has('disabled')
    ) {
      switches.set(mapped, [
        ...(switches.get(mapped) ?? []),
        { index, value: doc.getIn([index, 'disabled']) }
      ])
    }
  }
  for (const [feature, rows] of switches) {
    if (rows.some((row) => typeof row.value !== 'boolean')) {
      continue
    }
    if (rows.at(-1)!.value === true || !packEnabled) {
      const at = bundles.indexOf(feature)
      if (at >= 0) {
        bundles.splice(at, 1)
      }
    } else if (!bundles.includes(feature)) {
      bundles.push(feature)
    }
    for (const row of rows) {
      doc.deleteIn([row.index, 'disabled'])
    }
    changed = true
  }
  return changed ? String(doc) : text
}

export function migrateChannelsUpgradePatch(text: string, opts: ChannelsPatchMigrationOptions): string {
  const retiredBuiltIns = new Set<string>(
    (opts.retiredOwned ?? []).filter((n) => n === 'dsh-px-schedules' || n === 'dsh-px-artifacts')
  )
  if (!opts.channelsOwned && retiredBuiltIns.size === 0) {
    return text
  }
  const preserveQqDisabled =
    opts.channelsOwned && ((opts.qqRetiredOwned && opts.qqWasDisabled) || opts.qqRemovedIn09)
  const doc = parsePatchDocument(text)
  if (doc.contents === null) {
    if (!preserveQqDisabled) {
      return text
    }
    return '- id: dsh-px-qq\n  disabled: true\n'
  }
  if (!isSeq(doc.contents)) {
    throw Error('Profile patch must be a sequence')
  }
  let changed = false
  if (retiredBuiltIns.size > 0) {
    for (let index = doc.contents.items.length - 1; index >= 0; index--) {
      const row = doc.contents.items[index]
      if (!isMap(row) || row.has('insert')) {
        continue
      }
      const id = doc.getIn([index, 'id'])
      const name = doc.getIn([index, 'name'])
      if (
        typeof id === 'string' &&
        retiredBuiltIns.has(id) &&
        (name === undefined || matchesPackageOwner(name, id))
      ) {
        doc.contents.items.splice(index, 1)
        changed = true
      }
    }
  }
  if (!opts.channelsOwned) {
    return changed ? String(doc) : text
  }
  let lastQqRowIndex = -1
  let lastQqDisabled: unknown = undefined
  for (const [index, row] of doc.contents.items.entries()) {
    if (!isMap(row) || row.has('insert')) {
      continue
    }
    const id = doc.getIn([index, 'id'])
    const name = doc.getIn([index, 'name'])
    if (id === 'dsh-px-channel-settings' && matchesPackageOwner(name, 'dsh-px-workbench')) {
      doc.setIn([index, 'name'], 'dsh-px-channels')
      changed = true
    }
    if (
      (opts.qqRetiredOwned || opts.qqRemovedIn09) &&
      (id === 'dsh-px-qq' || id === 'px-qq-audience') &&
      matchesPackageOwner(name, 'dsh-px-qq')
    ) {
      doc.setIn([index, 'name'], 'dsh-px-channels')
      changed = true
    }
    const effectiveName = doc.getIn([index, 'name'])
    if (id === 'dsh-px-qq' && (effectiveName === undefined || effectiveName === 'dsh-px-channels')) {
      lastQqRowIndex = index
      if (row.has('disabled')) {
        lastQqDisabled = doc.getIn([index, 'disabled'])
      }
    }
  }
  if (preserveQqDisabled && lastQqDisabled !== true) {
    if (doc.contents.items.length === 0) {
      doc.contents.flow = false
    }
    if (lastQqRowIndex >= 0) {
      doc.setIn([lastQqRowIndex, 'disabled'], true)
    } else {
      doc.add(doc.createNode({ id: 'dsh-px-qq', disabled: true }))
    }
    changed = true
  }
  return changed ? String(doc) : text
}

/**
 * pnpm 11 enforces strict dependency build approvals (`strict-dep-builds: true`).
 * `@deepseek-ai/dsh-feishu` depends on `@larksuite/cli`, whose postinstall script downloads a binary
 * from GitHub and already auto-downloads on demand when executed; setting `allowBuilds: { '@larksuite/cli': false }`
 * keeps Desktop provisioning offline-safe without overriding an explicit user `true`/`false` preference.
 */
export function migrateWorkspaceBuildPolicy(text: string): string {
  const doc = parseDocument(text)
  if (doc.errors.length > 0) {
    throw Error('Profile workspace configuration cannot be migrated')
  }
  const existing = doc.getIn(['allowBuilds', '@larksuite/cli'])
  if (typeof existing === 'boolean') {
    return text
  }
  if (!isMap(doc.contents)) {
    return "allowBuilds:\n  '@larksuite/cli': false\n"
  }
  if (!isMap(doc.get('allowBuilds', true))) {
    doc.set('allowBuilds', doc.createNode({ '@larksuite/cli': false }))
  } else {
    doc.setIn(['allowBuilds', '@larksuite/cli'], false)
  }
  return String(doc)
}
