import test from 'node:test'
import assert from 'node:assert/strict'
import { AudiencePolicies } from '../../packages/shared/audience-policy'
import { validateSessionChannel } from '../../packages/shared/subject-context'
import { QQ_CONVERSATION_TOOLS } from '../../packages/shared/channel-source'
import {
  isPersonalCliOrShellTool,
  publicToolBoundaryError,
  registerChannelAudiencePolicy
} from '../../packages/dsh-px-channels/src/channels-attention'
import { installPublicChannelAgent } from '../../packages/dsh-px-channels/src/channel-public-agent'
import { installChannelTaskAudience } from '../../packages/dsh-px-channels/src/channel-task-audience'
import {
  IM_STATUS_ONLINE,
  officialBotFingerprint,
  readOfficialImHistory,
  sendOfficialImReply
} from '../../packages/dsh-px-channels/src/core/official-im'
import type { ImBot, ImBotId } from '@deepseek-ai/dsh-im-connector'
import type { ImChatKey, ImMessageKey, ImSourceId } from '@deepseek-ai/dsh-im'

test('pxAudiencePolicies protects untrusted feishu, qq-official, and personal qq public chats from shell, lark-cli, and personal feishu skills', () => {
  const policies = new AudiencePolicies()
  let taskAuthorized = true
  const host = {
    pxAudiencePolicies: policies,
    get: (name: string) => (name === 'pxChannels' ? { taskAllowed: () => taskAuthorized } : undefined),
    effect: (fn: () => () => void) => {
      fn()
    }
  }
  registerChannelAudiencePolicy(host)
  // Coexistence with personal QQ (dsh-onebot-qq@0.12.1-px.1)
  policies.register('qq', {
    section: 'px-qq-public-role',
    check: (exec, binding) => {
      if (binding.channel.task) return undefined
      return publicToolBoundaryError(
        exec.name,
        ['qq_public_knowledge', 'qq_task', ...QQ_CONVERSATION_TOOLS],
        'QQ '
      )
    }
  })

  assert.equal(policies.section('feishu'), 'px-channel-public-role')
  assert.equal(policies.section('qq-official'), 'px-channel-public-role')
  assert.equal(policies.section('qq'), 'px-qq-public-role')

  const forbidden = [
    'bash',
    'shell',
    'exec',
    'powershell',
    'terminal',
    'run_command',
    'lark-cli',
    'lark_cli',
    'feishu_doc',
    'lark_calendar',
    'dsh_feishu_cli',
    'im_send',
    'im_history',
    'skill',
    'load_skill'
  ]
  for (const tool of forbidden) {
    assert.equal(isPersonalCliOrShellTool(tool), true, `expected ${tool} to be classified restricted`)
    for (const provider of ['feishu', 'qq-official', 'qq'] as const) {
      const denied = policies.check(
        { name: tool, agent: { id: 'pub-1', session: { id: 'pub-1' } } },
        {
          channel: {
            provider,
            accountId: provider === 'qq' ? '10001' : `${provider === 'feishu' ? 'lark' : 'qq'}:app1`,
            conversationId: provider === 'qq' ? 'group:20002' : 'chat_1',
            access: 'public',
            publicInstructions: ''
          }
        }
      )
      assert.ok(denied && denied.includes('lark-cli'), `${provider} public chat must block ${tool}`)
    }
  }

  // Allowed public conversation tools pass for both feishu & qq-official
  for (const provider of ['feishu', 'qq-official'] as const) {
    assert.equal(
      policies.check(
        { name: 'channel_reply', agent: { id: 'pub-1', session: { id: 'pub-1' } } },
        {
          channel: {
            provider,
            accountId: provider === 'feishu' ? 'lark:cli_1' : 'qq:102106848',
            conversationId: 'chat_1',
            access: 'public',
            publicInstructions: ''
          }
        }
      ),
      undefined
    )
  }

  // Authorized task sessions retain local shell / lark-cli access when taskAllowed is true
  for (const provider of ['feishu', 'qq-official'] as const) {
    const taskBinding = {
      channel: {
        provider,
        accountId: provider === 'feishu' ? 'lark:cli_1' : 'qq:102106848',
        conversationId: 'chat_1',
        access: 'public' as const,
        publicInstructions: '',
        task: { requesterId: 'owner_1', rootSessionId: 'task-1' }
      }
    }
    validateSessionChannel(taskBinding.channel)
    assert.equal(
      policies.check({ name: 'bash', agent: { id: 'task-1', session: { id: 'task-1' } } }, taskBinding),
      undefined
    )
    assert.equal(
      policies.check({ name: 'lark_cli', agent: { id: 'task-1', session: { id: 'task-1' } } }, taskBinding),
      undefined
    )
    taskAuthorized = false
    assert.match(
      policies.check({ name: 'bash', agent: { id: 'task-1', session: { id: 'task-1' } } }, taskBinding) ?? '',
      /授权已失效/
    )
    taskAuthorized = true
  }
})

test('installPublicChannelAgent & installChannelTaskAudience enforce boundaries for both feishu and qq-official', async () => {
  for (const provider of ['feishu', 'qq-official'] as const) {
    const guards: Array<(exec: any) => string | undefined> = []
    let assembleHandler: ((p: any, ctx: any, next: () => Promise<any>) => Promise<any>) | undefined
    let promptSection: ((input: any) => string) | undefined
    const publicChannel = {
      provider,
      accountId: provider === 'feishu' ? 'lark:cli_1' : 'qq:102106848',
      conversationId: 'chat_pub',
      access: 'public' as const,
      publicInstructions: 'be brief'
    }
    const pubCtx: any = {
      pxMemoryChannels: {
        version: 1,
        inspect: () => ({ binding: { roleId: 'r1', channel: publicChannel } }),
        currentRole: () => ({ name: 'Tester', expression: {} }),
        expressionContext: () => ({})
      },
      tools: {
        presentAs: () => () => {},
        guard: (fn: (exec: any) => string | undefined) => {
          guards.push(fn)
          return () => {}
        },
        register: () => () => {}
      },
      systemPrompt: {
        section: (spec: any) => {
          promptSection = spec.text
          return () => {}
        }
      },
      on: (event: string, fn: any) => {
        if (event === 'system-prompt/assemble') assembleHandler = fn
        return () => {}
      },
      effect: (fn: () => any) => {
        const res = fn()
        if (res && typeof res[Symbol.iterator] === 'function') {
          for (const _ of res) {
            // run generator
          }
        }
      }
    }
    installPublicChannelAgent(pubCtx)
    const fakeAgent = { id: 's-pub', session: { id: 's-pub' }, ctx: { on: () => () => {} } }
    assert.match(promptSection!({ agent: fakeAgent }), /lark-cli/)
    assert.ok(guards[0]({ name: 'bash', agent: fakeAgent })?.includes('lark-cli'))
    assert.ok(guards[0]({ name: 'feishu_doc', agent: fakeAgent })?.includes('lark-cli'))
    assert.equal(guards[0]({ name: 'channel_reply', agent: fakeAgent }), undefined)

    const assembled = await assembleHandler!({}, { agent: fakeAgent }, async () => ({
      contexts: [{ name: 'feishu-personal-cli' }],
      tools: [{ name: 'bash' }, { name: 'feishu_doc' }, { name: 'im_send' }, { name: 'channel_reply' }]
    }))
    assert.deepEqual(assembled.contexts, [])
    assert.deepEqual(
      assembled.tools.map((t: { name: string }) => t.name),
      ['channel_reply']
    )

    // Task audience blocks cross-channel im_* while allowing bash/lark_cli for authorized task
    const taskGuards: Array<(exec: any) => string | undefined> = []
    const taskChannel = { ...publicChannel, task: { requesterId: 'owner', rootSessionId: 's-task' } }
    const taskAgent: any = { id: 's-task', session: { id: 's-task' } }
    const taskCtx: any = {
      pxChannels: { taskAllowed: () => true, prepareTaskStep: async () => true },
      pxMemoryChannels: {
        version: 1,
        inspect: () => ({ binding: { roleId: 'r1', channel: taskChannel } }),
        currentRole: () => ({ name: 'Tester', expression: {} }),
        expressionContext: () => ({})
      },
      tools: {
        guard: (fn: (exec: any) => string | undefined) => taskGuards.push(fn),
        register: () => () => {}
      },
      systemPrompt: { section: () => () => {} },
      on: () => () => {},
      effect: () => {}
    }
    installChannelTaskAudience(taskCtx, taskAgent)
    assert.ok(taskGuards[0]({ name: 'im_send', agent: taskAgent })?.includes('跨渠道'))
    assert.equal(taskGuards[0]({ name: 'bash', agent: taskAgent }), undefined)
    assert.equal(taskGuards[0]({ name: 'lark_cli', agent: taskAgent }), undefined)
  }
})

test('sendOfficialImReply omits expired quotes safely and readOfficialImHistory reads bounded thread history', async () => {
  const bot: ImBot = {
    id: 'bot-qq1' as ImBotId,
    platform: 'qq',
    label: 'Official QQ',
    appId: '102106848',
    satoriId: 'qq:102106848',
    options: {},
    enabled: true,
    access: { chats: [], users: [], writable: true },
    createdAt: 1,
    updatedAt: 1
  }
  const fp = officialBotFingerprint(bot)
  const sentCalls: Array<{ chat: string; text: string; options: any }> = []
  const storedKey = 'qq:102106848|m_existing' as ImMessageKey
  const chatKey = 'qq:102106848|group_1' as ImChatKey
  const im = {
    history: {
      get: (key: ImMessageKey) =>
        key === storedKey
          ? {
              key: storedKey,
              seq: 5,
              chat: {
                key: chatKey,
                bot: bot.satoriId,
                ref: { id: 'group_1', type: 'group' as const },
                source: 'im-connector:bot-qq1' as ImSourceId
              },
              sender: { id: 'u1', self: false },
              content: { type: 'message' as const, attrs: {}, children: [] } as any,
              text: 'hi',
              mentions: { self: false, all: false, users: [] },
              addressed: false,
              time: 1000,
              via: 'platform' as const
            }
          : undefined,
      before: () => [
        {
          key: storedKey,
          seq: 5,
          chat: {
            key: chatKey,
            bot: bot.satoriId,
            ref: { id: 'group_1', type: 'group' as const },
            source: 'im-connector:bot-qq1' as ImSourceId
          },
          sender: { id: 'u1', name: 'Bob', self: false },
          content: { type: 'message' as const, attrs: {}, children: [] } as any,
          text: 'hi',
          mentions: { self: false, all: false, users: [] },
          addressed: false,
          time: 1000,
          via: 'platform' as const
        }
      ],
      after: () => [],
      latest: () => undefined
    },
    send: async (chat: ImChatKey, text: string, options?: any) => {
      sentCalls.push({ chat, text, options })
      return {
        status: 'confirmed' as const,
        handle: { bot: bot.satoriId, parts: [{ id: 'out_1', time: 1 }] } as any
      }
    }
  }
  const imConnector = {
    list: () => [bot],
    state: () => ({ kind: 'running' as const, status: IM_STATUS_ONLINE }),
    observe: () => () => {}
  }

  // Expired quote is omitted instead of throwing ImError('access')
  await sendOfficialImReply({
    im,
    imConnector,
    provider: 'qq-official',
    accountId: bot.satoriId,
    expectedFingerprint: fp,
    reply: {
      chatKey,
      messageKey: 'qq:102106848|expired_msg',
      messageId: 'expired_msg',
      conversationId: 'group_1'
    },
    text: 'hello',
    operationId: 'op-1',
    signal: new AbortController().signal
  })
  assert.equal(sentCalls[0].options.quote, undefined)

  // Stored quote IS passed
  await sendOfficialImReply({
    im,
    imConnector,
    provider: 'qq-official',
    accountId: bot.satoriId,
    expectedFingerprint: fp,
    reply: { chatKey, messageKey: storedKey, messageId: 'm_existing', conversationId: 'group_1' },
    text: 'reply',
    operationId: 'op-2',
    signal: new AbortController().signal
  })
  assert.equal(sentCalls[1].options.quote, storedKey)

  const history = readOfficialImHistory({
    im,
    imConnector,
    provider: 'qq-official',
    accountId: bot.satoriId,
    expectedFingerprint: fp,
    reply: { chatKey, conversationId: 'group_1' },
    args: { scope: 'group', limit: 10 }
  })
  assert.equal(history.messages.length, 1)
  assert.equal(history.messages[0].messageId, 'm_existing')
  assert.equal(history.messages[0].senderName, 'Bob')
})
