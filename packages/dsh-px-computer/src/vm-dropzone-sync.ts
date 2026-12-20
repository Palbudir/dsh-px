import { createHash } from 'node:crypto'
import { isValidDropzoneFileName, type RoleVmDropzoneEntry } from '../../shared/role-vm-contract'
import {
  listDropzoneFiles,
  MAX_DROPZONE_BYTES,
  readDropzoneFile,
  writeDropzoneFile,
  type WslCommandRunner
} from './vm-wsl-runner'

const MAX_SYNC_FILES = 32
const SYNC_TIMEOUT_MS = 15_000
const PULL_READ_LIMIT = MAX_DROPZONE_BYTES + 1

const ENSURE_GUEST_DROPZONE_SCRIPT =
  'mkdir -p /root/dropzone/inbox /root/dropzone/outbox && [ ! -L /root/dropzone ] && [ ! -L /root/dropzone/inbox ] && [ ! -L /root/dropzone/outbox ]'

const LIST_GUEST_OUTBOX_STDIN = [
  '[ ! -L /root/dropzone ] && [ ! -L /root/dropzone/outbox ] || exit 2',
  '[ -d /root/dropzone/outbox ] || exit 0',
  'for f in /root/dropzone/outbox/*; do',
  '  [ -f "$f" ] && [ ! -L "$f" ] || continue',
  '  name="${f##*/}"',
  '  size=$(wc -c < "$f")',
  '  printf "%s\\t%s\\n" "$name" "$size"',
  'done',
  ''
].join('\n')

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function parseOutboxListing(stdout: string): Array<{ name: string; bytes: number }> {
  const results: Array<{ name: string; bytes: number }> = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    const tab = line.indexOf('\t')
    if (tab <= 0) {
      continue
    }
    const name = line.slice(0, tab).trim()
    const bytes = Number.parseInt(line.slice(tab + 1).trim(), 10)
    if (
      !isValidDropzoneFileName(name) ||
      !Number.isFinite(bytes) ||
      bytes < 0 ||
      bytes > MAX_DROPZONE_BYTES
    ) {
      continue
    }
    results.push({ name, bytes })
    if (results.length >= MAX_SYNC_FILES) {
      break
    }
  }
  return results
}

/**
 * Bidirectional Host <-> WSL2 Guest dropzone synchronizer.
 * Keeps WSL2 [automount] disabled while safely bridging regular non-symlink files
 * between host storages/dsh-px-computer/vms/<digest>/dropzone/{inbox,outbox}
 * and guest /root/dropzone/{inbox,outbox}.
 */
export class RoleVmDropzoneSync {
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly ensuredDirs = new Set<string>()
  private readonly pushedInboxDigests = new Map<string, Map<string, string>>()

  constructor(
    private readonly rootDir: string,
    private readonly runner: WslCommandRunner
  ) {}

  resetRole(roleId: string): void {
    this.ensuredDirs.delete(roleId)
    this.pushedInboxDigests.delete(roleId)
  }

  clearAll(): void {
    this.ensuredDirs.clear()
    this.pushedInboxDigests.clear()
    this.queues.clear()
  }

  private enqueue<T>(roleId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(roleId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(task)
    this.queues.set(roleId, next)
    const cleanup = () => {
      if (this.queues.get(roleId) === next) {
        this.queues.delete(roleId)
      }
    }
    next.then(cleanup, cleanup)
    return next
  }

  async pushInbox(roleId: string, distroName: string): Promise<number> {
    return this.enqueue(roleId, async () => {
      const hostListing = listDropzoneFiles(this.rootDir, roleId).inbox.slice(0, MAX_SYNC_FILES)
      let digestMap = this.pushedInboxDigests.get(roleId)
      if (!digestMap) {
        digestMap = new Map()
        this.pushedInboxDigests.set(roleId, digestMap)
      }
      const currentNames = new Set(hostListing.map((item) => item.name))
      for (const existing of [...digestMap.keys()]) {
        if (!currentNames.has(existing)) {
          digestMap.delete(existing)
        }
      }

      const toPush: Array<{ name: string; content: string; digest: string }> = []
      for (const item of hostListing) {
        if (item.bytes > MAX_DROPZONE_BYTES) {
          continue
        }
        let file: { name: string; content: string; bytes: number }
        try {
          file = readDropzoneFile(this.rootDir, roleId, 'inbox', item.name)
        } catch {
          continue
        }
        const digest = sha256Text(file.content)
        if (digestMap.get(item.name) !== digest) {
          toPush.push({ name: item.name, content: file.content, digest })
        }
      }

      if (this.ensuredDirs.has(roleId) && toPush.length === 0) {
        return 0
      }

      if (!this.ensuredDirs.has(roleId)) {
        const init = await this.runner(
          ['-d', distroName, '-u', 'root', '--', 'sh', '-c', ENSURE_GUEST_DROPZONE_SCRIPT],
          { timeoutMs: SYNC_TIMEOUT_MS }
        )
        if (init.code !== 0) {
          throw new Error(`初始化虚拟空间交换区目录失败：${init.stderr.trim() || init.stdout.trim()}`)
        }
        this.ensuredDirs.add(roleId)
      }

      let pushed = 0
      for (const file of toPush) {
        if (!isValidDropzoneFileName(file.name)) {
          throw new Error('交换区文件名无效')
        }
        const script = `[ ! -L /root/dropzone ] && [ ! -L /root/dropzone/inbox ] && rm -f /root/dropzone/inbox/${file.name} && cat > /root/dropzone/inbox/${file.name}`
        const res = await this.runner(['-d', distroName, '-u', 'root', '--', 'sh', '-c', script], {
          input: Buffer.from(file.content, 'utf8'),
          timeoutMs: SYNC_TIMEOUT_MS
        })
        if (res.code !== 0) {
          throw new Error(
            `同步文件至虚拟空间收件箱失败（${file.name}）：${res.stderr.trim() || res.stdout.trim()}`
          )
        }
        digestMap.set(file.name, file.digest)
        pushed++
      }
      return pushed
    })
  }

  async pullOutbox(roleId: string, distroName: string): Promise<RoleVmDropzoneEntry[]> {
    return this.enqueue(roleId, async () => {
      const listed = await this.runner(['-d', distroName, '-u', 'root', '--', 'sh'], {
        input: Buffer.from(LIST_GUEST_OUTBOX_STDIN, 'utf8'),
        timeoutMs: SYNC_TIMEOUT_MS
      })
      if (listed.code === 2) {
        throw new Error('虚拟空间发件箱路径包含符号链接，已拒绝同步')
      }
      if (listed.code !== 0) {
        return []
      }
      const candidates = parseOutboxListing(listed.stdout)
      if (candidates.length === 0) {
        return []
      }
      const arrived: RoleVmDropzoneEntry[] = []
      for (const candidate of candidates) {
        if (!isValidDropzoneFileName(candidate.name)) {
          continue
        }
        const readScript = `[ ! -L /root/dropzone ] && [ ! -L /root/dropzone/outbox ] && [ -f "/root/dropzone/outbox/${candidate.name}" ] && [ ! -L "/root/dropzone/outbox/${candidate.name}" ] && [ "$(wc -c < "/root/dropzone/outbox/${candidate.name}")" -le ${MAX_DROPZONE_BYTES} ] && cat "/root/dropzone/outbox/${candidate.name}"\n`
        const readRes = await this.runner(['-d', distroName, '-u', 'root', '--', 'sh'], {
          input: Buffer.from(readScript, 'utf8'),
          timeoutMs: SYNC_TIMEOUT_MS,
          maxCaptureBytes: PULL_READ_LIMIT
        })
        if (readRes.code !== 0 || readRes.truncated === true) {
          continue
        }
        const byteLength = Buffer.byteLength(readRes.stdout, 'utf8')
        if (byteLength > MAX_DROPZONE_BYTES) {
          continue
        }
        let unchanged = false
        try {
          const existing = readDropzoneFile(this.rootDir, roleId, 'outbox', candidate.name)
          unchanged = sha256Text(existing.content) === sha256Text(readRes.stdout)
        } catch {
          unchanged = false
        }
        if (unchanged) {
          continue
        }
        const entry = writeDropzoneFile(this.rootDir, roleId, 'outbox', candidate.name, readRes.stdout)
        arrived.push(entry)
      }
      return arrived
    })
  }
}
