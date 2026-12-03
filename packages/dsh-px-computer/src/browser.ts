/**
 * Browser sessions backed by the pinned Playwright MCP server. Each DSH session gets its own
 * server process; login-carrying modes (`profile` and `extension`) serve one session at a time.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { McpStdioClient, type McpCallResult, type McpLaunch } from './mcp-stdio'
import { BLOCKED_ORIGINS } from './policy'
import { ComputerUseRefusal } from './runtime'
import { keepsPage, pageUrlOf, removeQuietly, waitForBrowserAvailability } from './browser-tools-catalog'

export * from './browser-tools-catalog'

export type BrowserMode = 'isolated' | 'profile' | 'extension'
export const BROWSER_MODES: readonly BrowserMode[] = ['isolated', 'profile', 'extension']

export interface BrowserLaunchOptions {
  mode: BrowserMode
  headless: boolean
  cli: string
  node: string
  electron: boolean
  profileDir: string
}

/** Server arguments; output files stay in a PX-owned directory, never in the user's project. */
export function browserArgs(options: BrowserLaunchOptions, outputDir: string): string[] {
  const args = [
    options.cli,
    '--browser',
    'msedge',
    '--codegen',
    'none',
    '--output-dir',
    outputDir,
    '--blocked-origins',
    BLOCKED_ORIGINS.join(';')
  ]
  if (options.mode === 'extension') {
    args.push('--extension')
    return args
  }
  args.push(...(options.mode === 'isolated' ? ['--isolated'] : ['--user-data-dir', options.profileDir]))
  if (options.headless) {
    args.push('--headless')
  }
  return args
}

const ENV_KEEP = new Set(
  'systemroot windir path pathext temp tmp userprofile homedrive homepath home localappdata appdata programdata programfiles programfiles(x86) programw6432 commonprogramfiles commonprogramfiles(x86) commonprogramw6432 computername username number_of_processors processor_architecture os lang http_proxy https_proxy no_proxy all_proxy'.split(
    ' '
  )
)

/** A scrubbed child environment: no credentials, no PLAYWRIGHT_* overrides of the chosen mode. */
export function childEnv(env: NodeJS.ProcessEnv, electron: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && ENV_KEEP.has(key.toLowerCase())) {
      out[key] = value
    }
  }
  if (electron) {
    out.ELECTRON_RUN_AS_NODE = '1'
  }
  return out
}

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined

interface Session {
  client: BrowserClient
  ready: Promise<void>
  outputDir: string
  mode: BrowserMode
  startedAt: number
  generation: string
  calls: number
  phase: 'opening' | 'ready' | 'closing' | 'close-failed'
  closing?: Promise<void>
  closeError?: string
  idle?: ReturnType<typeof setTimeout>
  url?: string
  unknown?: boolean
}

const IDLE_MS = 20 * 60_000
export type BrowserClient = Pick<McpStdioClient, 'alive' | 'start' | 'callTool' | 'close'>

export class BrowserSessions {
  private readonly sessions = new Map<string, Session>()
  private readonly changes = new Set<() => void>()

  constructor(
    private readonly options: () => BrowserLaunchOptions | undefined,
    private readonly outputRoot: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly createClient: (launch: McpLaunch) => BrowserClient = (launch) =>
      new McpStdioClient(launch),
    private readonly buildEnv: (
      env: NodeJS.ProcessEnv,
      electron: boolean
    ) => Record<string, string> = childEnv
  ) {}

  holder(): string | undefined {
    return [...this.sessions].find(([, session]) => session.mode !== 'isolated')?.[0]
  }

  ownership() {
    return [...this.sessions].map(([sessionId, s]) => ({
      sessionId,
      generation: s.generation,
      mode: s.mode,
      phase: s.phase,
      startedAt: s.startedAt,
      activeCalls: s.calls,
      ...(s.closeError ? { error: s.closeError } : {})
    }))
  }

  availability(sessionId: string) {
    const options = this.options()
    const own = this.sessions.get(sessionId)
    const holder = this.holder()
    return {
      mode: options?.mode ?? 'off',
      available:
        !!options &&
        (own
          ? own.mode === options.mode && ['opening', 'ready'].includes(own.phase)
          : options.mode === 'isolated' || !holder),
      ownPhase: own?.phase,
      heldElsewhere: !!holder && holder !== sessionId
    }
  }

  waitAvailable(
    sessionId: string,
    signal: AbortSignal,
    timeoutMs: number
  ): Promise<ReturnType<BrowserSessions['availability']>> {
    return waitForBrowserAvailability(this.changes, () => this.availability(sessionId), signal, timeoutMs)
  }

  private changed(): void {
    for (const notify of [...this.changes]) {
      notify()
    }
  }

  currentUrl(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.url
  }

  pageUnknown(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.unknown === true
  }

  setUrl(sessionId: string, url: string | undefined): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      session.url = url
      session.unknown = false
    }
  }

  private open(sessionId: string, cwd: string | undefined, label: string, signal: AbortSignal): Session {
    signal.throwIfAborted()
    const options = this.options()
    if (!options) {
      throw new ComputerUseRefusal('浏览器操作已关闭')
    }
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (['closing', 'close-failed'].includes(existing.phase)) {
        throw new ComputerUseRefusal(
          existing.closeError ?? '本会话的浏览器正在释放，请等待释放完成后重新观察'
        )
      }
      if ((existing.phase === 'opening' || existing.client.alive) && existing.mode === options.mode) {
        return existing
      }
      void this.closeOwned(sessionId, existing).catch(() => undefined)
      throw new ComputerUseRefusal('原浏览器连接已失效或模式已改变，正在释放；请稍后重新观察，不重放旧动作')
    }
    const holder = this.holder()
    if (options.mode !== 'isolated' && holder && holder !== sessionId) {
      const target =
        options.mode === 'extension' ? 'Edge 正在被另一个会话接管' : 'PX 专用浏览器正在被另一个会话使用'
      throw new ComputerUseRefusal(
        `${target}。可用 computer_browser_resource 创建后台等待并继续其他工作；用户也可在「电脑操作」面板核对并释放具体连接。`
      )
    }
    const outputDir = join(this.outputRoot, label)
    mkdirSync(outputDir, { recursive: true })
    const client = this.createClient({
      command: options.node,
      args: browserArgs(options, outputDir),
      cwd: this.outputRoot,
      env: this.buildEnv(this.env, options.electron),
      roots: cwd ? [cwd] : []
    })
    const session: Session = {
      client,
      outputDir,
      mode: options.mode,
      generation: randomUUID(),
      startedAt: Date.now(),
      calls: 0,
      phase: 'opening',
      ready: Promise.resolve()
    }
    this.sessions.set(sessionId, session)
    this.changed()
    session.ready = Promise.resolve()
      .then(() => client.start(signal))
      .then(() => {
        if (session.phase === 'opening') {
          session.phase = 'ready'
        }
        this.changed()
      })
    void session.ready.catch(() => this.closeOwned(sessionId, session)).catch(() => undefined)
    return session
  }

  async call(
    sessionId: string,
    cwd: string | undefined,
    label: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<McpCallResult> {
    const session = this.open(sessionId, cwd, label, signal)
    clearTimeout(session.idle)
    session.calls++
    try {
      await session.ready
      signal.throwIfAborted()
      if (session.phase !== 'ready' || this.sessions.get(sessionId) !== session) {
        throw new ComputerUseRefusal('浏览器的原连接已结束，动作未发送')
      }
      const result = await session.client.callTool(name, args, signal)
      signal.throwIfAborted()
      const url = pageUrlOf(
        (result.content ?? [])
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('\n')
      )
      if (url) {
        session.url = url
        session.unknown = false
      } else if (!keepsPage(name, args)) {
        session.unknown = true
      }
      if (name === 'browser_close') {
        session.url = undefined
        session.unknown = false
      }
      return result
    } catch (error) {
      const fatal =
        signal.aborted ||
        !session.client.alive ||
        errorCode(error) === 'mcp_timeout' ||
        session.phase !== 'ready'
      if (fatal) {
        await this.closeOwned(sessionId, session)
      }
      throw error
    } finally {
      session.calls--
      if (this.sessions.get(sessionId) === session && session.phase === 'ready' && session.calls === 0) {
        session.idle = setTimeout(
          () => void this.closeOwned(sessionId, session).catch(() => undefined),
          IDLE_MS
        )
      }
    }
  }

  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session) {
      return this.closeOwned(sessionId, session)
    }
  }

  async release(sessionId: string, generation: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session || session.generation !== generation) {
      throw new ComputerUseRefusal('浏览器占用已变化，请刷新后核对；没有停止新的占用者')
    }
    await this.closeOwned(sessionId, session)
  }

  private closeOwned(sessionId: string, session: Session): Promise<void> {
    if (this.sessions.get(sessionId) !== session) {
      return Promise.resolve()
    }
    if (session.closing) {
      return session.closing
    }
    session.phase = 'closing'
    this.changed()
    clearTimeout(session.idle)
    const closing = Promise.resolve()
      .then(() => session.client.close())
      .then(() => {
        if (this.sessions.get(sessionId) !== session) {
          return
        }
        removeQuietly(session.outputDir)
        this.sessions.delete(sessionId)
        this.changed()
      })
      .catch((error) => {
        session.phase = 'close-failed'
        session.closeError = error instanceof Error ? error.message : '浏览器释放未完成'
        this.changed()
        throw error
      })
      .finally(() => {
        if (session.closing === closing) {
          session.closing = undefined
        }
      })
    session.closing = closing
    return closing
  }

  async closeAll(): Promise<void> {
    const results = await Promise.allSettled([...this.sessions.keys()].map((id) => this.close(id)))
    const failures = results.filter((row): row is PromiseRejectedResult => row.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((row) => row.reason),
        '部分浏览器连接未确认释放'
      )
    }
  }

  get active(): string[] {
    return [...this.sessions.keys()]
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return errorCode(error) === 'EPERM'
  }
}
