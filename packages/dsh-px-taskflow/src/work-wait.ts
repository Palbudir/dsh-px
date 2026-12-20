/** A responsive observation over native work. Never consumes job output, wakes peers or cancels work. */
import { getHostService } from '../../shared/host-contracts'
export { EXECUTION_POLICY } from '../../shared/work-continuity-policy'

export interface WaitAgent {
  id: string
  inbox?: { nextStep?: Array<{ id?: string }> }
}
interface WaitHost {
  on: (event: string, handler: (payload: any) => void) => () => void
  get?: (name: string) => any
  jobs?: any
  agentTeams?: any
}
interface SubagentsWaitLike {
  rootOf?: (agent: WaitAgent) => { id: string }
  capacityOf?: (agent: WaitAgent) => { running?: number }
}
interface ProjectionsWaitLike {
  onChanged?: (listener: (session: { id?: string }, key: string) => void) => () => void
}
export type WorkWakeReason = 'message' | 'job-change' | 'team-change' | 'timeout' | 'no-progress'
export interface WorkWake {
  reason: WorkWakeReason
  elapsedMs: number
  jobIds: string[]
  note: string
}
const active = (job: any) => job.status === 'running' || job.status === 'stopping'
const service = (host: WaitHost, name: 'jobs' | 'agentTeams') => getHostService<any>(host, name)

export async function waitForNativeWork(
  host: WaitHost,
  agent: WaitAgent,
  signal: AbortSignal,
  timeoutMs = 30_000
): Promise<WorkWake> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000)
    throw Error('等待时长须为 1000～60000 毫秒')
  signal.throwIfAborted()
  const started = Date.now(),
    jobs = service(host, 'jobs'),
    teams = service(host, 'agentTeams'),
    local = new AbortController()
  if (!jobs?.events?.subscribe || typeof jobs.list !== 'function')
    throw Error('原生后台作业状态不可用，无法确认可等待的工作')
  let resolveWake!: (reason: WorkWakeReason) => void, rejectWake!: (reason: unknown) => void
  const wake = new Promise<WorkWakeReason>((resolve, reject) => {
    resolveWake = resolve
    rejectWake = reject
  })
  let settled = false,
    timer: ReturnType<typeof setTimeout> | undefined,
    teamWait: Promise<unknown> | undefined
  const cleanup: Array<() => void> = []
  const finish = (reason: WorkWakeReason) => {
    if (settled) return
    settled = true
    resolveWake(reason)
  }
  const abort = () => {
    if (settled) return
    settled = true
    rejectWake(signal.reason)
  }
  const jobIds = new Set<string>()
  try {
    signal.addEventListener('abort', abort, { once: true })
    cleanup.push(() => signal.removeEventListener('abort', abort))
    // Subscribe before checking pending input, closing the observation/registration gap.
    cleanup.push(
      host.on('agent/inbox/inserted', ({ agent: target, message }) => {
        if (target === agent && agent.inbox?.nextStep?.some((item) => item.id === message.id))
          finish('message')
      })
    )
    if (jobs?.events?.subscribe && jobs.list) {
      cleanup.push(
        jobs.events.subscribe({ owner: agent.id }, (event: any) => {
          if (jobIds.has(event.job.id) && ['settled', 'removed', 'stopping'].includes(event.type))
            finish('job-change')
        })
      )
      for (const job of jobs.list(agent.id)) if (job.owner === agent.id && active(job)) jobIds.add(job.id)
    }
    let peerActive = false
    if (teams?.listMembers && teams.waitForChange) {
      try {
        peerActive = teams
          .listMembers(agent)
          .some(
            (member: any) => member.id !== agent.id && ['running', 'provisioning'].includes(member.status)
          )
      } catch (error: any) {
        if (error?.code !== 'TEAM_NOT_MEMBER') throw error
      }
      if (peerActive) {
        // The native waiter observes team/task changes; abort below releases only this subscription.
        teamWait = Promise.resolve(teams.waitForChange(agent, Math.max(10_000, timeoutMs), local.signal))
          .then((result: any) => {
            if (!result?.timedOut) finish('team-change')
          })
          .catch((error: unknown) => {
            if (!local.signal.aborted && !settled) {
              settled = true
              rejectWake(error)
            }
          })
      }
    } else {
      const subagents = getHostService<SubagentsWaitLike>(host, 'subagents')
      if (typeof subagents?.capacityOf === 'function') {
        let rootId = agent.id
        let initialRunning = 0
        try {
          const root = subagents.rootOf ? subagents.rootOf(agent) : agent
          rootId = root.id
          initialRunning = subagents.capacityOf(agent)?.running ?? 0
          peerActive = initialRunning > (root === agent ? 0 : 1)
        } catch {
          peerActive = false
        }
        if (peerActive) {
          cleanup.push(
            host.on('subagent/end', (info: { parentSessionId?: string } | undefined) => {
              const currentRunning = subagents.capacityOf?.(agent)?.running ?? initialRunning
              if (
                info?.parentSessionId === rootId ||
                info?.parentSessionId === agent.id ||
                currentRunning < initialRunning
              ) {
                finish('team-change')
              }
            })
          )
          const projections = getHostService<ProjectionsWaitLike>(host, 'sessionProjections')
          if (typeof projections?.onChanged === 'function') {
            cleanup.push(
              projections.onChanged((session, key) => {
                if (key === 'agentTeam' && session?.id === rootId) {
                  finish('team-change')
                }
              })
            )
          }
        }
      }
    }
    if (agent.inbox?.nextStep?.length) finish('message')
    else if (!jobIds.size && !peerActive) finish('no-progress')
    timer = setTimeout(() => finish('timeout'), timeoutMs)
    if (signal.aborted) abort()
    const reason = await wake
    signal.throwIfAborted()
    return {
      reason,
      elapsedMs: Math.max(0, Date.now() - started),
      jobIds: [...jobIds],
      note:
        reason === 'no-progress'
          ? '没有观察到可等待的原生后台作业或活动成员。检查任务依赖与负责人；等待不会启动工作。'
          : '等待已返回。先处理新指令，再核对原生任务状态；作业输出仍通过 job_output 读取。不要重复启动已有工作。'
    }
  } finally {
    if (timer) clearTimeout(timer)
    for (const dispose of cleanup.reverse()) dispose()
    local.abort(new Error('PX work observation ended'))
    await teamWait
  }
}
