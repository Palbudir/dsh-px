import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ALPINE_3_21_PRESET,
  ensureRootfsPreset,
  listRoleVmPresets
} from '../../packages/dsh-px-computer/src/vm-rootfs-bootstrap'
import { launchTakeoverTerminal } from '../../packages/dsh-px-computer/src/vm-takeover-terminal'
import { RoleVmManager, type WslCommandRunner } from '../../packages/dsh-px-computer/src/vm-wsl-manager'

test('ensureRootfsPreset rejects tampered SHA-256 and leaves no partial file behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-px-vm-boot-'))
  try {
    let fetchCount = 0
    await assert.rejects(
      () =>
        ensureRootfsPreset(dir, 'alpine-3.21-x86_64', async () => {
          fetchCount++
          return Buffer.from('tampered-alpine-bytes', 'utf8')
        }),
      /SHA-256 校验不匹配/
    )
    assert.equal(fetchCount, 1)
    assert.equal(listRoleVmPresets(dir)[0]?.cached, false)
    assert.equal(existsSync(join(dir, '_cache', ALPINE_3_21_PRESET.fileName)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RoleVmManager bootstrapProvision reuses verified cache and runs seed script without network', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-px-vm-boot-ok-'))
  try {
    const fakeBytes = Buffer.from('verified-alpine-minirootfs-fixture', 'utf8')
    const origSha = ALPINE_3_21_PRESET.sha256
    const fakeSha = createHash('sha256').update(fakeBytes).digest('hex')
    // Mutate only inside try/finally to test positive SHA-256 verification and cache reuse offline
    ALPINE_3_21_PRESET.sha256 = fakeSha
    try {
      let fetchCalls = 0
      const wslCalls: string[][] = []
      const runner: WslCommandRunner = async (args) => {
        wslCalls.push(args)
        return { code: 0, stdout: '', stderr: '' }
      }
      const vm = new RoleVmManager(dir, runner, 'win32', {
        fetcher: async () => {
          fetchCalls++
          return fakeBytes
        }
      })

      const s1 = await vm.bootstrapProvision('role-alpha', 'alpine-3.21-x86_64')
      assert.equal(s1.state, 'stopped')
      assert.equal(fetchCalls, 1)
      assert.equal(vm.listPresets()[0]?.cached, true)
      assert.ok(wslCalls.some((c) => c[0] === '--import' && c.includes('--version') && c.includes('2')))
      assert.ok(wslCalls.some((c) => c.join(' ').includes('/etc/profile.d/px-role.sh')))

      // Second role reuses verified local cache with zero additional downloads
      const s2 = await vm.bootstrapProvision('role-beta', 'alpine-3.21-x86_64')
      assert.equal(s2.state, 'stopped')
      assert.equal(fetchCalls, 1)
      await vm.dispose()
    } finally {
      ALPINE_3_21_PRESET.sha256 = origSha
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openTakeoverTerminal validates distroName regex, enforces win32, and auto-transitions to taken-over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-px-vm-term-'))
  try {
    await assert.rejects(
      () => launchTakeoverTerminal('Ubuntu-24.04', 'role-a', 'win32'),
      /虚拟空间发行版名称无效/
    )
    await assert.rejects(
      () => launchTakeoverTerminal('px-vm-0123456789ab', 'role-a', 'linux'),
      /仅支持 Windows/
    )

    const fakeTar = join(dir, 'fake.tar')
    writeFileSync(fakeTar, 'tar-bytes', 'utf8')
    const launched: Array<{ distro: string; title: string }> = []
    const runner: WslCommandRunner = async () => ({ code: 0, stdout: '', stderr: '' })
    const vm = new RoleVmManager(dir, runner, 'win32', {
      terminalLauncher: async (distroName, title) => {
        launched.push({ distro: distroName, title })
        return { launched: true, detail: `launched ${distroName}` }
      }
    })
    await vm.provision('role-term', fakeTar)
    await vm.start('role-term')
    const res = await vm.openTakeoverTerminal('role-term', '手动登录验证')
    assert.equal(res.launched, true)
    assert.equal(res.summary.state, 'taken-over')
    assert.equal(res.summary.takeoverNote, '手动登录验证')
    assert.equal(launched.length, 1)
    assert.match(launched[0].distro, /^px-vm-[a-f0-9]{12}$/)
    // Exec must refuse while taken-over
    await assert.rejects(() => vm.exec('role-term', 'echo hi'), /接管/)
    await vm.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RoleVmManager background jobs support exec_bg/list/read/stop and clean up on takeover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-px-vm-bg-'))
  try {
    const fakeTar = join(dir, 'fake.tar')
    writeFileSync(fakeTar, 'tar-bytes', 'utf8')
    const commands: string[] = []
    let stopped = false
    const runner: WslCommandRunner = async (args) => {
      const cmd = args.join(' ')
      commands.push(cmd)
      if (cmd.includes('exit.code') && cmd.includes('kill -0')) {
        return { code: 0, stdout: stopped ? 'EXITED:143\n' : 'RUNNING\n', stderr: '' }
      }
      if (cmd.includes('tail -c')) {
        return { code: 0, stdout: 'line1\nline2\n', stderr: '' }
      }
      if (cmd.includes('kill -TERM')) {
        stopped = true
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const vm = new RoleVmManager(dir, runner, 'win32')
    await vm.provision('role-bg', fakeTar)

    const job = await vm.execBackground('role-bg', 'sleep 30 && echo done', { cwd: '/root' })
    assert.match(job.jobId, /^bg-[a-f0-9]{12}$/)
    assert.equal(job.status, 'running')

    const listed = await vm.listBackground('role-bg')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].status, 'running')

    const read = await vm.readBackground('role-bg', job.jobId, 4096)
    assert.equal(read.output, 'line1\nline2\n')
    assert.equal(read.truncated, false)

    // Requesting takeover stops running background jobs for that role
    vm.requestTakeover('role-bg', '人工接管')
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(commands.some((c) => c.includes('kill -TERM')))
    await assert.rejects(() => vm.execBackground('role-bg', 'echo blocked'), /接管/)
    await vm.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
