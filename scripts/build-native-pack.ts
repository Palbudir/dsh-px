/** Assemble a native installable bundle from release files and a verified upstream archive. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { repoRoot } from './paths'
import { copyBundlePayload } from '../src/shared/bundle-payload'
import { MANAGED_PLUGIN_NAMES, PACK_VERSION, PRODUCT_CATALOG } from '../src/shared/plugin-catalog'
import {
  patchSidebarAuthentication,
  patchSidebarClientTransport,
  patchSidebarHtmlRenderer,
  SIDEBAR_AUTH_SOURCE
} from '../src/patches/sidebar-auth-compatibility'
import { buildDistribution } from './pack-distribution'
import { stageComputerDriver } from './stage-computer-driver'
import { validCommunityList, type CommunityBundle } from '../src/shared/distribution'
import { stageQqCommunity } from './stage-qq-community'
import { stageImCommunity } from './stage-im-community'

const root = repoRoot()
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
  windowsHide: true
}).trim()
const sourceDirty =
  execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true
  }).trim().length > 0
const destination = process.argv[2]
if (!destination || destination.startsWith('--'))
  throw new Error('Usage: build-native-pack <new output directory> [--candidate | --expect-head=<sha>]')
const catalog = JSON.parse(readFileSync(join(root, 'config/native-pack.json'), 'utf8'))
const candidate = process.argv.includes('--candidate')
const expectedHead = process.argv
  .find((arg) => arg.startsWith('--expect-head='))
  ?.slice('--expect-head='.length)
// A release Pack must describe exactly one reviewed, clean commit; validation stays in --candidate.
if (!candidate) {
  if (
    !PRODUCT_CATALOG.pack.hostVersions.includes(catalog.hostVersion) ||
    PRODUCT_CATALOG.desktop.hostVersion !== catalog.hostVersion
  )
    throw new Error('Native host is not the active product contract')
  if (sourceDirty)
    throw new Error('Release Pack requires a clean checkout; use --candidate only for isolated validation')
  if (!expectedHead || !/^[a-f0-9]{40}$/.test(expectedHead) || expectedHead !== sourceCommit)
    throw new Error('Release Pack requires --expect-head=<exact SHA> equal to the checked-out HEAD')
}
execFileSync(process.execPath, [join(root, 'scripts/build-plugins.mjs')], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true
})
const communityCatalog = JSON.parse(readFileSync(join(root, 'config/community-plugins.json'), 'utf8'))
if (communityCatalog.schemaVersion !== 1 || !validCommunityList(communityCatalog.bundles))
  throw Error('Invalid community bundle catalog')
const output = resolve(destination)
// Fail instead of overwriting artifacts or another test run.
mkdirSync(output, { recursive: false })
const bundle = join(output, 'package')
mkdirSync(bundle)
const sidebar = SIDEBAR_AUTH_SOURCE
const url = `https://registry.npmjs.org/${sidebar.name}/-/${sidebar.name}-${sidebar.version}.tgz`
const cachedArchive = process.argv
  .find((arg) => arg.startsWith('--sidebar-archive='))
  ?.slice('--sidebar-archive='.length)
async function downloadSource(): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) })
  if (!response.ok) throw new Error(`Sidebar download failed: ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}
const archive = cachedArchive ? readFileSync(resolve(cachedArchive)) : await downloadSource()
if ('sha512-' + createHash('sha512').update(archive).digest('base64') !== sidebar.integrity)
  throw new Error('Sidebar registry archive integrity mismatch')
const archivePath = join(output, 'sidebar-source.tgz')
writeFileSync(archivePath, archive, { flag: 'wx' })
const source = join(output, 'upstream')
mkdirSync(source)
execFileSync('tar', ['-xzf', '../sidebar-source.tgz'], { cwd: source, windowsHide: true })
const modules = join(bundle, 'node_modules')
mkdirSync(modules)
// Bundled members do not install their own dependencies, so the aggregate declares them.
const memberDependencies: Record<string, string> = {}
for (const name of MANAGED_PLUGIN_NAMES) {
  const directory = join(root, 'packages', name)
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  if (manifest.name !== name || manifest.version !== PACK_VERSION) throw new Error(`Wrong member: ${name}`)
  for (const [dependency, version] of Object.entries<string>(manifest.dependencies ?? {})) {
    const declared = memberDependencies[dependency] ?? catalog.dependencies[dependency]
    if (declared !== undefined && declared !== version)
      throw new Error(`Conflicting ${dependency} versions: ${declared} and ${version}`)
    memberDependencies[dependency] = version
  }
  copyBundlePayload(directory, join(modules, name))
}
await stageComputerDriver(
  join(modules, 'dsh-px-computer'),
  join(output, 'computer-driver-source'),
  process.argv
    .find((arg) => arg.startsWith('--computer-driver-archive='))
    ?.slice('--computer-driver-archive='.length)
)
execFileSync(
  process.execPath,
  [
    join(root, 'scripts/build-input-bridge.mjs'),
    join(modules, 'dsh-px-computer', 'native', 'minecraft-input')
  ],
  { windowsHide: true, stdio: 'inherit' }
)
const sidebarDirectory = join(modules, sidebar.name)
renameSync(join(source, 'package'), sidebarDirectory)
const sidebarManifest = JSON.parse(readFileSync(join(sidebarDirectory, 'package.json'), 'utf8'))
if (sidebarManifest.name !== sidebar.name || sidebarManifest.version !== sidebar.version)
  throw new Error('Sidebar identity mismatch')
const patched = patchSidebarAuthentication(readFileSync(join(sidebarDirectory, 'lib/index.js'), 'utf8'))
writeFileSync(join(sidebarDirectory, 'lib/index.js'), patched.code)
writeFileSync(
  join(sidebarDirectory, 'lib/client.js'),
  patchSidebarClientTransport(readFileSync(join(sidebarDirectory, 'lib/client.js'), 'utf8')).code
)
writeFileSync(
  join(sidebarDirectory, 'lib/client-editor.js'),
  patchSidebarHtmlRenderer(readFileSync(join(sidebarDirectory, 'lib/client-editor.js'), 'utf8')).code
)
const members = [...MANAGED_PLUGIN_NAMES, sidebar.name]
// Native module discovery requires exact package names for client halves.
const exports: Record<string, string> = {
  '.': './index.js',
  './package.json': './package.json',
  './cordis.patch.yml': './cordis.patch.yml',
  './locale/*.json': './locale/*.json'
}
mkdirSync(join(bundle, 'locale'))
writeFileSync(
  join(bundle, 'locale/zh.json'),
  JSON.stringify({
    meta: {
      title: 'DSH-PX 插件整合包',
      description: '工作区、原生任务与账本、记忆与知识、电脑操作、产物、批注及定时任务。'
    }
  }) + '\n'
)
writeFileSync(
  join(bundle, 'locale/en.json'),
  JSON.stringify({
    meta: {
      title: 'DSH-PX Pack',
      description:
        'Workspace, native tasks and ledger, memory and knowledge, computer use, artifacts, annotations and schedules.'
    }
  }) + '\n'
)
copyFileSync(join(modules, 'dsh-px-workspace/icon.svg'), join(bundle, 'icon.svg'))
copyFileSync(join(root, 'LICENSE'), join(bundle, 'LICENSE'))
const community = await Promise.all(
  communityCatalog.bundles.map(async (entry: CommunityBundle & { url: string; compatibility?: string }) => {
    const expected = `https://registry.npmjs.org/${entry.name}/-/${entry.name.split('/').at(-1)}-${entry.version}.tgz`
    if (entry.url !== expected) throw Error('Unexpected community archive source')
    const response = await fetch(entry.url, { signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw Error(`Community download failed: ${entry.name} ${response.status}`)
    const archive = Buffer.from(await response.arrayBuffer())
    if ('sha512-' + createHash('sha512').update(archive).digest('base64') !== entry.integrity)
      throw Error(`Community archive integrity mismatch: ${entry.name}`)
    if (entry.compatibility !== undefined) {
      if (entry.name === '@xmanrui/dsh-im' && entry.compatibility === 'im-mode-v1')
        return stageImCommunity(archive, join(output, 'im-community-source'))
      if (entry.name !== 'dsh-onebot-qq' || entry.compatibility !== 'qq-v1')
        throw Error('Unknown community compatibility adapter')
      return stageQqCommunity(archive, join(output, 'qq-community-source'))
    }
    return {
      archive,
      metadata: {
        name: entry.name,
        version: entry.version,
        integrity: entry.integrity,
        ...(entry.defaults ? { defaults: entry.defaults } : {})
      }
    }
  })
)
buildDistribution(
  bundle,
  PACK_VERSION,
  catalog.dependencies,
  {
    candidate,
    sourceCommit,
    sourceDirty,
    hostVersion: catalog.hostVersion,
    upstreamCommit: catalog.upstreamCommit,
    protocolGeneration: PRODUCT_CATALOG.protocolGeneration
  },
  community
)
const dependencies = { ...catalog.dependencies, ...memberDependencies }
for (const name of MANAGED_PLUGIN_NAMES) dependencies[name] = PACK_VERSION
dependencies[sidebar.name] = sidebar.version
writeFileSync(
  join(bundle, 'package.json'),
  JSON.stringify(
    {
      name: 'dsh-px-pack',
      version: PACK_VERSION,
      private: true,
      type: 'module',
      main: 'index.js',
      license: 'MIT',
      description:
        'DSH-PX: workspace, task continuity, memory, knowledge and computer use for native DSH hosts.',
      icon: './icon.svg',
      exports,
      dependencies,
      bundledDependencies: members,
      peerDependencies: catalog.peerDependencies,
      peerDependenciesMeta: catalog.peerDependenciesMeta,
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dshPx: {
        candidate,
        sourceCommit,
        sourceDirty,
        hostVersion: catalog.hostVersion,
        upstreamCommit: catalog.upstreamCommit,
        protocolGeneration: PRODUCT_CATALOG.protocolGeneration,
        distribution: './distribution.json',
        patches: [sidebar]
      }
    },
    null,
    2
  ) + '\n'
)
// The native manager refreshes package resolution before the next Host boot.
writeFileSync(
  join(bundle, 'cordis.patch.yml'),
  members
    .map((name) =>
      name === sidebar.name
        ? `- insert:\n    - id: better-sidebar\n      name: ${name}\n`
        : readFileSync(join(modules, name, 'cordis.patch.yml'), 'utf8').trimEnd() + '\n'
    )
    .join('\n')
)
writeFileSync(join(bundle, 'index.js'), 'export function apply() {}\n')
copyFileSync(join(root, 'LICENSE'), join(bundle, 'LICENSE'))
const artifactName = `dsh-px-pack-${PACK_VERSION}.tgz`,
  artifact = join(output, artifactName)
// Relative names keep GNU tar from reading a Windows drive-letter colon as a remote host.
execFileSync('tar', ['-czf', artifactName, 'package'], { cwd: output, windowsHide: true })
const bytes = readFileSync(artifact)
writeFileSync(
  join(output, 'artifact.json'),
  JSON.stringify(
    {
      version: PACK_VERSION,
      candidate,
      sourceCommit,
      sourceDirty,
      hostVersion: catalog.hostVersion,
      upstreamCommit: catalog.upstreamCommit,
      protocolGeneration: PRODUCT_CATALOG.protocolGeneration,
      // A file name only: published metadata must not carry build-machine paths.
      artifact: artifactName,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sha512: createHash('sha512').update(bytes).digest('base64')
    },
    null,
    2
  ) + '\n'
)
console.log(`Native Pack prepared: ${artifact}`)
