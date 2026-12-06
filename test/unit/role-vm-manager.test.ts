import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RoleVmManager, type WslCommandRunner } from '../../packages/dsh-px-computer/src/vm-wsl-manager'
import { decodeWslBuffer, roleVmStorageDir } from '../../packages/dsh-px-computer/src/vm-wsl-runner'
import { createRoleVmTool } from '../../packages/dsh-px-computer/src/vm-environment-provider'
import { SessionStates } from '../../packages/dsh-px-computer/src/runtime'
import { SettingsStore } from '../../packages/dsh-px-computer/src/settings'
import type { ComputerHostContext } from '../../packages/dsh-px-computer/src/computer-tool-runtime'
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

    // Read-only listDropzone must not eagerly create directories for unprovisioned roles.
    const unprovDir = roleVmStorageDir(join(root, 'win-vms'), 'role-unprovisioned')
    assert.deepEqual(mgr.listDropzone('role-unprovisioned'), { inbox: [], outbox: [] })
    assert.equal(existsSync(unprovDir), false)

    // Unprovisioned exec must fail closed.
    assert.equal(mgr.inspect('role-alpha').state, 'unprovisioned')
    await assert.rejects(() => mgr.exec('role-alpha', 'uname -a'), /尚未配置专属虚拟空间/)

    // Provision imports --version 2 and writes /etc/wsl.conf with rm -f + automount=false & interop=false.
    const provisioned = await mgr.provision('role-alpha', rootfs)
    assert.equal(provisioned.state, 'stopped')
    const wslConfCall = calls.find((c) => c.args.includes('rm -f /etc/wsl.conf && cat > /etc/wsl.conf'))
    assert.ok(wslConfCall, 'Must safely unlink and write /etc/wsl.conf during provision')
    assert.match(wslConfCall.input ?? '', /\[automount\]\nenabled = false/)
    assert.match(wslConfCall.input ?? '', /\[interop\]\nenabled = false/)
    assert.ok(calls.some((c) => c.args[0] === '--terminate' && c.args[1] === provisioned.distroName))

    // Exec auto-starts stopped VM and runs bounded command; invalid cwd must be rejected.
    await assert.rejects(() => mgr.exec('role-alpha', 'pwd', { cwd: 'relative/path' }), /绝对路径/)
    await assert.rejects(() => mgr.exec('role-alpha', 'pwd', { cwd: '/tmp\nrm -rf' }), /绝对路径/)
    const out = await mgr.exec('role-alpha', 'echo hi', { cwd: '/workspace' })
    assert.equal(out.code, 0)
    assert.equal(out.stdout, 'guest-ok\n')
    assert.equal(mgr.inspect('role-alpha').state, 'running')

    // Takeover pauses model exec and blocks start() bypass; returnControl resumes running.
    mgr.requestTakeover('role-alpha', '需要用户完成网页二次验证')
    assert.equal(mgr.inspect('role-alpha').state, 'taken-over')
    await assert.rejects(() => mgr.exec('role-alpha', 'ls'), /正在接管/)
    await assert.rejects(() => mgr.start('role-alpha'), /人工接管状态/)
    mgr.returnControl('role-alpha', '登录已完成')
    assert.equal(mgr.inspect('role-alpha').state, 'running')

    // Safe dropzone read/write, box validation, reserved Windows names, and traversal rejection.
    mgr.dropFile('role-alpha', 'inbox', 'brief.md', '# 任务说明')
    const listed = mgr.listDropzone('role-alpha')
    assert.deepEqual(
      listed.inbox.map((f) => f.name),
      ['brief.md']
    )
    assert.equal(mgr.readDropzone('role-alpha', 'inbox', 'brief.md').content, '# 任务说明')
    assert.throws(() => mgr.dropFile('role-alpha', 'inbox', '../escape.txt', 'bad'), /文件名无效/)
    assert.throws(() => mgr.dropFile('role-alpha', 'inbox', 'sub/file.txt', 'bad'), /文件名无效/)
    assert.throws(() => mgr.dropFile('role-alpha', 'inbox', 'CON', 'bad'), /文件名无效/)
    assert.throws(() => mgr.dropFile('role-alpha', 'inbox', 'NUL.txt', 'bad'), /文件名无效/)
    assert.throws(
      () => mgr.readDropzone('role-alpha', '../..' as unknown as 'inbox', 'vm-state.json'),
      /交换区目录无效/
    )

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

test('RoleVmManager rolls back failed isolation provisioning and detects takeover races during startup', async () => {
  const root = join(tmpdir(), `dsh-px-vm-rollback-${randomUUID()}`)
  const rootfs = join(root, 'golden.tar')
  mkdirSync(root, { recursive: true })
  writeFileSync(rootfs, 'tar', 'utf8')

  try {
    // 1. Failed --terminate during isolation must trigger --unregister rollback.
    const rollbackCalls: string[][] = []
    const failTermRunner: WslCommandRunner = async (args) => {
      rollbackCalls.push(args)
      if (args[0] === '--terminate') {
        return { code: 1, stdout: '', stderr: 'terminate-failed' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const failMgr = new RoleVmManager(join(root, 'fail-vms'), failTermRunner, 'win32')
    await assert.rejects(() => failMgr.provision('role-fail', rootfs), /重载虚拟空间隔离配置失败/)
    assert.equal(failMgr.inspect('role-fail').state, 'unprovisioned')
    assert.ok(rollbackCalls.some((args) => args[0] === '--unregister'))

    // 2. Concurrent requestTakeover while exec() is auto-starting a stopped VM must abort exec.
    let mgr!: RoleVmManager
    const raceRunner: WslCommandRunner = async (args) => {
      if (args.includes('true')) {
        mgr.requestTakeover('role-race', '用户抢先接管')
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    mgr = new RoleVmManager(join(root, 'race-vms'), raceRunner, 'win32')
    await mgr.provision('role-race', rootfs)
    await assert.rejects(() => mgr.exec('role-race', 'whoami'), /接管/)
    assert.equal(mgr.inspect('role-race').state, 'taken-over')

    // 3. UTF-16LE vs UTF-8 buffer decoding.
    const utf16 = Buffer.from('WSL 2.0\n', 'utf16le')
    assert.equal(decodeWslBuffer(utf16, true), 'WSL 2.0\n')
    const binaryUtf8 = Buffer.from([0x61, 0x00, 0x62]) // odd length with NUL -> stays UTF-8
    assert.equal(decodeWslBuffer(binaryUtf8, false), 'a\x00b')
  } finally {
    rmSync(root, { recursive: true, force: false })
  }
})

test('createRoleVmTool enforces private-role scoping, box validation, pause tracking, and settings toggle', async () => {
  const root = join(tmpdir(), `dsh-px-vm-tool-${randomUUID()}`)
  mkdirSync(root, { recursive: true })
  try {
    const runner: WslCommandRunner = async () => ({ code: 0, stdout: 'WSL 2', stderr: '' })
    const mgr = new RoleVmManager(join(root, 'vms'), runner, 'win32')
    const settings = new SettingsStore(join(root, 'settings.json'))
    const states = new SessionStates()
    settings.change(0, (s) => {
      s.roleVm = true
    })

    const bindings: Record<string, unknown> = {
      'sess-private': {
        binding: { roleId: 'role-a' },
        role: { id: 'role-a', name: 'A' }
      },
      'sess-public': {
        binding: {
          roleId: 'role-a',
          channel: {
            provider: 'qq',
            accountId: 'acc',
            conversationId: 'group:1',
            access: 'public',
            publicInstructions: ''
          }
        },
        role: { id: 'role-a', name: 'A' }
      },
      'sess-mail': {
        binding: {
          roleId: 'role-a',
          channel: {
            provider: 'role-mail',
            accountId: 'local',
            conversationId: 'mail:1',
            access: 'owner',
            publicInstructions: ''
          }
        },
        role: { id: 'role-a', name: 'A' }
      },
      'sess-pending': {
        binding: { roleId: 'role-a', pending: true },
        role: { id: 'role-a', name: 'A' }
      },
      'sess-archived': {
        binding: { roleId: 'role-old' },
        role: { id: 'role-old', name: 'Old', archived: true }
      }
    }

    const fakeCtx = {
      get: (key: string) =>
        key === 'pxMemoryChannels' ? { inspect: (id: string) => bindings[id] } : undefined
    } as unknown as ComputerHostContext

    const tool = createRoleVmTool(fakeCtx, mgr, { settings, states })
    const ac = new AbortController()
    const runFor = (sessionId?: string) => ({
      signal: ac.signal,
      agent: sessionId ? { session: { id: sessionId } } : undefined
    })

    // Private session succeeds.
    const ok = JSON.parse(await tool.execute({ action: 'status' }, runFor('sess-private'))) as {
      vm: { roleId: string }
    }
    assert.equal(ok.vm.roleId, 'role-a')

    // Invalid box is rejected before touching disk.
    await assert.rejects(
      () =>
        tool.execute(
          { action: 'dropzone_read', box: '../..', fileName: 'settings.json' },
          runFor('sess-private')
        ),
      /交换区目录无效/
    )

    // Non-private / internal / pending / archived / unowned sessions are all refused.
    for (const badSession of [
      undefined,
      'sess-unknown',
      'sess-public',
      'sess-mail',
      'sess-pending',
      'sess-archived',
      'px-experience-11111111-1111-1111-1111-111111111111'
    ]) {
      await assert.rejects(
        () => tool.execute({ action: 'status' }, runFor(badSession)),
        /无权访问|需要在已绑定角色/
      )
    }

    // Session pause blocks role_vm calls.
    states.pause('sess-private')
    await assert.rejects(
      () => tool.execute({ action: 'status' }, runFor('sess-private')),
      /暂停本会话的电脑操作/
    )
    states.resume('sess-private')

    // Turning roleVm off blocks role_vm calls even if tool reference is retained.
    settings.change(settings.read().revision, (s) => {
      s.roleVm = false
    })
    await assert.rejects(() => tool.execute({ action: 'status' }, runFor('sess-private')), /面板关闭/)

    // Broken symlink rejection in dropzone (best-effort on platforms allowing symlinks).
    const inboxDir = join(roleVmStorageDir(join(root, 'vms'), 'role-a'), 'dropzone', 'inbox')
    mkdirSync(inboxDir, { recursive: true })
    let symlinkCreated = false
    try {
      symlinkSync(join(root, 'does-not-exist.txt'), join(inboxDir, 'broken.txt'))
      symlinkCreated = true
    } catch {
      /* Windows without Developer Mode may forbid symlink creation */
    }
    if (symlinkCreated) {
      assert.throws(() => mgr.readDropzone('role-a', 'inbox', 'broken.txt'), /符号链接/)
    }
  } finally {
    rmSync(root, { recursive: true, force: false })
  }
})
