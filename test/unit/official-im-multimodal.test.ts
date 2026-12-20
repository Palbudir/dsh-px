import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ImChatKey, ImMessage, ImMessageKey, ImSendOptions } from '@deepseek-ai/dsh-im'
import type { ImBot, ImBotState } from '@deepseek-ai/dsh-im-connector'
import { controlAudit } from '../../packages/shared/channel-control'
import { ChannelInbox } from '../../packages/dsh-px-channels/src/core/channel-inbox'
import { officialImEvidence } from '../../packages/dsh-px-channels/src/core/official-im-evidence'
import {
  buildWorkspaceMediaFragment,
  extractOfficialImMediaSummary,
  resolveOfficialImFormattedBlocks
} from '../../packages/dsh-px-channels/src/core/official-im-media'
import {
  officialBotFingerprint,
  sendOfficialImReply,
  type OfficialImService
} from '../../packages/dsh-px-channels/src/core/official-im'

const qqBot: ImBot = {
  id: 'bot-qq-1',
  platform: 'qq',
  appId: '102106848',
  satoriId: 'qq:102106848',
  label: '官方 QQ 机器人',
  enabled: true
} as unknown as ImBot

const qqFingerprint = officialBotFingerprint(qqBot)

test('officialImEvidence admits image-only and file-only Feishu and Official QQ messages with referrer', () => {
  const imageOnlyQq = {
    key: 'qq:102106848|msg-img-1' as ImMessageKey,
    seq: 1,
    chat: {
      key: 'qq:102106848|c2c:user-1' as ImChatKey,
      bot: 'qq:102106848',
      ref: { id: 'c2c:user-1', type: 'direct' },
      source: 'px'
    },
    sender: { id: 'user-1', self: false },
    content: {
      type: 'message',
      attrs: {},
      children: [
        { type: 'img', attrs: { src: 'https://example.invalid/a.png', alt: '截图.png' }, children: [] }
      ]
    },
    text: '',
    mentions: { self: false, users: [] },
    addressed: true,
    time: Date.now(),
    via: 'platform',
    referrer: { event_id: 'evt-qq-passive-1', msg_seq: 1 }
  } as unknown as ImMessage

  const parsed = officialImEvidence(imageOnlyQq, {
    botId: 'qq:102106848',
    satoriId: 'qq:102106848',
    fingerprint: qqFingerprint,
    provider: 'qq-official'
  })
  assert.ok(parsed, 'Image-only Official QQ message must not be dropped as empty-text')
  assert.equal(parsed.envelope.provider, 'qq-official')
  assert.equal(parsed.envelope.text, '[图片: 截图.png]')
  assert.equal(
    parsed.envelope.reply.referrerJson,
    JSON.stringify({ event_id: 'evt-qq-passive-1', msg_seq: 1 })
  )

  // Oversized referrer (> 512 chars) is omitted so ChannelInbox.accept never drops the message
  const hugeReferrerMsg = {
    ...imageOnlyQq,
    key: 'qq:102106848|msg-img-2' as ImMessageKey,
    referrer: { blob: 'x'.repeat(800) }
  } as unknown as ImMessage
  const parsedHuge = officialImEvidence(hugeReferrerMsg, {
    botId: 'qq:102106848',
    satoriId: 'qq:102106848',
    fingerprint: qqFingerprint,
    provider: 'qq-official'
  })
  assert.ok(parsedHuge)
  assert.equal(parsedHuge.envelope.reply.referrerJson, undefined)
  const inboxDir = mkdtempSync(join(tmpdir(), 'dsh-px-mm-inbox-'))
  try {
    const inbox = new ChannelInbox(join(inboxDir, 'inbox.sqlite'), {
      provider: 'qq-official',
      accountId: 'qq:102106848',
      fingerprint: qqFingerprint
    })
    try {
      const r1 = inbox.accept(parsed.envelope, { roleId: 'default', routeRevision: 1 })
      const r2 = inbox.accept(parsedHuge.envelope, { roleId: 'default', routeRevision: 1 })
      assert.equal(r1.duplicate, false)
      assert.equal(r2.duplicate, false)
    } finally {
      inbox.close()
    }
  } finally {
    rmSync(inboxDir, { recursive: true, force: true })
  }

  const summary = extractOfficialImMediaSummary({
    type: 'message',
    children: [
      { type: 'file', attrs: { name: 'report.pdf' }, children: [] },
      { type: 'audio', attrs: {}, children: [] }
    ]
  })
  assert.deepEqual(summary, { mediaCount: 2, labels: ['[文件: report.pdf]', '[语音]'] })
})

test('resolveOfficialImFormattedBlocks attaches admitted multimodal blocks via im.format({ media: true })', async () => {
  const msgKey = 'qq:102106848|msg-mm-1' as ImMessageKey
  const chatKey = 'qq:102106848|c2c:user-1' as ImChatKey
  const stored = { key: msgKey, chat: { key: chatKey } } as unknown as ImMessage
  const im: OfficialImService = {
    history: {
      get: (k) => (k === msgKey ? stored : undefined),
      before: () => [],
      after: () => [],
      latest: () => undefined
    },
    format: async (_msgs, opts) => {
      assert.equal(opts?.media, true)
      return [
        { type: 'text', text: '<im-message>[图片]</im-message>' },
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' } as unknown as never
      ]
    },
    send: async () => ({ status: 'confirmed' })
  }
  const blocks = await resolveOfficialImFormattedBlocks(
    im,
    { messageKey: msgKey, chatKey },
    '[图片]',
    new AbortController().signal
  )
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], { type: 'text', text: '[图片]' })
  assert.equal((blocks[1] as { type: string }).type, 'image')

  // Skipped attachment notes emitted by im.format({ media: true }) are preserved without duplicating body
  const imWithSkip: OfficialImService = {
    ...im,
    format: async () => [
      {
        type: 'text',
        text: '<im-message>[图片] [文件: big.zip]</im-message>\n[file #1.2 big.zip]: skipped (too-large)'
      },
      { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' } as unknown as never
    ]
  }
  const skippedBlocks = await resolveOfficialImFormattedBlocks(
    imWithSkip,
    { messageKey: msgKey, chatKey },
    '[图片] [文件: big.zip]',
    new AbortController().signal
  )
  assert.equal(skippedBlocks.length, 2)
  assert.deepEqual(skippedBlocks[0], {
    type: 'text',
    text: '[图片] [文件: big.zip]\n[file #1.2 big.zip]: skipped (too-large)'
  })
})

test('sendOfficialImReply forwards passive referrer for Official QQ and controlAudit accepts qq-official', async () => {
  const audit = controlAudit({
    version: 1,
    provider: 'qq-official',
    accountId: 'qq:102106848',
    conversationId: 'c2c:user-1',
    actorId: 'user-1',
    messageId: 'm1',
    requestId: 'A0123456789',
    sessionId: 'sess-1',
    control: 'approve',
    text: '/approve A0123456789',
    meaning: 'authenticated-control-attempt-not-task-completion'
  })
  assert.equal(audit?.provider, 'qq-official')

  let capturedOptions: ImSendOptions | undefined
  let capturedContent: unknown
  const im: OfficialImService = {
    history: {
      get: () => undefined,
      before: () => [],
      after: () => [],
      latest: () => undefined
    },
    send: async (_chat, content, options) => {
      capturedContent = content
      capturedOptions = options
      return { status: 'confirmed', handle: { parts: [{ id: 'sent-qq-1' }] } } as never
    }
  }
  const imConnector = {
    list: () => [qqBot],
    state: () => ({ kind: 'running', status: 1 }) as unknown as ImBotState,
    observe: () => () => {}
  }
  const res = await sendOfficialImReply({
    im,
    imConnector,
    provider: 'qq-official',
    accountId: 'qq:102106848',
    expectedFingerprint: qqFingerprint,
    reply: {
      chatKey: 'qq:102106848|c2c:user-1',
      conversationId: 'c2c:user-1',
      messageId: 'm-expired',
      referrerJson: JSON.stringify({ event_id: 'evt-passive-9' })
    },
    text: '已收到',
    signal: new AbortController().signal
  })
  assert.equal(res.sent, true)
  assert.equal(capturedContent, '已收到')
  assert.deepEqual(capturedOptions?.referrer, { event_id: 'evt-passive-9' })
})

test('buildWorkspaceMediaFragment enforces workspace containment, rejects traversal/symlinks, and encodes img/file', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-px-im-media-'))
  const ws = join(root, 'workspace')
  const outside = join(root, 'outside.txt')
  try {
    writeFileSync(outside, 'secret-outside', 'utf8')
    const pngPath = join(ws, 'chart.png')
    const pdfPath = join(ws, 'summary.pdf')
    const emptyPath = join(ws, 'empty.txt')
    const linkPath = join(ws, 'escape.txt')
    mkdirSync(ws, { recursive: true })
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4\nhello', 'utf8'))
    writeFileSync(emptyPath, '')

    // Valid image
    const img = buildWorkspaceMediaFragment(ws, 'chart.png', '图表结果')
    assert.equal(img.kind, 'image')
    assert.equal(img.fileName, 'chart.png')
    assert.equal(img.mimeType, 'image/png')
    const imgEls = img.fragment as unknown as Array<{ type: string; attrs: Record<string, unknown> }>
    assert.equal(imgEls.length, 2)
    assert.equal(imgEls[0].type, 'text')
    assert.equal(imgEls[1].type, 'img')
    assert.ok(String(imgEls[1].attrs.src).startsWith('data:image/png;base64,'))

    // Valid regular file
    const pdf = buildWorkspaceMediaFragment(ws, 'summary.pdf')
    assert.equal(pdf.kind, 'file')
    assert.equal(pdf.mimeType, 'application/pdf')
    const pdfEls = pdf.fragment as unknown as Array<{ type: string; attrs: Record<string, unknown> }>
    assert.equal(pdfEls[0].type, 'file')
    assert.equal(pdfEls[0].attrs.name, 'summary.pdf')

    // Reject path traversal outside workspace
    assert.throws(() => buildWorkspaceMediaFragment(ws, '../outside.txt'), /工作区之外/)
    // Reject empty file
    assert.throws(() => buildWorkspaceMediaFragment(ws, 'empty.txt'), /空文件/)
    // Reject symlink (skip only if OS denies symlink creation without privilege)
    let symlinkCreated = false
    try {
      symlinkSync(outside, linkPath)
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      assert.throws(() => buildWorkspaceMediaFragment(ws, 'escape.txt'), /符号链接/)
    }
    // Sanity check hash helper unused warning avoided
    assert.equal(createHash('sha256').update('ok').digest('hex').length, 64)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
