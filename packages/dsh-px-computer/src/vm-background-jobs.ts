import { randomBytes } from 'node:crypto'
import type { RoleVmBgJob, RoleVmBgOutput } from '../../shared/role-vm-contract'
import type { WslCommandRunner } from './vm-wsl-runner'

const BG_JOB_ID_RE = /^bg-[a-f0-9]{12}$/
const MAX_RUNNING_BG_PER_ROLE = 8
const DEFAULT_TAIL_CHARS = 8000
const MAX_TAIL_CHARS = 32000

interface TrackedBgJob {
  jobId: string
  roleId: string
  distroName: string
  command: string
  startedAt: string
  status: 'running' | 'exited'
  exitCode?: number
}

function validateCwd(cwd: string | undefined): string | undefined {
  if (cwd === undefined) {
    return undefined
  }
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.length > 512 || /[\x00-\x1f\x7f]/.test(cwd)) {
    throw new Error('虚拟空间工作目录必须是合法的 Linux 绝对路径')
  }
  return cwd
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export class RoleVmBackgroundJobs {
  private readonly jobsByRole = new Map<string, Map<string, TrackedBgJob>>()

  constructor(private readonly runner: WslCommandRunner) {}

  private roleMap(roleId: string): Map<string, TrackedBgJob> {
    let map = this.jobsByRole.get(roleId)
    if (!map) {
      map = new Map()
      this.jobsByRole.set(roleId, map)
    }
    return map
  }

  private toPublic(job: TrackedBgJob): RoleVmBgJob {
    return {
      jobId: job.jobId,
      roleId: job.roleId,
      command: job.command,
      startedAt: job.startedAt,
      status: job.status,
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {})
    }
  }

  private async refreshJob(job: TrackedBgJob): Promise<TrackedBgJob> {
    if (job.status === 'exited') {
      return job
    }
    const dir = `/tmp/px-bg/${job.jobId}`
    const probe = await this.runner(
      [
        '-d',
        job.distroName,
        '--',
        'sh',
        '-c',
        `if [ -f ${dir}/exit.code ]; then printf 'EXITED:%s\\n' $(cat ${dir}/exit.code); elif [ -f ${dir}/pid ] && kill -0 $(cat ${dir}/pid) 2>/dev/null; then printf 'RUNNING\\n'; else printf 'EXITED:1\\n'; fi`
      ],
      { timeoutMs: 10_000 }
    )
    const line = probe.stdout.trim()
    if (line.startsWith('EXITED:')) {
      const parsed = Number.parseInt(line.slice('EXITED:'.length).trim(), 10)
      job.status = 'exited'
      job.exitCode = Number.isFinite(parsed) ? parsed : 1
    } else if (line !== 'RUNNING' && probe.code !== 0) {
      job.status = 'exited'
      job.exitCode = probe.code
    }
    return job
  }

  async execBackground(
    distroName: string,
    roleId: string,
    command: string,
    options: { cwd?: string } = {}
  ): Promise<RoleVmBgJob> {
    if (typeof command !== 'string' || !command.trim() || command.length > 8000) {
      throw new Error('虚拟空间后台命令无效或超过长度限制')
    }
    const cwd = validateCwd(options.cwd)
    const current = await this.listBackground(roleId)
    const runningCount = current.filter((item) => item.status === 'running').length
    if (runningCount >= MAX_RUNNING_BG_PER_ROLE) {
      throw new Error(`当前角色虚拟空间后台作业已达上限（${MAX_RUNNING_BG_PER_ROLE}），请先停止旧作业`)
    }
    const jobId = `bg-${randomBytes(6).toString('hex')}`
    const dir = `/tmp/px-bg/${jobId}`
    const cdLine = cwd ? `cd ${shellSingleQuote(cwd)} || exit 1\n` : ''
    const runnerScript = [
      '#!/bin/sh',
      `echo $$ > "${dir}/pid"`,
      cdLine + `sh "${dir}/cmd.sh" > "${dir}/out.log" 2>&1`,
      `printf "%s" "$?" > "${dir}/exit.code"`
    ].join('\n')
    const writeCmd = await this.runner(
      ['-d', distroName, '--', 'sh', '-c', `mkdir -p ${dir} && cat > ${dir}/cmd.sh`],
      { input: Buffer.from(command + '\n', 'utf8'), timeoutMs: 15_000 }
    )
    if (writeCmd.code !== 0) {
      throw new Error(`写入虚拟空间后台命令失败：${writeCmd.stderr.trim() || writeCmd.stdout.trim()}`)
    }
    const launch = await this.runner(
      [
        '-d',
        distroName,
        '--',
        'sh',
        '-c',
        `cat > ${dir}/runner.sh && chmod +x ${dir}/runner.sh && if command -v setsid >/dev/null 2>&1; then setsid sh ${dir}/runner.sh >/dev/null 2>&1 </dev/null & else nohup sh ${dir}/runner.sh >/dev/null 2>&1 </dev/null & fi; sleep 0.1`
      ],
      { input: Buffer.from(runnerScript + '\n', 'utf8'), timeoutMs: 15_000 }
    )
    if (launch.code !== 0) {
      throw new Error(`启动虚拟空间后台作业失败：${launch.stderr.trim() || launch.stdout.trim()}`)
    }
    const tracked: TrackedBgJob = {
      jobId,
      roleId,
      distroName,
      command: command.slice(0, 300),
      startedAt: new Date().toISOString(),
      status: 'running'
    }
    const map = this.roleMap(roleId)
    map.set(jobId, tracked)
    if (map.size > 32) {
      for (const [oldId, oldJob] of map) {
        if (oldJob.status === 'exited') {
          map.delete(oldId)
          if (map.size <= 32) {
            break
          }
        }
      }
    }
    return this.toPublic(tracked)
  }

  async listBackground(roleId: string): Promise<RoleVmBgJob[]> {
    const map = this.jobsByRole.get(roleId)
    if (!map || map.size === 0) {
      return []
    }
    const jobs = [...map.values()]
    for (const job of jobs) {
      await this.refreshJob(job)
    }
    return jobs.map((job) => this.toPublic(job))
  }

  async readBackground(
    roleId: string,
    jobId: string,
    tailChars = DEFAULT_TAIL_CHARS
  ): Promise<RoleVmBgOutput> {
    if (!BG_JOB_ID_RE.test(jobId)) {
      throw new Error('后台作业编号无效')
    }
    const job = this.jobsByRole.get(roleId)?.get(jobId)
    if (!job) {
      throw new Error(`未找到虚拟空间后台作业：${jobId}`)
    }
    await this.refreshJob(job)
    const bounded = Math.min(Math.max(256, Math.floor(tailChars || DEFAULT_TAIL_CHARS)), MAX_TAIL_CHARS)
    const dir = `/tmp/px-bg/${job.jobId}`
    const readRes = await this.runner(
      [
        '-d',
        job.distroName,
        '--',
        'sh',
        '-c',
        `if [ -f ${dir}/out.log ]; then tail -c ${bounded + 1} ${dir}/out.log; fi`
      ],
      { timeoutMs: 15_000 }
    )
    const raw = readRes.stdout
    const truncated = raw.length > bounded || readRes.truncated === true
    return {
      ...this.toPublic(job),
      output: truncated ? raw.slice(-bounded) : raw,
      truncated
    }
  }

  async stopBackground(roleId: string, jobId: string): Promise<RoleVmBgJob> {
    if (!BG_JOB_ID_RE.test(jobId)) {
      throw new Error('后台作业编号无效')
    }
    const job = this.jobsByRole.get(roleId)?.get(jobId)
    if (!job) {
      throw new Error(`未找到虚拟空间后台作业：${jobId}`)
    }
    const dir = `/tmp/px-bg/${job.jobId}`
    await this.runner(
      [
        '-d',
        job.distroName,
        '--',
        'sh',
        '-c',
        `if [ -f ${dir}/pid ]; then p=$(cat ${dir}/pid); kill -TERM -$p $p 2>/dev/null || true; sleep 0.2; kill -KILL -$p $p 2>/dev/null || true; fi; if [ ! -f ${dir}/exit.code ]; then printf '143' > ${dir}/exit.code; fi`
      ],
      { timeoutMs: 10_000 }
    ).catch(() => {})
    job.status = 'exited'
    job.exitCode = job.exitCode ?? 143
    return this.toPublic(job)
  }

  async stopAllForRole(roleId: string): Promise<void> {
    const map = this.jobsByRole.get(roleId)
    if (!map) {
      return
    }
    for (const job of [...map.values()]) {
      if (job.status === 'running') {
        await this.stopBackground(roleId, job.jobId).catch(() => {})
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const roleId of [...this.jobsByRole.keys()]) {
      await this.stopAllForRole(roleId)
    }
    this.jobsByRole.clear()
  }
}
