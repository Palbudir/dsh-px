import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { retryTransient, type AtomicOperations } from '../packages/shared/atomic-fs'
import {
  initialMemoryState,
  readMemoryStateFile,
  writeMemoryStateFile
} from '../packages/dsh-px-memory/src/role/store-persistence'
import {
  readState,
  writeAtomic as writeWorkspaceAtomic
} from '../packages/dsh-px-workspace/src/store-persistence'
import { ChannelInbox } from '../packages/dsh-px-channels/src/core/channel-inbox'
import { SettingsStore } from '../packages/dsh-px-computer/src/settings'
import { McpStdioClient } from '../packages/dsh-px-computer/src/mcp-stdio'
import { processAlive } from '../packages/dsh-px-computer/src/browser'
import { DevHostRig } from './host-rig'
import { runCheck, type EngineReport } from './types'

function walkFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(full))
    } else if (entry.isFile()) {
      results.push(full)
    }
  }
  return results
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  return error
}

function createTransientOps(failCodes: string[]): { ops: AtomicOperations; attempts: () => number } {
  let calls = 0
  return {
    attempts: () => calls,
    ops: {
      rename: (from, to) =>
        retryTransient(() => {
          const code = failCodes[calls++]
          if (code) {
            throw makeErrno(code, `Injected transient ${code}`)
          }
          renameSync(from, to)
        }, true),
      remove: (path) => rmSync(path, { force: true })
    }
  }
}

export async function runSoakEngine(workRoot: string, sessions = 60): Promise<EngineReport> {
  const started = performance.now()
  const checks = [
    await runCheck(
      'soak',
      'soak/atomic-fs-windows-locks',
      'Atomic file writes survive Windows EBUSY/EPERM/EACCES locks with zero leftover .tmp files',
      async () => {
        const dir = join(workRoot, 'atomic-fs')
        mkdirSync(dir, { recursive: true })
        const memoryPath = join(dir, 'memory.json')
        const workspacePath = join(dir, 'workspace.json')

        const baseState = initialMemoryState()
        const memTransient = createTransientOps(['EBUSY', 'EPERM', 'EACCES'])
        writeMemoryStateFile(memoryPath, baseState, memTransient.ops)
        assert.equal(memTransient.attempts(), 4)
        assert.equal(readMemoryStateFile(memoryPath).revision, baseState.revision)

        const memHardFail = createTransientOps(Array.from({ length: 12 }, () => 'EPERM'))
        const updatedState = { ...baseState, revision: baseState.revision + 1 }
        assert.throws(() => writeMemoryStateFile(memoryPath, updatedState, memHardFail.ops), /EPERM/)
        assert.equal(readMemoryStateFile(memoryPath).revision, baseState.revision)

        const wsInitial = JSON.stringify({
          version: 1,
          annotations: [],
          schedules: []
        })
        const wsTransient = createTransientOps(['EACCES', 'EBUSY'])
        writeWorkspaceAtomic(workspacePath, wsInitial, wsTransient.ops)
        assert.equal(wsTransient.attempts(), 3)
        assert.equal(readState(workspacePath).version, 1)

        const wsHardFail = createTransientOps(Array.from({ length: 12 }, () => 'EBUSY'))
        assert.throws(() => writeWorkspaceAtomic(workspacePath, '{"version":99}', wsHardFail.ops), /EBUSY/)
        assert.equal(readState(workspacePath).version, 1)

        for (let i = 1; i <= 25; i++) {
          writeMemoryStateFile(memoryPath, { ...baseState, revision: i })
        }
        assert.equal(readMemoryStateFile(memoryPath).revision, 25)

        const files = walkFiles(dir)
        const leftoverTmp = files.filter((f) => /\.tmp(?:$|-)/i.test(f))
        assert.equal(leftoverTmp.length, 0, `Leftover temp files found: ${leftoverTmp.join(', ')}`)
        rmSync(dir, { recursive: true, force: false })
        return {
          metrics: {
            memoryTransientAttempts: memTransient.attempts(),
            workspaceTransientAttempts: wsTransient.attempts(),
            rapidWrites: 25,
            leftoverTmpFiles: leftoverTmp.length
          },
          details:
            'Verified transient retry recovery and rollback preservation on both MemoryStore and WorkspaceStore'
        }
      }
    ),

    await runCheck(
      'soak',
      'soak/session-churn-memory-convergence',
      `Session lifecycle churn (${sessions} sessions) keeps heap growth bounded and cleans per-session state`,
      async () => {
        const rigHome = join(workRoot, 'session-churn')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins()
          const bootstrapAgent = rig.createSession('sess-churn-bootstrap')
          const roleRes = await rig.request('GET', `/dsh-px-memory?sessionId=${bootstrapAgent.id}`)
          assert.equal(roleRes.status, 200)
          const initialBody = roleRes.json as { revision: number; roles: Array<{ id: string }> }
          const createRes = await rig.request('POST', `/dsh-px-memory?sessionId=${bootstrapAgent.id}`, {
            type: 'create',
            revision: initialBody.revision,
            name: '压测角色'
          })
          assert.equal(createRes.status, 200)
          rig.disposeSession(bootstrapAgent.id)

          const warmupCount = Math.min(15, Math.max(5, Math.floor(sessions / 4)))
          const runSessionCycle = async (idx: number): Promise<void> => {
            const sid = `sess-churn-${String(idx).padStart(4, '0')}`
            const agent = rig.createSession(sid)
            rig.startTurn(agent, `压测轮次 ${idx}：请记录并验证上下文组装与工具执行。`)
            rig.appendEvent(sid, {
              type: 'assistant/message',
              data: { content: [{ type: 'text', text: `已确认轮次 ${idx} 的上下文。` }] }
            })
            const assembled = await rig.assemblePrompt(agent)
            assert.ok(assembled.sections.length > 0)
            const memRes = await rig.executeTool('role_memory', { action: 'read' }, agent)
            assert.equal(memRes.blocked, false)
            const taskRes = await rig.executeTool('task_state', {}, agent)
            assert.equal(taskRes.blocked, false)
            rig.emit('agent/turn-stopping', { agent, signal: new AbortController().signal })
            rig.disposeSession(sid)
          }

          for (let i = 0; i < warmupCount; i++) {
            await runSessionCycle(i)
          }
          const gc = (globalThis as { gc?: () => void }).gc
          gc?.()
          const heapBefore = process.memoryUsage().heapUsed

          for (let i = warmupCount; i < warmupCount + sessions; i++) {
            await runSessionCycle(i)
          }
          gc?.()
          const heapAfter = process.memoryUsage().heapUsed
          const heapDelta = heapAfter - heapBefore
          const retainedPerSession = Math.round(heapDelta / Math.max(1, sessions))

          if (typeof gc === 'function') {
            assert.ok(
              retainedPerSession < 96 * 1024,
              `Per-session retained heap too high: ${retainedPerSession} bytes/session (limit 98304)`
            )
          }
          return {
            metrics: {
              warmupSessions: warmupCount,
              churnSessions: sessions,
              gcExposed: typeof gc === 'function',
              heapBeforeKB: Math.round(heapBefore / 1024),
              heapAfterKB: Math.round(heapAfter / 1024),
              retainedPerSessionBytes: retainedPerSession
            },
            details: `Churned ${sessions} full sessions with prompt assembly, role_memory, task_state, and disposal`
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    ),

    await runCheck(
      'soak',
      'soak/sqlite-integrity-and-windows-handle-release',
      'All SQLite databases pass PRAGMA quick_check and release every OS/file handle cleanly on dispose',
      async () => {
        const rigHome = join(workRoot, 'handle-release')
        const rig = new DevHostRig(rigHome)
        let sqliteCount = 0
        let totalSqliteBytes = 0
        try {
          await rig.mountCorePlugins()
          const agent = rig.createSession('sess-handle-check-01')
          rig.startTurn(agent, '验证所有 SQLite 存储与目录监听在销毁时释放全部句柄。')
          await rig.assemblePrompt(agent)
          await rig.executeTool('role_history', { action: 'sessions' }, agent)
          await rig.executeTool('role_mail', { action: 'list' }, agent)
          const wsStatus = await rig.request('GET', '/dsh-px-workspace/storage')
          assert.equal(wsStatus.status, 200)

          const inboxPath = join(rigHome, 'storages', 'dsh-px-channels', 'inbox-soak.sqlite')
          const owner = { provider: 'feishu', accountId: 'acc-soak', fingerprint: 'a'.repeat(64) }
          const inbox = new ChannelInbox(inboxPath, owner)
          try {
            inbox.accept(
              {
                ...owner,
                eventId: 'evt-soak-1',
                messageId: 'msg-soak-1',
                conversationId: 'chat-soak-1',
                actorId: 'user-soak-1',
                kind: 'group',
                mentioned: true,
                at: new Date().toISOString(),
                text: 'ping',
                reply: { messageId: 'msg-soak-1' }
              },
              { roleId: 'role-default', routeRevision: 1 }
            )
          } finally {
            inbox.close()
          }

          const allFiles = walkFiles(rigHome)
          const leftoverTmp = allFiles.filter((f) => /\.tmp(?:$|-)/i.test(f))
          assert.equal(leftoverTmp.length, 0, `Unexpected leftover temp files: ${leftoverTmp.join(', ')}`)

          const sqliteFiles = allFiles.filter((f) => f.endsWith('.sqlite'))
          assert.ok(sqliteFiles.length >= 5, `Expected >= 5 SQLite DBs, found ${sqliteFiles.length}`)
          sqliteCount = sqliteFiles.length
          for (const file of sqliteFiles) {
            totalSqliteBytes += statSync(file).size
            const inspector = new DatabaseSync(file, { readOnly: true, timeout: 2000 })
            try {
              const row = inspector.prepare('PRAGMA quick_check').get() as
                { quick_check?: string } | undefined
              assert.equal(row?.quick_check, 'ok', `SQLite quick_check failed for ${file}`)
            } finally {
              inspector.close()
            }
          }
        } finally {
          await rig.dispose()
        }

        // Strict Windows handle-leak check: force=false fails immediately with EBUSY/EPERM if any SQLite or fs.watch handle remains open.
        rmSync(rigHome, { recursive: true, force: false })
        return {
          metrics: {
            sqliteDatabasesVerified: sqliteCount,
            totalSqliteBytes,
            strictWindowsRmPassed: true
          },
          details: `Verified ${sqliteCount} SQLite DBs via PRAGMA quick_check and removed DSH_HOME with strict force=false`
        }
      }
    ),

    await runCheck(
      'soak',
      'soak/computer-settings-and-subprocess-tree',
      'Computer settings atomic lock recovery and MCP worker subprocess teardown leave zero zombie processes or .tmp files',
      async () => {
        const dir = join(workRoot, 'computer-subproc')
        mkdirSync(dir, { recursive: true })
        const settingsFile = join(dir, 'settings.json')
        const store = new SettingsStore(settingsFile)

        const transient = createTransientOps(['EBUSY', 'EPERM'])
        const s1 = store.change(
          0,
          (next) => {
            next.desktop = true
          },
          transient.ops
        )
        assert.equal(transient.attempts(), 3)
        assert.equal(s1.revision, 1)
        assert.equal(s1.desktop, true)

        const hardFail = createTransientOps(Array.from({ length: 12 }, () => 'EPERM'))
        assert.throws(
          () =>
            store.change(
              s1.revision,
              (next) => {
                next.browser = 'isolated'
              },
              hardFail.ops
            ),
          /EPERM/
        )
        const reloaded = new SettingsStore(settingsFile).read()
        assert.equal(reloaded.revision, 1)
        assert.equal(reloaded.browser, 'off')
        const leftoverTmp = walkFiles(dir).filter((f) => /\.tmp(?:$|-)/i.test(f))
        assert.equal(leftoverTmp.length, 0, `Unexpected .tmp files: ${leftoverTmp.join(', ')}`)

        const workerScript = [
          'const rl = require("node:readline").createInterface({ input: process.stdin });',
          'rl.on("line", (line) => {',
          '  if (!line.trim()) return;',
          '  const msg = JSON.parse(line);',
          '  if (msg.method === "initialize") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock-mcp", version: "1" } } }) + "\\n");',
          '  } else if (msg.method === "tools/call") {',
          '    if (msg.params?.name === "slow") { return; }',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(process.pid) }] } }) + "\\n");',
          '  }',
          '});'
        ].join(' ')

        const spawnedPids: number[] = []
        for (const mode of ['normal', 'aborted'] as const) {
          const client = new McpStdioClient({
            command: process.execPath,
            args: ['-e', workerScript],
            cwd: dir,
            env: { ...process.env } as Record<string, string>,
            roots: [dir]
          })
          try {
            await client.start(new AbortController().signal)
            const pidRes = await client.callTool('ping', {}, new AbortController().signal, 10_000)
            const pid = Number(pidRes.content[0]?.text)
            assert.ok(Number.isInteger(pid) && pid > 0, `Invalid worker PID: ${pidRes.content[0]?.text}`)
            spawnedPids.push(pid)
            assert.equal(processAlive(pid), true, `Expected worker PID ${pid} to be alive`)
            if (mode === 'aborted') {
              const abortCtrl = new AbortController()
              const slowCall = client.callTool('slow', {}, abortCtrl.signal, 10_000)
              abortCtrl.abort(new Error('soak-cancel'))
              await assert.rejects(() => slowCall)
            }
          } finally {
            await client.close()
          }
          assert.equal(client.alive, false)
        }

        const deadline = Date.now() + 2500
        while (Date.now() < deadline && spawnedPids.some((pid) => processAlive(pid))) {
          await new Promise((r) => setTimeout(r, 50))
        }
        const survivors = spawnedPids.filter((pid) => processAlive(pid))
        assert.equal(survivors.length, 0, `Zombie MCP worker PIDs remained alive: ${survivors.join(', ')}`)

        rmSync(dir, { recursive: true, force: false })
        return {
          metrics: {
            settingsTransientAttempts: transient.attempts(),
            spawnedWorkers: spawnedPids.length,
            zombieWorkersRemaining: survivors.length,
            leftoverTmpFiles: leftoverTmp.length
          },
          details: 'Verified SettingsStore atomic lock recovery and zero-zombie McpStdioClient worker exit'
        }
      }
    )
  ]

  return {
    suite: 'soak',
    passed: checks.every((c) => c.passed),
    durationMs: Math.round(performance.now() - started),
    checks
  }
}
