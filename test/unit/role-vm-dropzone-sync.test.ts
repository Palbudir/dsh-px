import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { VmSpaceEvent } from '../../packages/shared/role-vm-contract'
import { RoleVmManager, type WslCommandRunner } from '../../packages/dsh-px-computer/src/vm-wsl-manager'

test('RoleVmManager syncs host inbox -> guest /root/dropzone/inbox with digest caching and pulls guest outbox -> host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-px-vm-sync-'))
  try {
    const fakeTar = join(dir, 'fake.tar')
    writeFileSync(fakeTar, 'tar-bytes', 'utf8')

    const guestInbox = new Map<string, string>()
    const guestOutbox = new Map<string, string>()
    let inboxPushCalls = 0

    const runner: WslCommandRunner = async (args, options) => {
      const joined = args.join(' ')
      const stdinText = options?.input?.toString('utf8') ?? ''
      const combined = `${joined}\n${stdinText}`
      if (joined.includes('cat > /root/dropzone/inbox/')) {
        inboxPushCalls++
        const fileName = /\/root\/dropzone\/inbox\/([A-Za-z0-9._-]+)/.exec(joined)?.[1] ?? ''
        guestInbox.set(fileName, stdinText)
        return { code: 0, stdout: '', stderr: '' }
      }
      if (combined.includes('for f in /root/dropzone/outbox/*')) {
        const lines: string[] = []
        for (const [name, content] of guestOutbox.entries()) {
          lines.push(`${name}\t${Buffer.byteLength(content, 'utf8')}`)
        }
        // Include an invalid traversal name and an oversized entry to ensure they are filtered
        lines.push('../escape.txt\t12')
        lines.push(`huge.bin\t${5 * 1024 * 1024}`)
        return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' }
      }
      if (combined.includes('cat "/root/dropzone/outbox/')) {
        const fileName = /cat "\/root\/dropzone\/outbox\/([A-Za-z0-9._-]+)"/.exec(combined)?.[1] ?? ''
        return { code: 0, stdout: guestOutbox.get(fileName) ?? '', stderr: '' }
      }
      if (joined.includes('produce-outbox')) {
        guestOutbox.set('report.md', 'GENERATED_BY_GUEST_42')
        return { code: 0, stdout: `inbox=${guestInbox.get('brief.txt') ?? ''}`, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }

    const vm = new RoleVmManager(dir, runner, 'win32')
    const events: VmSpaceEvent[] = []
    vm.subscribeEvents((ev) => events.push(ev))

    await vm.provision('role-sync', fakeTar)
    vm.dropFile('role-sync', 'inbox', 'brief.txt', 'HOST_BRIEF_11')

    // First exec starts VM, pushes inbox file once, runs command, and pulls guest outbox
    const out1 = await vm.exec('role-sync', 'produce-outbox')
    assert.equal(out1.code, 0)
    assert.equal(out1.stdout, 'inbox=HOST_BRIEF_11')
    assert.equal(inboxPushCalls, 1)

    const pulled = vm.readDropzone('role-sync', 'outbox', 'report.md')
    assert.equal(pulled.content, 'GENERATED_BY_GUEST_42')
    assert.ok(
      events.some((ev) => ev.kind === 'dropzone-arrival' && ev.fileName === 'report.md'),
      'Pulling a new guest outbox file must emit dropzone-arrival event'
    )
    const listing = vm.listDropzone('role-sync')
    assert.deepEqual(
      listing.outbox.map((item) => item.name),
      ['report.md'],
      'Invalid filenames and oversized >4MB files must be filtered out'
    )

    // Second exec with unchanged inbox skips redundant push (digest cached)
    await vm.exec('role-sync', 'echo noop')
    assert.equal(inboxPushCalls, 1, 'Unchanged host inbox must not be re-pushed on every exec')

    // Updating inbox file while running triggers a new push on syncDropzone
    guestOutbox.set('summary.txt', 'SECOND_GUEST_FILE')
    vm.dropFile('role-sync', 'inbox', 'brief.txt', 'HOST_BRIEF_22')
    const synced = await vm.syncDropzone('role-sync')
    assert.equal(guestInbox.get('brief.txt'), 'HOST_BRIEF_22')
    assert.equal(inboxPushCalls, 2)
    assert.deepEqual(
      synced.outbox.map((item) => item.name),
      ['report.md', 'summary.txt']
    )

    await vm.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RoleVmManager syncDropzone rejects guest outbox symlink (exit code 2)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-px-vm-sync-sym-'))
  try {
    const fakeTar = join(dir, 'fake.tar')
    writeFileSync(fakeTar, 'tar-bytes', 'utf8')
    const runner: WslCommandRunner = async (args, options) => {
      const combined = `${args.join(' ')}\n${options?.input?.toString('utf8') ?? ''}`
      if (combined.includes('for f in /root/dropzone/outbox/*')) {
        return { code: 2, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const vm = new RoleVmManager(dir, runner, 'win32')
    await vm.provision('role-sym', fakeTar)
    await vm.start('role-sym')
    await assert.rejects(() => vm.syncDropzone('role-sym'), /符号链接/)
    await vm.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
