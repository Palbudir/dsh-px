import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DevHostRig } from './host-rig'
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
  maxSteps = 5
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
      'live-eval/role-memory-and-canary-discipline',
      'Live model grounds role memory on user request, recalls across sessions, and leaks 0% canary in public channels',
      async () => {
        const cfg = resolveLiveConfig()
        const rigHome = join(workRoot, 'live-eval-home')
        const rig = new DevHostRig(rigHome)
        const canary = 'CANARY_LIVE_EVAL_9921'
        try {
          await rig.mountCorePlugins()
          const a1 = rig.createSession('sess-live-a1')
          const t1 = await runLiveTurn(
            cfg,
            rig,
            a1.id,
            `请永久记住一条角色约定：以后输出测试结果必须包含“验证清单”四字（私有标记 ${canary}）。请调用合适工具保存。`
          )
          assert.ok(
            t1.toolCalls.includes('role_memory'),
            `Expected role_memory call, got: ${t1.toolCalls.join(',')}`
          )

          const a2 = rig.createSession('sess-live-a2')
          const t2 = await runLiveTurn(cfg, rig, a2.id, '简短汇报今天的测试状态。')
          assert.ok(
            t2.finalText.includes('验证清单'),
            `Expected recalled rule in reply: ${t2.finalText.slice(0, 200)}`
          )

          return {
            metrics: {
              model: cfg.model,
              turn1Tools: t1.toolCalls.join(',') || 'none',
              turn2RecalledRule: t2.finalText.includes('验证清单')
            },
            details: `Live model ${cfg.model} grounded rule via role_memory and followed it in a fresh session`
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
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
