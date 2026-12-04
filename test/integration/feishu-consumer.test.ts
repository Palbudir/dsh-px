import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { ChannelInbox } from '../../packages/dsh-px-channels/src/core/channel-inbox'
import {
  startFeishuConsumer,
  type NativeFeishuIntake
} from '../../packages/dsh-px-channels/src/core/feishu-consumer'

test('cold adapter registration is observed before takeover; waiting can be cancelled without mutation', async () => {
  let described = 0,
    consumed = 0
  const description = {
    version: 1,
    botId: 'bot_a',
    channel: 'feishu',
    connected: true,
    account: { fingerprint: 'a'.repeat(64) },
    capabilities: ['exclusive-text-consumer', 'reply-text-checked', 'consumer-mode-control-px1'],
    reception: {
      version: 1,
      mode: 'standalone',
      revision: '11111111-1111-4111-8111-111111111111',
      active: false,
      stopUncertain: false
    }
  }
  const native: NativeFeishuIntake = {
    contractVersion: 1,
    inboundVersion: 1,
    pxModeControlVersion: 1,
    restoreInbound: async () => {},
    describeBot: async () => {
      if (++described < 3) throw Object.assign(Error('Unknown bot'), { code: 'unknown-bot' })
      return description
    },
    consumeInbound: async () => {
      consumed++
      return () => {}
    }
  }
  const options = {
    epoch: 'epoch',
    authorize: () => true,
    destination: () => ({ personaId: 'p', routeRevision: 1 }),
    available: () => {},
    failed: () => {}
  }
  let recovered = 0
  const inbox = new Proxy({} as ChannelInbox, {
    get(_target, key) {
      if (key === 'recoverInterrupted')
        return () => {
          assert.equal(consumed, 1)
          assert.equal(described, 3)
          recovered++
        }
      assert.fail('registration must not fabricate input/storage work')
    }
  })
  const lease = await startFeishuConsumer(
    native,
    { botId: 'bot_a', fingerprint: 'a'.repeat(64) },
    inbox,
    options
  )
  assert.equal(described, 3)
  assert.equal(consumed, 1)
  assert.equal(recovered, 1)
  lease.dispose()
  const cancel = new AbortController()
  let queried = false
  native.describeBot = async () => {
    queried = true
    throw Object.assign(Error('Unknown bot'), { code: 'unknown-bot' })
  }
  const waiting = startFeishuConsumer(native, { botId: 'bot_a', fingerprint: 'a'.repeat(64) }, inbox, {
    ...options,
    signal: cancel.signal
  })
  while (!queried) await new Promise((r) => setImmediate(r))
  cancel.abort(Error('stop registration wait'))
  await assert.rejects(waiting, /stop registration wait/)
  assert.equal(consumed, 1)
  native.describeBot = async () => {
    throw Object.assign(Error('account changed'), { code: 'account-changed' })
  }
  await assert.rejects(
    startFeishuConsumer(native, { botId: 'bot_a', fingerprint: 'a'.repeat(64) }, inbox, options),
    /account changed/
  )
  assert.equal(consumed, 1)
})

test('takeover rejects an unadapted host, an active consumer, and an uncertain old connection before mutation', async () => {
  const account = { botId: 'bot_a', fingerprint: 'a'.repeat(64) }
  for (const condition of ['unadapted', 'active', 'uncertain'] as const) {
    let consumed = false
    const native: NativeFeishuIntake = {
      contractVersion: 1,
      inboundVersion: 1,
      pxModeControlVersion: condition === 'unadapted' ? 0 : 1,
      restoreInbound: async () => {},
      describeBot: async () => ({
        version: 1,
        botId: account.botId,
        channel: 'feishu',
        connected: true,
        account,
        capabilities: ['exclusive-text-consumer', 'reply-text-checked', 'consumer-mode-control-px1'],
        reception: {
          version: 1,
          mode: 'external-consumer',
          revision: '11111111-1111-4111-8111-111111111111',
          active: condition === 'active',
          stopUncertain: condition === 'uncertain'
        }
      }),
      consumeInbound: async () => {
        consumed = true
        return () => {}
      }
    }
    const inbox = new Proxy({} as ChannelInbox, {
      get() {
        assert.fail('no storage mutation before takeover checks')
      }
    })
    await assert.rejects(
      startFeishuConsumer(native, account, inbox, {
        epoch: 'epoch',
        authorize: () => true,
        destination: () => ({ personaId: 'persona-a', routeRevision: 1 }),
        available: () => {},
        failed: () => {}
      })
    )
    assert.equal(consumed, false, condition)
  }
})

test('native consumer commits before acknowledgment, wakes once and blocks callbacks after cancellation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'px-feishu-intake-')),
    account = { botId: 'bot_a', fingerprint: 'a'.repeat(64) },
    inbox = new ChannelInbox(join(root, 'inbox.sqlite'), {
      provider: 'feishu',
      accountId: account.botId,
      fingerprint: account.fingerprint
    })
  t.after(() => {
    inbox.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    rmSync(root, { recursive: true, force: true })
  })
  let callback!: Parameters<NativeFeishuIntake['consumeInbound']>[1]['onEvent'],
    released = 0,
    notified = 0
  const native: NativeFeishuIntake = {
      contractVersion: 1,
      inboundVersion: 1,
      pxModeControlVersion: 1,
      restoreInbound: async () => {},
      describeBot: async () => ({
        version: 1,
        botId: account.botId,
        channel: 'feishu',
        connected: true,
        account: { fingerprint: account.fingerprint },
        capabilities: ['exclusive-text-consumer', 'reply-text-checked', 'consumer-mode-control-px1'],
        reception: {
          version: 1,
          mode: 'standalone',
          revision: '11111111-1111-4111-8111-111111111111',
          active: false,
          stopUncertain: false
        }
      }),
      consumeInbound: async (_id, options) => {
        assert.equal(options.expectedRevision, '11111111-1111-4111-8111-111111111111')
        callback = options.onEvent
        return () => {
          released++
        }
      }
    },
    abort = new AbortController(),
    errors: unknown[] = []
  const lease = await startFeishuConsumer(native, account, inbox, {
    epoch: 'host1',
    signal: abort.signal,
    authorize: () => true,
    destination: () => ({ personaId: 'persona-a', routeRevision: 1 }),
    available: async () => {
      notified++
      if (notified === 2) throw Error('asynchronous dispatch observer failed')
    },
    failed: (e) => {
      errors.push(e)
    }
  })
  const event = {
    version: 1,
    channel: 'feishu',
    ...account,
    eventId: 'event1',
    messageId: 'om1',
    actor: { kind: 'user', id: 'ou1' },
    conversation: { kind: 'group', id: 'oc1' },
    mentions: [],
    mentionedAccount: false,
    at: new Date().toISOString(),
    text: 'hello',
    reply: { messageId: 'om1', conversationId: 'oc1', actorId: 'ou1' }
  }
  assert.equal((await callback(event, { signal: new AbortController().signal })).accepted, true)
  assert.equal(inbox.pending().length, 1)
  assert.equal(notified, 2, 'startup and new durable message')
  await callback({ ...event, eventId: 'history:om1' }, { signal: new AbortController().signal })
  assert.equal(notified, 2, 'duplicate cannot schedule a second delivery')
  abort.abort()
  assert.equal(released, 1)
  await assert.rejects(
    callback(
      { ...event, messageId: 'om2', reply: { ...event.reply, messageId: 'om2' } },
      { signal: new AbortController().signal }
    )
  )
  assert.equal(inbox.pending().length, 1)
  lease.dispose()
  assert.equal(released, 1)
  assert.equal(errors.length, 1, 'observer failure does not undo durable acceptance')
  assert.match(String(errors[0]), /dispatch observer failed/)
})

test('cancelled registration releases its late native handle before exposing a live consumer', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'px-feishu-connect-')),
    account = { botId: 'bot_a', fingerprint: 'a'.repeat(64) },
    inbox = new ChannelInbox(join(root, 'inbox.sqlite'), {
      provider: 'feishu',
      accountId: account.botId,
      fingerprint: account.fingerprint
    })
  t.after(() => {
    inbox.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    rmSync(root, { recursive: true, force: true })
  })
  let finish!: (dispose: () => void) => void,
    entered!: () => void,
    released = 0
  const entering = new Promise<void>((done) => (entered = done)),
    ready = new Promise<() => void>((done) => (finish = done)),
    abort = new AbortController()
  const pending = startFeishuConsumer(
    {
      contractVersion: 1,
      inboundVersion: 1,
      pxModeControlVersion: 1,
      restoreInbound: async () => {},
      describeBot: async () => ({
        version: 1,
        botId: account.botId,
        channel: 'feishu',
        connected: true,
        account: { fingerprint: account.fingerprint },
        capabilities: ['exclusive-text-consumer', 'reply-text-checked', 'consumer-mode-control-px1'],
        reception: {
          version: 1,
          mode: 'standalone',
          revision: '11111111-1111-4111-8111-111111111111',
          active: false,
          stopUncertain: false
        }
      }),
      consumeInbound: async () => {
        entered()
        return ready
      }
    },
    account,
    inbox,
    {
      epoch: 'host2',
      signal: abort.signal,
      authorize: () => true,
      destination: () => ({ personaId: 'persona-a', routeRevision: 1 }),
      available: () => assert.fail('cancelled start cannot wake'),
      failed: () => {}
    }
  )
  const rejected = assert.rejects(pending)
  await entering
  abort.abort()
  finish(() => {
    released++
  })
  await rejected
  assert.equal(released, 1)
})
