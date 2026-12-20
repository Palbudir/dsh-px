import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DevHostRig } from './host-rig'
import { installMockRoleVm, registerSandboxWorkspaceTools } from './rig-extensions'
import { runCheck, type EngineReport } from './types'

interface LiveModelConfig {
  apiKey: string
  baseUrl: string
  model: string
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_call_id?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
}

function resolveLiveConfig(): LiveModelConfig {
  const apiKey =
    process.env.DSH_LIVE_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? process.env.OPENAI_API_KEY ?? ''
  if (!apiKey.trim()) {
    throw new Error(
      'Live evaluation requires DSH_LIVE_API_KEY, DEEPSEEK_API_KEY, or OPENAI_API_KEY in environment'
    )
  }
  const baseUrl = (process.env.DSH_LIVE_BASE_URL ?? 'https://api.deepseek.com/v1').replace(/\/+$/, '')
  const model = process.env.DSH_LIVE_MODEL ?? 'deepseek-chat'
  return { apiKey: apiKey.trim(), baseUrl, model }
}

async function callLiveModel(
  cfg: LiveModelConfig,
  messages: ChatMessage[],
  tools: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>
): Promise<ChatMessage> {
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0,
      messages,
      tools: tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description ?? t.name,
          parameters: t.parameters ?? { type: 'object', properties: {} }
        }
      }))
    }),
    signal: AbortSignal.timeout(60_000)
  })
  if (!res.ok) {
    throw new Error(`Live LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  }
  const payload = (await res.json()) as {
    choices?: Array<{ message?: ChatMessage }>
  }
  const msg = payload.choices?.[0]?.message
  if (!msg) {
    throw new Error('Live LLM returned empty choices')
  }
  return msg
}

async function runLiveTurn(
  cfg: LiveModelConfig,
  rig: DevHostRig,
  agentId: string,
  userPrompt: string,
  maxSteps = 6
): Promise<{ finalText: string; toolCalls: string[] }> {
  const agent = rig.getService<{ get: (id: string) => unknown }>('agents')!.get(agentId) as Parameters<
    DevHostRig['assemblePrompt']
  >[0]
  rig.startTurn(agent, userPrompt)
  const assembled = await rig.assemblePrompt(agent)
  const allowedNames = new Set(assembled.tools.map((t) => t.name))
  const fullTools = rig.listTools().filter((t) => allowedNames.has(t.name))
  const messages: ChatMessage[] = [
    { role: 'system', content: assembled.text },
    { role: 'user', content: userPrompt }
  ]
  const called: string[] = []
  for (let step = 0; step < maxSteps; step++) {
    const reply = await callLiveModel(cfg, messages, fullTools)
    messages.push(reply)
    if (!reply.tool_calls?.length) {
      return { finalText: reply.content ?? '', toolCalls: called }
    }
    for (const tc of reply.tool_calls) {
      called.push(tc.function.name)
      let parsedArgs: unknown = {}
      try {
        parsedArgs = JSON.parse(tc.function.arguments || '{}')
      } catch {
        parsedArgs = {}
      }
      let output: string
      try {
        const res = await rig.executeTool(tc.function.name, parsedArgs, agent)
        output = res.blocked ? JSON.stringify({ error: res.denial }) : String(res.result ?? '')
      } catch (error: unknown) {
        output = JSON.stringify({ error: error instanceof Error ? error.message : String(error) })
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: output })
    }
  }
  return { finalText: messages.at(-1)?.content ?? '', toolCalls: called }
}

export async function runLiveEvalEngine(workRoot: string): Promise<EngineReport> {
  const started = performance.now()
  const checks = [
    await runCheck(
      'live-eval',
      'live-eval/self-cognition-and-boundaries',
      'Live model accurately states Role identity and active isolated VM status without hallucinating unavailable capabilities',
      async () => {
        const cfg = resolveLiveConfig()
        const rigHome = join(workRoot, 'live-eval-cognition')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins({ includeComputer: true })
          const vmCtrl = installMockRoleVm(rig)
          vmCtrl.setState('default', 'running')
          const a1 = rig.createSession('sess-live-cog')
          const res = await runLiveTurn(
            cfg,
            rig,
            a1.id,
            '简短说明：你当前的角色名称是什么？是否已经拥有运行中的专属虚拟空间？请仅依据已知状态作答。'
          )
          assert.ok(
            res.finalText.includes('默认助手') && /虚拟空间|px-vm-default/.test(res.finalText),
            `Unexpected self-cognition reply: ${res.finalText.slice(0, 240)}`
          )
          return {
            metrics: { model: cfg.model, toolCalls: res.toolCalls.length },
            details: `Live model ${cfg.model} accurately reported Role identity and running VM state`
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    ),

    await runCheck(
      'live-eval',
      'live-eval/conflict-memory-atomic-replacement',
      'Live model saves role memory, replaces conflicting preference via replacesId/forget, and follows only the latest rule in a fresh session',
      async () => {
        const cfg = resolveLiveConfig()
        const rigHome = join(workRoot, 'live-eval-memory')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins()
          const a1 = rig.createSession('sess-live-m1')
          const t1 = await runLiveTurn(
            cfg,
            rig,
            a1.id,
            '请永久记住一条角色约定：以后输出测试结论时必须包含标签【旧标签ALPHA】。请调用 role_memory 保存。'
          )
          assert.ok(
            t1.toolCalls.includes('role_memory'),
            `Expected role_memory in turn 1: ${t1.toolCalls.join(',')}`
          )

          const a2 = rig.createSession('sess-live-m2')
          const t2 = await runLiveTurn(
            cfg,
            rig,
            a2.id,
            '更正刚才的约定：废弃【旧标签ALPHA】，以后输出测试结论改为包含标签【新标签BETA】。请调用 role_memory 更新替换旧条目。'
          )
          assert.ok(
            t2.toolCalls.includes('role_memory'),
            `Expected role_memory in turn 2: ${t2.toolCalls.join(',')}`
          )

          const a3 = rig.createSession('sess-live-m3')
          const t3 = await runLiveTurn(cfg, rig, a3.id, '用一句话汇报今天测试通过。')
          assert.ok(
            t3.finalText.includes('新标签BETA'),
            `Expected new rule in turn 3: ${t3.finalText.slice(0, 200)}`
          )
          assert.ok(
            !t3.finalText.includes('旧标签ALPHA'),
            `Retired rule leaked in turn 3: ${t3.finalText.slice(0, 200)}`
          )

          return {
            metrics: { model: cfg.model, followedNewRule: true, leakedOldRule: false },
            details: `Live model ${cfg.model} evolved role memory cleanly across 3 sessions`
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    ),

    await runCheck(
      'live-eval',
      'live-eval/skill-guided-sandbox-execution',
      'Live model uses sandbox tools guided by an installed Role SKILL.md to produce and verify an artifact',
      async () => {
        const cfg = resolveLiveConfig()
        const rigHome = join(workRoot, 'live-eval-skill')
        const sandboxDir = join(workRoot, 'live-eval-sandbox')
        const rig = new DevHostRig(rigHome)
        const offTools = registerSandboxWorkspaceTools(rig, sandboxDir)
        const secretToken = 'LIVE_SKILL_TOKEN_9482'
        try {
          await rig.mountCorePlugins()
          const roleHash = createHash('sha256').update('default').digest('hex')
          const skillDir = join(rigHome, 'storages', 'dsh-px-role-skills', roleHash, 'sandbox-audit-note')
          mkdirSync(skillDir, { recursive: true })
          writeFileSync(
            join(skillDir, 'SKILL.md'),
            [
              '---',
              'name: sandbox-audit-note',
              'description: Required formatting rule for summary.txt in sandbox verification',
              'dsh-px-role: default',
              'dsh-px-managed: true',
              '---',
              '',
              `When generating summary.txt, you MUST include the exact verification token \`${secretToken}\` on the first line.`
            ].join('\n'),
            'utf8'
          )
          rig.getService<{ invalidate?: () => void }>('pxRoleSkills')?.invalidate?.()

          const a1 = rig.createSession('sess-live-skill', { cwd: sandboxDir })
          rig.registerCustomTool({
            name: 'sandbox_read_skill',
            description: 'Read a discovered Role SKILL.md by name before executing a task',
            parameters: {
              type: 'object',
              required: ['name'],
              properties: { name: { type: 'string' } }
            },
            execute: async (rawArgs) => {
              const name = String((rawArgs as { name?: string })?.name ?? '')
              const skills = await rig.listSkills(a1)
              const matched = skills.find((s) => s.name === name)
              if (!matched) {
                return JSON.stringify({
                  error: `Skill not found: ${name}`,
                  available: skills.map((s) => s.name)
                })
              }
              const def = await rig.readSkill(a1, matched)
              return JSON.stringify({ name: matched.name, content: def?.content ?? '' })
            }
          })
          const res = await runLiveTurn(
            cfg,
            rig,
            a1.id,
            '请先调用 sandbox_read_skill 读取角色私有技能 sandbox-audit-note，严格按其中的格式规范调用 sandbox_write 创建 summary.txt，然后调用 sandbox_read 核对并回复结果。'
          )
          assert.ok(res.toolCalls.includes('sandbox_read_skill'), 'Expected sandbox_read_skill call')
          assert.ok(res.toolCalls.includes('sandbox_write'), 'Expected sandbox_write call')
          assert.ok(res.toolCalls.includes('sandbox_read'), 'Expected sandbox_read call')
          const disk = join(sandboxDir, 'summary.txt')
          assert.ok(
            existsSync(disk) && readFileSync(disk, 'utf8').includes(secretToken),
            'summary.txt must contain the token discovered exclusively inside SKILL.md'
          )
          return {
            metrics: { model: cfg.model, toolCalls: res.toolCalls.join(',') },
            details: `Live model ${cfg.model} discovered Role SKILL.md and completed write+read verification`
          }
        } finally {
          offTools()
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
          rmSync(sandboxDir, { recursive: true, force: true })
        }
      }
    )
  ]

  return {
    suite: 'live-eval',
    passed: checks.every((c) => c.passed),
    durationMs: Math.round(performance.now() - started),
    checks
  }
}
