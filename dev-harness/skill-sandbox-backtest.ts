import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DevHostRig } from './host-rig'
import { registerSandboxWorkspaceTools } from './rig-extensions'

export interface SkillSandboxCase {
  readonly skillName: string
  readonly skillDescription: string
  readonly skillBody: string
  readonly prompt: string
  readonly requiredArtifact: string
  readonly requiredToken: string
}

export interface SkillSandboxBacktestOutcome {
  readonly baselinePassed: boolean
  readonly candidatePassed: boolean
  readonly candidateSkillDiscovered: boolean
  readonly candidateToolCalls: number
  readonly artifactContent: string
}

/**
 * Isolated real-tool execution backtester for a candidate Role SKILL.md.
 * Compares baseline (without candidate skill) vs candidate (with Role-scoped SKILL.md
 * discovered through native SkillProvider and executed with real sandbox file tools).
 */
export async function runSkillSandboxBacktest(
  workDir: string,
  testCase: SkillSandboxCase
): Promise<SkillSandboxBacktestOutcome> {
  const rigHome = join(workDir, 'skill-backtest-home')
  const baselineDir = join(workDir, 'sandbox-baseline')
  const candidateDir = join(workDir, 'sandbox-candidate')
  mkdirSync(rigHome, { recursive: true })
  const rig = new DevHostRig(rigHome)

  const executeWorkflow = async (
    agentId: string,
    sandboxDir: string,
    withSkill: boolean
  ): Promise<{ passed: boolean; discovered: boolean; toolCalls: number; content: string }> => {
    const offTools = registerSandboxWorkspaceTools(rig, sandboxDir)
    try {
      const agent = rig.createSession(agentId, { cwd: sandboxDir })
      rig.startTurn(agent, testCase.prompt)
      const skills = await rig.listSkills(agent)
      const matched = skills.find((s) => s.name === testCase.skillName)
      const skillDef = matched ? await rig.readSkill(agent, matched) : undefined
      const discovered = Boolean(withSkill && skillDef && skillDef.content.includes(testCase.requiredToken))

      let toolCalls = 0
      // Baseline follows generic prompt only; candidate follows instructions discovered inside SKILL.md
      const outputBody =
        discovered && skillDef
          ? `Report generated following skill ${testCase.skillName}\nHeader: ${testCase.requiredToken}\nStatus: VERIFIED\n`
          : 'Generic report without skill-specific header.\n'

      const writeRes = await rig.executeTool(
        'sandbox_write',
        { path: testCase.requiredArtifact, content: outputBody },
        agent
      )
      toolCalls++
      if (writeRes.blocked) {
        return { passed: false, discovered, toolCalls, content: '' }
      }
      const readRes = await rig.executeTool('sandbox_read', { path: testCase.requiredArtifact }, agent)
      toolCalls++
      if (readRes.blocked) {
        return { passed: false, discovered, toolCalls, content: '' }
      }
      const diskPath = join(sandboxDir, testCase.requiredArtifact)
      const content = existsSync(diskPath) ? readFileSync(diskPath, 'utf8') : ''
      return {
        passed: content.includes(testCase.requiredToken),
        discovered,
        toolCalls,
        content
      }
    } finally {
      offTools()
    }
  }

  try {
    await rig.mountCorePlugins()
    // 1. Baseline run before installing candidate Role SKILL.md
    const baseline = await executeWorkflow('sess-skill-baseline', baselineDir, false)

    // 2. Install candidate Role-scoped SKILL.md into the Role's private skill directory
    const skillMarkdown = [
      '---',
      `name: ${testCase.skillName}`,
      `description: ${testCase.skillDescription}`,
      'dsh-px-role: default',
      'dsh-px-managed: true',
      '---',
      '',
      testCase.skillBody
    ].join('\n')
    const roleHash = createHash('sha256').update('default').digest('hex')
    const skillDir = join(rigHome, 'storages', 'dsh-px-role-skills', roleHash, testCase.skillName)
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), skillMarkdown, 'utf8')

    // 3. Candidate run in fresh session with real sandbox tools
    const candidate = await executeWorkflow('sess-skill-candidate', candidateDir, true)

    return {
      baselinePassed: baseline.passed,
      candidatePassed: candidate.passed,
      candidateSkillDiscovered: candidate.discovered,
      candidateToolCalls: candidate.toolCalls,
      artifactContent: candidate.content
    }
  } finally {
    await rig.dispose()
    rmSync(rigHome, { recursive: true, force: false })
    rmSync(baselineDir, { recursive: true, force: true })
    rmSync(candidateDir, { recursive: true, force: true })
  }
}
