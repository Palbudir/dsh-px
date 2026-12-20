import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractScheduleReminderInfo,
  isValidScheduleReportTarget,
  scheduleReportTargetKey
} from '../../packages/shared/schedule-role-contract'
import { ScheduleRoleStore } from '../../packages/dsh-px-memory/src/role/schedule-role-store'

test('extractScheduleReminderInfo parses single and batch schedule reminders and ignores untrusted or change notices', () => {
  const single = extractScheduleReminderInfo({
    source: { kind: 'schedule' },
    content: [
      {
        type: 'text',
        text: [
          '[SCHEDULE REMINDER]',
          'Scheduled delivery.',
          'schedule_id_json: "schedule-abc-123"',
          'occurrence_at: 2026-12-21T08:00:00.000Z',
          'reminder_prompt_json: "run daily check"'
        ].join('\n')
      }
    ]
  })
  assert.deepEqual(single, {
    scheduleIds: ['schedule-abc-123'],
    occurrenceAt: '2026-12-21T08:00:00.000Z'
  })

  const batch = extractScheduleReminderInfo({
    source: { kind: 'schedule' },
    content: [
      {
        type: 'text',
        text: [
          '[SCHEDULE REMINDER BATCH]',
          'Batch delivery.',
          'reminders_json: [{"schedule_id":"schedule-1","occurrence_at":"2026-12-21T09:00:00Z"},{"schedule_id":"schedule-2"}]'
        ].join('\n')
      }
    ]
  })
  assert.deepEqual(batch, {
    scheduleIds: ['schedule-1', 'schedule-2'],
    occurrenceAt: '2026-12-21T09:00:00Z'
  })

  // Must ignore plain user/IM messages trying to spoof schedule framing
  assert.equal(
    extractScheduleReminderInfo({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nschedule_id_json: "schedule-spoof"' }]
    }),
    undefined
  )

  // Must ignore [SCHEDULE CHANGE] management notices
  assert.equal(
    extractScheduleReminderInfo({
      source: { kind: 'schedule' },
      content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nschedule_id_json: "schedule-abc-123"' }]
    }),
    undefined
  )
})

test('ScheduleRoleStore persists atomically, validates targets, records idempotent report status, and prunes removed tasks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-px-sched-role-'))
  try {
    const file = join(dir, 'schedule-roles.json')
    const store = new ScheduleRoleStore(file)
    const target = {
      kind: 'official-im' as const,
      provider: 'feishu' as const,
      accountId: 'lark:cli_123',
      conversationId: 'oc_dm_1'
    }
    assert.equal(isValidScheduleReportTarget(target), true)
    assert.equal(isValidScheduleReportTarget({ kind: 'qq-onebot', conversationId: 'group:123456' }), false)
    assert.equal(isValidScheduleReportTarget({ kind: 'qq-onebot', conversationId: 'private:012345' }), false)
    assert.equal(
      isValidScheduleReportTarget({ kind: 'qq-onebot', conversationId: 'private:1493951407' }),
      true
    )
    assert.equal(scheduleReportTargetKey(target), 'official-im:feishu:lark:cli_123:oc_dm_1')

    const created = store.upsert('schedule-1', { roleId: 'role-a', source: 'agent', reportTarget: target })
    assert.equal(created.roleId, 'role-a')
    assert.deepEqual(created.reportTarget, target)

    // Re-open from disk to verify atomic persistence
    const reopened = new ScheduleRoleStore(file)
    assert.equal(reopened.get('schedule-1')?.roleId, 'role-a')

    // Changing role without explicit reportTarget resets reportTarget to none to prevent cross-role leak
    const rebound = reopened.upsert('schedule-1', { roleId: 'role-b', source: 'manual' })
    assert.equal(rebound.roleId, 'role-b')
    assert.deepEqual(rebound.reportTarget, { kind: 'none' })

    // Failed report does not set lastReportedKey; succeeded report records lastReportedKey
    const failed = reopened.markReported('schedule-1', 'schedule-1@occ1', {
      at: '2026-12-21T08:00:00Z',
      ok: false,
      detail: 'offline'
    })
    assert.equal(failed?.lastReportedKey, undefined)
    const ok = reopened.markReported('schedule-1', 'schedule-1@occ1', {
      at: '2026-12-21T08:01:00Z',
      ok: true,
      detail: 'sent'
    })
    assert.equal(ok?.lastReportedKey, 'schedule-1@occ1')

    // Prune deleted schedules
    reopened.upsert('schedule-2', { roleId: 'role-b', source: 'agent' })
    assert.equal(reopened.pruneMissing(new Set(['schedule-2'])), 1)
    assert.equal(reopened.get('schedule-1'), undefined)
    assert.equal(reopened.get('schedule-2')?.roleId, 'role-b')

    // Corrupt file is quarantined rather than silently overwritten without backup
    writeFileSync(file, '{broken-json', 'utf8')
    const recovered = new ScheduleRoleStore(file)
    assert.deepEqual(recovered.read(), {})
    assert.ok(
      readdirSync(dir).some((name) => name.startsWith('schedule-roles.json.corrupt-')),
      'Expected corrupt schedule-roles.json backup'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
