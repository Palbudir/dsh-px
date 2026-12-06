import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RoleVmManager, type WslCommandRunner } from '../../packages/dsh-px-computer/src/vm-wsl-manager'
import type { VmSpaceEvent } from '../../packages/shared/role-vm-contract'

test('RoleVmManager enforces WSL2 isolation config, takeover pause, dropzone safety, and snapshot/restore', async () => {
  const root = join(tmpdir(), `dsh-px-vm-test-${randomUUID()}`)
  const rootfs = join(root, 'golden-rootfs.tar')
  mkdirSync(root, { recursive: true })
  writeFileSync(rootfs, 'synthetic-tar-archive', 'utf8')

  const calls: Array<{ args: string[]; input?: string }> = []
  const runner: WslCommandRunner = async (args, opts) => {
    calls.push({ args, input: opts?.input?.toString('utf8') })
    if (args[0] === '--version') {
      return { code: 0, stdout: 'WSL 版本: 3.0.5.0\n内核版本: 6.18.58.1-1\n', stderr: '' }
    }
    if (args[0] === '--export') {
      writeFileSync(args[2], 'snapshot-tar-bytes', 'utf8')
      return { code: 0, stdout: '', stderr: '' }
    }
    if (args.includes('sh')) {
      return { code: 0, stdout: 'guest-ok\n', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  try {
    const linuxMgr = new RoleVmManager(join(root, 'linux-vms'), runner, 'linux')
    const linuxHost = await linuxMgr.hostStatus()
    assert.equal(linuxHost.platformSupported, false)
    assert.equal(linuxHost.wslInstalled, false)

    const mgr = new RoleVmManager(join(root, 'win-vms'), runner, 'win32')
    const events: VmSpaceEvent[] = []
    const unsub = mgr.subscribeEvents((ev) => events.push(ev))

    const host = await mgr.hostStatus()
    assert.equal(host.platformSupported, true)
    assert.equal(host.wslInstalled, true)
    assert.match(host.wslVersion ?? '', /3\.0\.5\.0/)

    // Unprovisioned exec must fail closed.
    assert.equal(mgr.inspect('role-alpha').state, 'unprovisioned')
    await assert.rejects(() => mgr.exec('role-alpha', 'uname -a'), /尚未配置专属虚拟空间/)

    // Provision imports --version 2 and writes /etc/wsl.conf with automount=false & interop=false.
    const provisioned = await mgr.provision('role-alpha', rootfs)
    assert.equal(provisioned.state, 'stopped')
    const wslConfCall = calls.find((c) => c.args.includes('cat > /etc/wsl.conf'))
    assert.ok(wslConfCall, 'Must write /etc/wsl.conf during provision')
    assert.match(wslConfCall.input ?? '', /\[automount\]\nenabled = false/)
    assert.match(wslConfCall.input ?? '', /\[interop\]\nenabled = false/)
    assert.ok(calls.some((c) => c.args[0] === '--terminate' && c.args[1] === provisioned.distroName))

    // Exec auto-starts stopped VM and runs bounded command.
    const out = await mgr.exec('role-alpha', 'echo hi', { cwd: '/workspace' })
    assert.equal(out.code, 0)
    assert.equal(out.stdout, 'guest-ok\n')
    assert.equal(mgr.inspect('role-alpha').state, 'running')

    // Takeover pauses model exec and emits takeover-requested; returnControl resumes running.
    mgr.requestTakeover('role-alpha', '需要用户完成网页二次验证')
    assert.equal(mgr.inspect('role-alpha').state, 'taken-over')
    await assert.rejects(() => mgr.exec('role-alpha', 'ls'), /正在接管/)
    mgr.returnControl('role-alpha', '登录已完成')
    assert.equal(mgr.inspect('role-alpha').state, 'running')

    // Safe dropzone read/write and path-traversal rejection.
    mgr.dropFile('role-alpha', 'inbox', 'brief.md', '# 任务说明')
    const listed = mgr.listDropzone('role-alpha')
    assert.deepEqual(
      listed.inbox.map((f) => f.name),
      ['brief.md']
    )
    assert.equal(mgr.readDropzone('role-alpha', 'inbox', 'brief.md').content, '# 任务说明')
    assert.throws(() => mgr.dropFile('role-alpha', 'inbox', '../escape.txt', 'bad'), /文件名无效/)
    assert.throws(() => mgr.dropFile('role-alpha', 'inbox', 'sub/file.txt', 'bad'), /文件名无效/)

    // Snapshot & restore re-applies isolation config.
    const snapped = await mgr.snapshot('role-alpha')
    assert.equal(snapped.snapshotAvailable, true)
    const restored = await mgr.restoreSnapshot('role-alpha')
    assert.equal(restored.state, 'stopped')
    assert.ok(calls.some((c) => c.args[0] === '--unregister' && c.args[1] === provisioned.distroName))

    assert.deepEqual(
      events.map((e) => e.kind),
      ['takeover-requested', 'takeover-returned', 'dropzone-arrival']
    )
    unsub()
    await mgr.dispose()
  } finally {
    rmSync(root, { recursive: true, force: false })
  }
})
