/** The native driver runs outside DSH: crashes or blocked UIA calls must not strand the host. */
import { spawn, type ChildProcess } from 'node:child_process'
import type { DriverLike } from './desktop-driver'
import { WORKER } from './driver-worker-source'

export interface NativeDriverOptions {
  binaryPath: string
  version: string
  files: Record<string, string>
  input?: { binaryPath: string; sha256: string }
}

interface WorkerMessage {
  ready?: boolean
  pid?: unknown
  inputGuard?: unknown
  inputGuardEnded?: unknown
  id?: unknown
  error?: unknown
  sessionEnded?: unknown
  driverErrorCode?: unknown
  result?: { rawJson?: unknown }
}

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined

export class DriverProcess implements DriverLike {
  private child?: ChildProcess
  private ready?: Promise<ChildProcess>
  private sequence = 0
  private pending = new Map<
    number,
    { resolve: (value: { rawJson: string }) => void; reject: (error: Error) => void }
  >()
  private closed = false
  private inputGuards = new Set<number>()

  constructor(
    private readonly moduleUrl: string,
    private readonly reset: () => void = () => {},
    private readonly timeoutMs = 45000,
    private readonly native?: NativeDriverOptions
  ) {}

  private async waitForInputRelease(): Promise<void> {
    const deadline = Date.now() + 3000
    while (this.inputGuards.size > 0) {
      for (const pid of this.inputGuards) {
        try {
          process.kill(pid, 0)
        } catch (error: unknown) {
          if (errorCode(error) === 'ESRCH') {
            this.inputGuards.delete(pid)
          } else {
            throw Error('无法确认输入监护进程已退出；暂不执行下一步')
          }
        }
      }
      if (this.inputGuards.size === 0) {
        return
      }
      if (Date.now() >= deadline) {
        throw Error('输入释放仍未确认；暂不执行下一步，请检查目标窗口')
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  private start(): Promise<ChildProcess> {
    if (this.closed) {
      return Promise.reject(Error('电脑操作进程已关闭'))
    }
    if (this.ready) {
      return this.ready
    }
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', WORKER, this.moduleUrl, JSON.stringify(this.native ?? null)],
      {
        windowsHide: true,
        env: {
          ...process.env,
          CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false',
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
        },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      }
    )
    this.child = child
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-2000)
    })
    const ready = new Promise<ChildProcess>((resolve, reject) => {
      const timer = setTimeout(() => fail(Error('电脑操作进程启动超时')), this.timeoutMs)
      const fail = (error: Error) => {
        clearTimeout(timer)
        reject(error)
        if (this.child === child) {
          this.terminate(error)
        }
      }
      child.once('error', fail)
      child.once('exit', (code, signal) =>
        fail(Error(`电脑操作进程已退出（${signal ?? code}）${stderr ? ': ' + stderr : ''}`))
      )
      child.on('message', (raw: unknown) => {
        if (this.child !== child || typeof raw !== 'object' || raw === null) {
          return
        }
        const message = raw as WorkerMessage
        if (message.ready) {
          clearTimeout(timer)
          resolve(child)
          return
        }
        if (typeof message.pid === 'number' && Number.isSafeInteger(message.pid) && message.pid > 0) {
          if (message.inputGuard !== undefined) {
            this.inputGuards.add(message.pid)
            child.send({ kind: 'input-start', id: message.inputGuard })
            return
          }
          if (message.inputGuardEnded !== undefined) {
            this.inputGuards.delete(message.pid)
            return
          }
        }
        const id = typeof message.id === 'number' ? message.id : undefined
        const item = id !== undefined ? this.pending.get(id) : undefined
        if (!item || id === undefined) {
          return
        }
        this.pending.delete(id)
        if (typeof message.error === 'string') {
          item.reject(
            message.sessionEnded
              ? Object.assign(
                  Error('底层电脑控制会话已结束，已暂停本会话。请在电脑操作面板点击恢复，再重新授权窗口。'),
                  { code: 'driver_session_ended', nativeDetail: message.error }
                )
              : message.driverErrorCode === 'unexpected_foreground'
                ? Object.assign(
                    Error('后台动作期间前台窗口发生变化，已停止本会话控制；动作可能已生效，请重新观察。'),
                    { code: 'driver_unexpected_foreground', nativeDetail: message.error }
                  )
                : Error(message.error)
          )
        } else if (typeof message.result?.rawJson === 'string') {
          item.resolve({ rawJson: message.result.rawJson })
        } else {
          item.reject(Error('电脑操作进程返回了无效结果'))
        }
      })
    })
    this.ready = ready
    return ready
  }

  private terminate(error: Error): void {
    const child = this.child
    this.child = undefined
    this.ready = undefined
    for (const item of this.pending.values()) {
      item.reject(error)
    }
    this.pending.clear()
    if (child) {
      child.kill()
      this.reset()
    }
  }

  async callTool(
    name: string,
    args: string,
    options?: { signal?: AbortSignal; scope?: string }
  ): Promise<{ rawJson: string }> {
    const signal = options?.signal
    signal?.throwIfAborted()
    if (name === '__px_close_scope' && !this.child) {
      await this.waitForInputRelease()
      return { rawJson: '{"content":[]}' }
    }
    let cancel!: (error: Error) => void
    const cancelled = new Promise<never>((_, reject) => {
      cancel = reject
    })
    const stop = (error: Error) => {
      this.terminate(error)
      cancel(error)
    }
    const abort = () => stop(Error('电脑操作已取消；动作可能已经生效，请重新观察后再决定下一步'))
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(
      () => stop(Error('电脑操作超时，已停止驱动进程；动作结果未知，不会自动重试')),
      this.timeoutMs
    )
    try {
      return await Promise.race([
        cancelled,
        (async () => {
          await this.waitForInputRelease()
          const child = await this.start()
          signal?.throwIfAborted()
          if (this.child !== child) {
            throw Error('电脑操作进程已重置，请重新观察窗口')
          }
          const id = ++this.sequence
          return await new Promise<{ rawJson: string }>((resolve, reject) => {
            this.pending.set(id, { resolve, reject })
            child.send({ kind: 'call', id, name, args, scope: options?.scope }, (error) => {
              if (error && this.child === child) {
                this.terminate(error)
              }
            })
          })
        })()
      ])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      await this.waitForInputRelease()
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true
    this.terminate(Error('电脑操作进程已关闭，未完成动作的结果未知'))
    await this.waitForInputRelease()
  }
}
