import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type {
  ImChatKey,
  ImMessage,
  ImMessageEvent,
  ImMessageKey,
  ImOutcome,
  ImSourceId
} from '@deepseek-ai/dsh-im'
import type { ImBot, ImBotId, ImBotState } from '@deepseek-ai/dsh-im-connector'
import { ChannelInbox } from '../../packages/dsh-px-channels/src/core/channel-inbox'
import { startOfficialImConsumer } from '../../packages/dsh-px-channels/src/core/official-im-consumer'
import {
  IM_STATUS_ONLINE,
  createOfficialImRouter,
  officialBotFingerprint,
  type OfficialImIntake,
  type OfficialImMessageHandler
} from '../../packages/dsh-px-channels/src/core/official-im'

function makeBot(platform: 'lark' | 'qq', appId: string, id = `bot-${appId}`): ImBot {
  return {
    id: id as ImBotId,
    platform,
    label: `${platform}-${appId}`,
    appId,
    satoriId: `${platform}:${appId}`,
    options: {},
    enabled: true,
    access: { chats: [], users: [], writable: true },
    createdAt: 1,
    updatedAt: 1
  }
}

function makeImEvent(
  botSatoriId: string,
  chatId: string,
  msgId: string,
  text = 'hello',
  time = 1700000000000
): ImMessageEvent {
  const message: ImMessage = {
    key: `${botSatoriId}|${msgId}` as ImMessageKey,
    seq: 1,
    chat: {
      key: `${botSatoriId}|${chatId}` as ImChatKey,
      bot: botSatoriId,
      ref: { id: chatId, type: 'group' },
      source: 'im-connector:bot-1' as ImSourceId
    },
    sender: { id: 'user_1', self: false },
    content: { type: 'message', attrs: {}, children: [] } as unknown as ImMessage['content'],
    text,
    mentions: { self: false, all: false, users: [] },
    addressed: false,
    time,
    via: 'platform'
  }
  return {
    message,
    source: { id: 'im-connector:bot-1', bot: botSatoriId, writable: true, store: 'all' },
    bot: {
      id: botSatoriId,
      selfId: 'self',
      platform: botSatoriId.split(':')[0],
      status: IM_STATUS_ONLINE
    } as unknown as ImMessageEvent['bot'],
    reply: async () => ({ status: 'confirmed' }),
    send: async () => ({ status: 'confirmed' }),
    deliver: async () => {}
  }
}

test('cold official bot discovery retries cleanly and can be cancelled without mutating inbox', async () => {
  const bot = makeBot('lark', 'cli_cold')
  const fingerprint = officialBotFingerprint(bot)
  let listCalls = 0
  let listenerRegistered = 0
  let listenerRemoved = 0
  const intake: OfficialImIntake = {
    im: { send: async () => ({ status: 'confirmed' }) },
    imConnector: {
      list: () => (++listCalls < 3 ? [] : [bot]),
      state: () => ({ kind: 'running', status: IM_STATUS_ONLINE }),
      observe: () => () => {}
    },
    onMessage: () => {
      listenerRegistered++
      return () => {
        listenerRemoved++
      }
    }
  }
  let recovered = 0
  const inbox = new Proxy({} as ChannelInbox, {
    get(_target, key) {
      if (key === 'recoverInterrupted') {
        return () => {
          assert.equal(listenerRegistered, 1)
          assert.equal(listCalls, 3)
          recovered++
        }
      }
      assert.fail('registration must not fabricate input/storage work')
    }
  })
  const handle = await startOfficialImConsumer(
    intake,
    { botId: bot.satoriId, fingerprint, provider: 'feishu' },
    inbox,
    {
      epoch: 'epoch-1',
      authorize: () => true,
      destination: () => ({ roleId: 'role-a', routeRevision: 1 }),
      available: () => {},
      failed: () => {}
    }
  )
  assert.equal(listCalls, 3)
  assert.equal(listenerRegistered, 1)
  assert.equal(recovered, 1)
  assert.equal(handle.isOnline(), true)
  handle.dispose()
  assert.equal(listenerRemoved, 1)

  const cancel = new AbortController()
  let queried = false
  intake.imConnector.list = () => {
    queried = true
    return []
  }
  const waiting = startOfficialImConsumer(
    intake,
    { botId: bot.satoriId, fingerprint, provider: 'feishu' },
    inbox,
    {
      epoch: 'epoch-2',
      signal: cancel.signal,
      authorize: () => true,
      destination: () => ({ roleId: 'role-a', routeRevision: 1 }),
      available: () => {},
      failed: () => {}
    }
  )
  while (!queried) {
    await new Promise((r) => setImmediate(r))
  }
  cancel.abort(new Error('stop official discovery'))
  await assert.rejects(waiting, /stop official discovery/)
  assert.equal(listenerRegistered, 1)
})

test('consumer rejects mismatched platform or fingerprint before mutating storage', async () => {
  const qqBot = makeBot('qq', '102106848')
  const intake: OfficialImIntake = {
    im: { send: async () => ({ status: 'confirmed' }) },
    imConnector: {
      list: () => [qqBot],
      state: () => ({ kind: 'running', status: IM_STATUS_ONLINE }),
      observe: () => () => {}
    },
    onMessage: () => {
      assert.fail('must not register listener on mismatched identity')
    }
  }
  const inbox = new Proxy({} as ChannelInbox, {
    get() {
      assert.fail('no storage mutation before verification')
    }
  })
  await assert.rejects(
    startOfficialImConsumer(
      intake,
      { botId: qqBot.satoriId, fingerprint: officialBotFingerprint(qqBot), provider: 'feishu' },
      inbox,
      {
        epoch: 'epoch',
        authorize: () => true,
        destination: () => ({ roleId: 'role-a', routeRevision: 1 }),
        available: () => {},
        failed: () => {}
      }
    ),
    /平台类型不匹配/
  )
  await assert.rejects(
    startOfficialImConsumer(
      intake,
      { botId: qqBot.satoriId, fingerprint: 'f'.repeat(64), provider: 'qq-official' },
      inbox,
      {
        epoch: 'epoch',
        authorize: () => true,
        destination: () => ({ roleId: 'role-a', routeRevision: 1 }),
        available: () => {},
        failed: () => {}
      }
    ),
    /身份或平台类型不匹配/
  )
})

test('im/message waterfall routes PX-managed lark and official qq bots and passes unbound bots to next()', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'px-official-im-'))
  const larkBot = makeBot('lark', 'cli_lark_1')
  const qqBot = makeBot('qq', '102106848')
  const unboundBot = makeBot('lark', 'cli_native_only')
  const larkFp = officialBotFingerprint(larkBot)
  const qqFp = officialBotFingerprint(qqBot)

  const larkInbox = new ChannelInbox(join(root, 'lark.sqlite'), {
    provider: 'feishu',
    accountId: larkBot.satoriId,
    fingerprint: larkFp
  })
  const qqInbox = new ChannelInbox(join(root, 'qq.sqlite'), {
    provider: 'qq-official',
    accountId: qqBot.satoriId,
    fingerprint: qqFp
  })
  t.after(() => {
    larkInbox.close()
    qqInbox.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    rmSync(root, { recursive: true, force: true })
  })

  const listeners: OfficialImMessageHandler[] = []
  const observers = new Set<() => void>()
  let qqState: ImBotState = { kind: 'stopped' }
  const intake: OfficialImIntake = {
    im: { send: async () => ({ status: 'confirmed' }) },
    imConnector: {
      list: () => [larkBot, qqBot, unboundBot],
      state: (id) => (id === qqBot.id ? qqState : { kind: 'running', status: IM_STATUS_ONLINE }),
      observe: (cb) => {
        observers.add(cb)
        return () => observers.delete(cb)
      }
    },
    onMessage: (handler) => {
      listeners.push(handler)
      return () => {
        const idx = listeners.indexOf(handler)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    }
  }

  let larkNotified = 0
  let qqNotified = 0
  const larkHandle = await startOfficialImConsumer(
    intake,
    { botId: larkBot.satoriId, fingerprint: larkFp, provider: 'feishu' },
    larkInbox,
    {
      epoch: 'host-1',
      authorize: () => true,
      destination: () => ({ roleId: 'role-lark', routeRevision: 1 }),
      available: () => {
        larkNotified++
      },
      failed: () => {}
    }
  )
  const qqHandle = await startOfficialImConsumer(
    intake,
    { botId: qqBot.satoriId, fingerprint: qqFp, provider: 'qq-official' },
    qqInbox,
    {
      epoch: 'host-1',
      authorize: () => true,
      destination: () => ({ roleId: 'role-qq', routeRevision: 1 }),
      available: () => {
        qqNotified++
      },
      failed: () => {}
    }
  )

  const dispatchWaterfall = async (event: ImMessageEvent): Promise<ImOutcome> => {
    let idx = 0
    const next = (): Promise<ImOutcome> => {
      const listener = listeners[idx++]
      if (!listener) {
        return Promise.resolve({ kind: 'handled', by: 'native-dispatcher' })
      }
      return listener(event, next)
    }
    return next()
  }

  const larkOutcome = await dispatchWaterfall(makeImEvent(larkBot.satoriId, 'oc_1', 'om_1', 'hello lark'))
  assert.deepEqual(larkOutcome, { kind: 'handled', by: 'dsh-px-channels' })
  assert.equal(larkInbox.pending().length, 1)
  assert.equal(larkNotified, 2)

  // Duplicate delivery does not double-wake
  await dispatchWaterfall(makeImEvent(larkBot.satoriId, 'oc_1', 'om_1', 'hello lark'))
  assert.equal(larkNotified, 2)

  // Official QQ Bot message routes through PX qq-official inbox
  const qqOutcome = await dispatchWaterfall(
    makeImEvent(qqBot.satoriId, 'group_openid_1', 'msg_qq_1', 'hello qq')
  )
  assert.deepEqual(qqOutcome, { kind: 'handled', by: 'dsh-px-channels' })
  assert.equal(qqInbox.pending().length, 1)
  assert.equal(qqInbox.pending()[0].event.provider, 'qq-official')
  assert.equal(qqNotified, 2)

  // Unbound bot passes straight through to native ImDispatcher untouched
  const unboundOutcome = await dispatchWaterfall(
    makeImEvent(unboundBot.satoriId, 'oc_native', 'om_native', 'native hi')
  )
  assert.deepEqual(unboundOutcome, { kind: 'handled', by: 'native-dispatcher' })
  assert.equal(larkInbox.pending().length, 1)
  assert.equal(qqInbox.pending().length, 1)

  // Connector observe reconnect wakes pending work
  assert.equal(qqHandle.isOnline(), false)
  qqState = { kind: 'running', status: IM_STATUS_ONLINE }
  for (const cb of observers) cb()
  assert.equal(qqHandle.isOnline(), true)
  assert.equal(qqNotified, 3)

  // Disposing hands bot back to native passthrough
  larkHandle.dispose()
  qqHandle.dispose()
  assert.deepEqual(await dispatchWaterfall(makeImEvent(larkBot.satoriId, 'oc_1', 'om_2', 'after stop')), {
    kind: 'handled',
    by: 'native-dispatcher'
  })
})

test('official IM router guards startup race, respects paused state, and passes through unbound bots', async () => {
  let registeredListener: OfficialImMessageHandler | undefined
  let unboundState: 'passthrough' | 'starting' | 'paused' = 'starting'
  const router = createOfficialImRouter(
    {
      im: { send: async () => ({ status: 'confirmed' }) },
      imConnector: { list: () => [], state: () => ({ kind: 'stopped' }), observe: () => () => {} },
      on: (_event, listener) => {
        registeredListener = listener
        return () => {
          registeredListener = undefined
        }
      }
    },
    () => unboundState
  )
  const fallback = async (): Promise<ImOutcome> => ({ kind: 'handled', by: 'dispatcher' })
  await assert.rejects(registeredListener!(makeImEvent('lark:cli_1', 'oc_1', 'om_1'), fallback), /正在启动/)
  unboundState = 'paused'
  assert.deepEqual(await registeredListener!(makeImEvent('lark:cli_1', 'oc_1', 'om_1'), fallback), {
    kind: 'ignored',
    reason: 'px-paused'
  })
  unboundState = 'passthrough'
  assert.deepEqual(await registeredListener!(makeImEvent('lark:cli_1', 'oc_1', 'om_1'), fallback), {
    kind: 'handled',
    by: 'dispatcher'
  })
  router.dispose()
  assert.equal(registeredListener, undefined)
})
