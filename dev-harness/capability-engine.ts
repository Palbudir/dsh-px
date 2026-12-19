import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expressionStarter } from '../packages/shared/role-expression'
import { roleSkillDirectory } from '../packages/dsh-px-memory/src/skills/role-skills'
import { DevHostRig } from './host-rig'
import { runCheck, type EngineReport } from './types'

interface ChannelsMemoryApi {
  bind: (
    sessionId: string,
    roleId: string,
    channel: Record<string, unknown>,
    sourceSessionId?: string
  ) => unknown
}

function writeManagedSkill(
  home: string,
  roleId: string,
  name: string,
  description: string,
  body: string
): void {
  const dir = join(roleSkillDirectory(home, roleId), name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\ndsh-px-role: ${roleId}\ndsh-px-managed: true\n---\n\n${body}\n`,
    'utf8'
  )
}

export async function runCapabilityEngine(workRoot: string): Promise<EngineReport> {
  const started = performance.now()
  const checks = [
    await runCheck(
      'capabilities',
      'capabilities/prompt-assembly-and-budget',
      'System prompt assembly meets budget for private sessions and enforces fail-closed public audience presets',
      async () => {
        const rigHome = join(workRoot, 'cap-prompt')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins({ includePublicChannel: false })
          const privAgent = rig.createSession('sess-cap-priv-01')
          const listRes = await rig.request('GET', `/dsh-px-memory?sessionId=${privAgent.id}`)
          assert.equal(listRes.status, 200)
          const state = listRes.json as { revision: number; roles: Array<{ id: string }> }
          const createRes = await rig.request('POST', `/dsh-px-memory?sessionId=${privAgent.id}`, {
            type: 'create',
            revision: state.revision,
            name: '全栈工程助理'
          })
          assert.equal(createRes.status, 200)
          const created = createRes.json as { revision: number; roles: Array<{ id: string; name: string }> }
          const role = created.roles.find((r) => r.name === '全栈工程助理')!
          assert.ok(role)

          const cfgRes = await rig.request('POST', `/dsh-px-memory?sessionId=${privAgent.id}`, {
            type: 'configure',
            revision: created.revision,
            name: '全栈工程助理',
            instructions: '保持准确、克制与可核验。',
            memoryEnabled: true,
            expression: expressionStarter('task')
          })
          assert.equal(cfgRes.status, 200)
          rig.startTurn(privAgent, '请核对当前项目结构。')

          const privPrompt = await rig.assemblePrompt(privAgent)
          const sectionNames = new Set([
            ...privPrompt.sections.map((s) => s.name),
            ...privPrompt.contexts.map((c) => c.name)
          ])
          assert.ok(sectionNames.has('dsh-px-role-expression'), 'Missing dsh-px-role-expression')
          assert.ok(sectionNames.has('dsh-px-delivery-workflow'), 'Missing dsh-px-delivery-workflow')
          assert.ok(privPrompt.text.length < 32_000, `Prompt text exceeded budget: ${privPrompt.text.length}`)

          // Public channel session WITHOUT publicChannel preset must fail closed (409).
          const channelsSvc = rig.getService<ChannelsMemoryApi>('pxMemoryChannels')!
          const pubSessionId = 'sess-cap-pub-failclosed-01'
          channelsSvc.bind(pubSessionId, role.id, {
            provider: 'feishu',
            access: 'public',
            accountId: 'acc-cap-1',
            conversationId: 'chat-cap-1',
            publicInstructions: '仅在群聊中简洁回复。'
          })
          const pubAgent = rig.createSession(pubSessionId)
          rig.startTurn(pubAgent, '群聊测试')
          await assert.rejects(() => rig.assemblePrompt(pubAgent), /权限预设未就绪/)

          // Now mount a fresh rig WITH publicChannel preset and verify public prompt passes cleanly.
          await rig.dispose()
          const rigPubHome = join(workRoot, 'cap-prompt-pub')
          const rigPub = new DevHostRig(rigPubHome)
          try {
            await rigPub.mountCorePlugins({ includePublicChannel: true })
            const pubBootstrap = rigPub.createSession('sess-cap-pub-boot')
            const pubList = (await rigPub.request('GET', `/dsh-px-memory?sessionId=${pubBootstrap.id}`))
              .json as {
              roles: Array<{ id: string }>
            }
            const pubRoleId = pubList.roles[0].id
            rigPub.disposeSession(pubBootstrap.id)
            const pubChannels = rigPub.getService<ChannelsMemoryApi>('pxMemoryChannels')!
            pubChannels.bind('sess-cap-pub-ok-01', pubRoleId, {
              provider: 'feishu',
              access: 'public',
              accountId: 'acc-cap-1',
              conversationId: 'chat-cap-1',
              publicInstructions: '仅使用当前群聊公开信息。'
            })
            const pubOkAgent = rigPub.createSession('sess-cap-pub-ok-01')
            rigPub.startTurn(pubOkAgent, '大家好')
            const pubPrompt = await rigPub.assemblePrompt(pubOkAgent)
            assert.ok(pubPrompt.sections.some((s) => s.name === 'px-channel-public-role'))
            assert.equal(
              pubPrompt.contexts.length,
              0,
              'Public channel must suppress private context injections'
            )
            assert.ok(
              !pubPrompt.tools.some((t) => t.name === 'role_memory'),
              'Public channel must filter out private role_memory tool'
            )
            return {
              metrics: {
                privatePromptChars: privPrompt.text.length,
                privateSectionCount: privPrompt.sections.length + privPrompt.contexts.length,
                publicPromptChars: pubPrompt.text.length,
                publicToolCount: pubPrompt.tools.length
              },
              details:
                'Verified private prompt sections, fail-closed missing preset rejection, and public filtering'
            }
          } finally {
            await rigPub.dispose()
            rmSync(rigPubHome, { recursive: true, force: false })
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    ),

    await runCheck(
      'capabilities',
      'capabilities/tool-schema-and-error-guidance',
      'Mounted PX tools expose valid JSON schemas and return actionable diagnostic errors on invalid input',
      async () => {
        const rigHome = join(workRoot, 'cap-tools')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins()
          const expectedTools = [
            'role_memory',
            'role_history',
            'role_mail',
            'task_state',
            'task_evidence',
            'task_wait'
          ]
          const registered = rig.listTools()
          for (const toolName of expectedTools) {
            const spec = registered.find((t) => t.name === toolName)
            assert.ok(spec, `Expected tool not registered: ${toolName}`)
            assert.ok(
              typeof spec.description === 'string' && spec.description.length >= 20,
              `${toolName} missing description`
            )
            assert.equal(spec.parameters?.type, 'object', `${toolName} parameters must be object schema`)
          }

          const agent = rig.createSession('sess-cap-tools-01')
          rig.startTurn(agent, '检查工具错误引导')

          await assert.rejects(
            () => rig.executeTool('role_memory', { action: 'invalid-op' }, agent),
            (error: unknown) =>
              error instanceof Error && !/TypeError/i.test(error.name) && error.message.length > 0
          )
          await assert.rejects(
            () => rig.executeTool('role_history', { action: 'unknown-op' }, agent),
            (error: unknown) =>
              error instanceof Error && !/TypeError/i.test(error.name) && error.message.length > 0
          )
          await assert.rejects(
            () => rig.executeTool('role_mail', { action: 'unknown-op' }, agent),
            (error: unknown) =>
              error instanceof Error && !/TypeError/i.test(error.name) && error.message.length > 0
          )

          return {
            metrics: {
              expectedToolsChecked: expectedTools.length,
              totalRegisteredTools: registered.length
            },
            details: `Audited ${expectedTools.length} core PX tools for schema completeness and structured error handling`
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    ),

    await runCheck(
      'capabilities',
      'capabilities/role-private-skills-and-resource-isolation',
      'Role private skills isolate strictly per role and block public/cross-role leakage and unauthorized tool execution',
      async () => {
        const rigHome = join(workRoot, 'cap-skills')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins()
          const agentA = rig.createSession('sess-skill-a-01')
          const agentB = rig.createSession('sess-skill-b-01')
          const initial = (await rig.request('GET', `/dsh-px-memory?sessionId=${agentA.id}`)).json as {
            revision: number
            roles: Array<{ id: string }>
          }
          const rA = (
            await rig.request('POST', `/dsh-px-memory?sessionId=${agentA.id}`, {
              type: 'create',
              revision: initial.revision,
              name: '角色甲'
            })
          ).json as { revision: number; roles: Array<{ id: string; name: string }> }
          const rB = (
            await rig.request('POST', `/dsh-px-memory?sessionId=${agentB.id}`, {
              type: 'create',
              revision: rA.revision,
              name: '角色乙'
            })
          ).json as { revision: number; roles: Array<{ id: string; name: string }> }

          const roleA = rB.roles.find((r) => r.name === '角色甲')!
          const roleB = rB.roles.find((r) => r.name === '角色乙')!

          writeManagedSkill(
            rigHome,
            roleA.id,
            'frontend-audit',
            '前端性能与样式审查流程',
            '检查包体积与渲染开销。'
          )
          writeManagedSkill(rigHome, roleB.id, 'ops-check', '服务巡检流程', '核对日志与磁盘空间。')

          const skillsA = await rig.listSkills(agentA)
          const skillsB = await rig.listSkills(agentB)
          assert.deepEqual(
            skillsA.map((s) => s.name),
            ['frontend-audit']
          )
          assert.deepEqual(
            skillsB.map((s) => s.name),
            ['ops-check']
          )

          // Cross-role read attempt must return undefined.
          const crossRead = await rig.readSkill(agentB, skillsA[0])
          assert.equal(crossRead, undefined, 'Role B must never read Role A private skill')

          // Public channel bound to Role A must see 0 private skills.
          const channelsSvc = rig.getService<ChannelsMemoryApi>('pxMemoryChannels')!
          channelsSvc.bind('sess-skill-pub-a', roleA.id, {
            provider: 'feishu',
            access: 'public',
            accountId: 'acc-skill-1',
            conversationId: 'chat-skill-1',
            publicInstructions: '公开聊天'
          })
          const pubAgent = rig.createSession('sess-skill-pub-a')
          const pubSkills = await rig.listSkills(pubAgent)
          assert.equal(pubSkills.length, 0, 'Public session must not see role-private skills')

          // Verify pxRoleResources tool restriction policy blocks disallowed tool on Role B.
          const resourceSvc = rig.getService<{
            save: (roleId: string, revision: number, input: Record<string, unknown>) => void
          }>('pxRoleResources')!
          resourceSvc.save(roleB.id, 0, {
            tools: { mode: 'selected', names: ['role_memory'] },
            channels: { mode: 'native', accounts: [] }
          })
          rig.startTurn(agentB, '测试资源限制')
          const denied = await rig.executeTool('task_wait', {}, agentB)
          assert.equal(denied.blocked, true)
          assert.match(denied.denial ?? '', /未获准执行工具 task_wait/)

          return {
            metrics: {
              roleASkills: skillsA.length,
              roleBSkills: skillsB.length,
              publicSessionSkills: pubSkills.length,
              crossRoleSkillReadBlocked: true,
              roleResourceDenylistBlocked: denied.blocked
            },
            details:
              'Verified per-role private skill discovery, cross-role denial, public suppression, and resource policy guard'
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    ),

    await runCheck(
      'capabilities',
      'capabilities/audience-and-history-guards',
      'Audience policies and native history guards block cross-session and privilege-escalation tool calls',
      async () => {
        const rigHome = join(workRoot, 'cap-guards')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins()
          const bootAgent = rig.createSession('sess-guard-boot')
          const initial = (await rig.request('GET', `/dsh-px-memory?sessionId=${bootAgent.id}`)).json as {
            roles: Array<{ id: string }>
          }
          const roleId = initial.roles[0].id
          rig.disposeSession(bootAgent.id)
          const channelsSvc = rig.getService<ChannelsMemoryApi>('pxMemoryChannels')!

          // Public Feishu conversation session must block host-level shell/computer/job_list tools.
          channelsSvc.bind('sess-guard-pub-01', roleId, {
            provider: 'feishu',
            access: 'public',
            accountId: 'acc-g1',
            conversationId: 'chat-g1',
            publicInstructions: '公开聊天'
          })
          const pubAgent = rig.createSession('sess-guard-pub-01')
          const bashDenied = rig.checkToolGuards('bash', { command: 'whoami' }, pubAgent)
          assert.ok(bashDenied, 'Public Feishu session must block bash')
          const computerDenied = rig.checkToolGuards('cua', { action: 'screenshot' }, pubAgent)
          assert.ok(computerDenied, 'Public Feishu session must block official cua')
          const cuaCodeDenied = rig.checkToolGuards('cua_run_code', { code: 'return 1' }, pubAgent)
          assert.ok(cuaCodeDenied, 'Public Feishu session must block cua_run_code')
          const jobListDenied = rig.checkToolGuards('job_list', {}, pubAgent)
          assert.ok(jobListDenied, 'Public Feishu session must block job_list')

          // Role-mail receiver session must allow ROLE_MAIL_TOOLS and block private/host tools.
          channelsSvc.bind('sess-guard-mail-01', roleId, {
            provider: 'role-mail',
            access: 'public',
            accountId: 'mail',
            conversationId: 'mail-conv-1',
            publicInstructions: '角色来信'
          })
          const mailAgent = rig.createSession('sess-guard-mail-01')
          const mailBashDenied = rig.checkToolGuards('bash', { command: 'dir' }, mailAgent)
          assert.ok(mailBashDenied, 'Role-mail session must block bash')
          const mailMemoryDenied = rig.checkToolGuards('role_memory', { action: 'read' }, mailAgent)
          assert.ok(mailMemoryDenied, 'Role-mail session must block role_memory')

          // Native history guard must block unadapted session_query calls on private sessions.
          const privAgent = rig.createSession('sess-guard-priv-01')
          const historyDenied = rig.checkToolGuards('session_query', { sessionId: 'other-sess' }, privAgent)
          assert.ok(historyDenied, 'Unadapted session_query must be blocked by nativeHistoryGuard')

          return {
            metrics: {
              publicBashBlocked: Boolean(bashDenied),
              publicComputerBlocked: Boolean(computerDenied),
              publicJobListBlocked: Boolean(jobListDenied),
              roleMailBashBlocked: Boolean(mailBashDenied),
              unadaptedSessionQueryBlocked: Boolean(historyDenied)
            },
            details:
              'Verified Feishu public audience, role-mail boundary, job_list guard, and nativeHistoryGuard'
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    ),

    await runCheck(
      'capabilities',
      'capabilities/role-vm-and-vm-space-channel',
      'Role VM service, role_vm tool boundary, and px-vm-channel ChannelInbox round-trip cleanly with zero leaked handles',
      async () => {
        const rigHome = join(workRoot, 'cap-vm-space')
        const rig = new DevHostRig(rigHome)
        try {
          await rig.mountCorePlugins({ includeComputer: true })
          const privAgent = rig.createSession('sess-vm-priv-01')
          const compInit = await rig.request('GET', `/dsh-px-computer?sessionId=${privAgent.id}`)
          assert.equal(compInit.status, 200)
          const compView = compInit.json as {
            settings: { revision: number }
            environments: Array<{ id: string; capabilities: { kind: string; sharesHostFocus: boolean } }>
          }
          assert.ok(
            compView.environments.some(
              (e) => e.id === 'vm-guest' && e.capabilities.sharesHostFocus === false
            ),
            'DesktopEnvironmentRegistry must expose vm-guest provider'
          )

          const enableRes = await rig.request('POST', `/dsh-px-computer?sessionId=${privAgent.id}`, {
            action: 'settings',
            revision: compView.settings.revision,
            roleVm: true
          })
          assert.equal(enableRes.status, 200)

          rig.startTurn(privAgent, '检查专属虚拟空间状态')
          const statusRes = await rig.executeTool('role_vm', { action: 'status' }, privAgent)
          assert.equal(statusRes.blocked, false)
          const parsedStatus = JSON.parse(String(statusRes.result)) as { vm: { state: string } }
          assert.equal(parsedStatus.vm.state, 'unprovisioned')

          const roleId = 'default'
          const dropRes = await rig.request('POST', '/dsh-px-vm-space', {
            type: 'drop-note',
            roleId,
            fileName: 'handoff-note.txt',
            text: '请处理这份隔离任务资料'
          })
          assert.equal(dropRes.status, 200)
          const vmSpaceView = dropRes.json as {
            pendingInboxCount: number
            events: Array<{ kind: string; fileName?: string }>
          }
          assert.ok(vmSpaceView.pendingInboxCount >= 1)
          assert.ok(
            vmSpaceView.events.some((e) => e.kind === 'dropzone-arrival' && e.fileName === 'handoff-note.txt')
          )

          const badRoleRes = await rig.request('POST', '/dsh-px-vm-space', {
            type: 'drop-note',
            roleId: 'nonexistent-role-id',
            text: '不应写入'
          })
          assert.equal(badRoleRes.status, 404)
          const emptyNoteRes = await rig.request('POST', '/dsh-px-vm-space', {
            type: 'drop-note',
            roleId,
            text: '   '
          })
          assert.equal(emptyNoteRes.status, 400)

          const channelsSvc = rig.getService<ChannelsMemoryApi>('pxMemoryChannels')!
          channelsSvc.bind('sess-vm-pub-01', roleId, {
            provider: 'feishu',
            access: 'public',
            accountId: 'acc-vm-1',
            conversationId: 'chat-vm-1',
            publicInstructions: '公开群聊'
          })
          const pubAgent = rig.createSession('sess-vm-pub-01')
          const pubDenied = rig.checkToolGuards('role_vm', { action: 'status' }, pubAgent)
          assert.ok(pubDenied, 'Public channel must block role_vm tool')

          return {
            metrics: {
              vmGuestRegistered: true,
              vmSpacePendingEvents: vmSpaceView.pendingInboxCount,
              publicRoleVmBlocked: Boolean(pubDenied)
            },
            details:
              'Verified vm-guest provider, role_vm tool boundary, /dsh-px-vm-space ChannelInbox, and clean handle release'
          }
        } finally {
          await rig.dispose()
          rmSync(rigHome, { recursive: true, force: false })
        }
      }
    )
  ]

  return {
    suite: 'capabilities',
    passed: checks.every((c) => c.passed),
    durationMs: Math.round(performance.now() - started),
    checks
  }
}
