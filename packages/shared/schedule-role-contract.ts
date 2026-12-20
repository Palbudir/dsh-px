export type OfficialImReportProvider = 'feishu' | 'qq-official'

export type ScheduleReportTarget =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'official-im'
      readonly provider: OfficialImReportProvider
      readonly accountId: string
      readonly conversationId: string
    }
  | { readonly kind: 'qq-onebot'; readonly conversationId: string }
  | { readonly kind: 'vm-dropzone' }

export interface ScheduleReportStatus {
  readonly at: string
  readonly ok: boolean
  readonly detail: string
}

export interface ScheduleRoleRecord {
  readonly scheduleId: string
  readonly roleId: string
  readonly source: 'agent' | 'manual'
  readonly reportTarget: ScheduleReportTarget
  readonly updatedAt: string
  readonly lastReportedKey?: string
  readonly lastReportStatus?: ScheduleReportStatus
}

export interface PxChannelProactiveTarget {
  readonly targetKey: string
  readonly label: string
  readonly target: Exclude<ScheduleReportTarget, { readonly kind: 'none' }>
  readonly roleId: string
}

export interface ScheduleProactiveReportInput {
  readonly scheduleId: string
  readonly title: string
  readonly roleId: string
  readonly sessionId: string
  readonly summary: string
  readonly deliveryKey: string
  readonly target: Exclude<ScheduleReportTarget, { readonly kind: 'none' }>
  readonly signal?: AbortSignal
}

export interface PxScheduleChannelsBridge {
  readonly version: 1
  listAuthorizedTargets(roleId: string): PxChannelProactiveTarget[]
  deliverScheduleReport(input: ScheduleProactiveReportInput): Promise<{ delivered: boolean; detail: string }>
}

export interface ScheduleReminderInfo {
  readonly scheduleIds: readonly string[]
  readonly occurrenceAt?: string
}

export interface ScheduleRoleTaskView {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly targetKind: string
  readonly scheduledAt: string
  readonly roleId: string
  readonly source: 'agent' | 'manual' | 'inherited'
  readonly reportTarget: ScheduleReportTarget
  readonly lastReportStatus?: ScheduleReportStatus
}

export interface ScheduleRolesHttpView {
  readonly available: boolean
  readonly tasks: readonly ScheduleRoleTaskView[]
  readonly targetsByRole: Readonly<Record<string, readonly PxChannelProactiveTarget[]>>
}

const VALID_ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/

export function scheduleReportTargetKey(target: ScheduleReportTarget): string {
  switch (target.kind) {
    case 'none':
      return 'none'
    case 'official-im':
      return `official-im:${target.provider}:${target.accountId}:${target.conversationId}`
    case 'qq-onebot':
      return `qq-onebot:${target.conversationId}`
    case 'vm-dropzone':
      return 'vm-dropzone'
  }
}

export function isValidScheduleReportTarget(value: unknown): value is ScheduleReportTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const obj = value as Record<string, unknown>
  if (obj.kind === 'none' || obj.kind === 'vm-dropzone') {
    return true
  }
  if (obj.kind === 'official-im') {
    return (
      (obj.provider === 'feishu' || obj.provider === 'qq-official') &&
      typeof obj.accountId === 'string' &&
      obj.accountId.trim().length > 0 &&
      obj.accountId.length <= 200 &&
      typeof obj.conversationId === 'string' &&
      obj.conversationId.trim().length > 0 &&
      obj.conversationId.length <= 300
    )
  }
  if (obj.kind === 'qq-onebot') {
    return typeof obj.conversationId === 'string' && /^private:[1-9]\d{4,19}$/.test(obj.conversationId)
  }
  return false
}

export function isValidScheduleId(value: unknown): value is string {
  return typeof value === 'string' && VALID_ID_RE.test(value)
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const item of content) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text
      if (typeof text === 'string' && text) {
        parts.push(text)
      }
    }
  }
  return parts.join('\n')
}

/**
 * Parse trusted DSH Host schedule reminder framing (`source.kind === 'schedule'`).
 * Never trusts plain user/channel messages or `[SCHEDULE CHANGE]` notices.
 */
export function extractScheduleReminderInfo(message: unknown): ScheduleReminderInfo | undefined {
  if (!message || typeof message !== 'object') {
    return undefined
  }
  const source = (message as { source?: unknown }).source
  if (!source || typeof source !== 'object' || (source as { kind?: unknown }).kind !== 'schedule') {
    return undefined
  }
  const text = extractTextFromMessageContent((message as { content?: unknown }).content).trim()
  if (!text || text.startsWith('[SCHEDULE CHANGE]')) {
    return undefined
  }
  if (text.startsWith('[SCHEDULE REMINDER]')) {
    const idMatch = /^schedule_id_json:\s*(.+)$/m.exec(text)
    if (!idMatch) {
      return undefined
    }
    try {
      const parsedId = JSON.parse(idMatch[1].trim())
      if (!isValidScheduleId(parsedId)) {
        return undefined
      }
      const occMatch = /^occurrence_at:\s*(\S+)$/m.exec(text)
      return {
        scheduleIds: [parsedId],
        ...(occMatch?.[1] ? { occurrenceAt: occMatch[1] } : {})
      }
    } catch {
      return undefined
    }
  }
  if (text.startsWith('[SCHEDULE REMINDER BATCH]')) {
    const batchMatch = /^reminders_json:\s*(.+)$/m.exec(text)
    if (!batchMatch) {
      return undefined
    }
    try {
      const rows = JSON.parse(batchMatch[1].trim())
      if (!Array.isArray(rows)) {
        return undefined
      }
      const ids: string[] = []
      let firstOccurrence: string | undefined
      for (const row of rows) {
        if (!row || typeof row !== 'object') {
          continue
        }
        const id = (row as { schedule_id?: unknown }).schedule_id
        if (isValidScheduleId(id) && !ids.includes(id)) {
          ids.push(id)
        }
        if (!firstOccurrence) {
          const occ = (row as { occurrence_at?: unknown }).occurrence_at
          if (typeof occ === 'string' && occ.trim()) {
            firstOccurrence = occ.trim()
          }
        }
      }
      return ids.length
        ? { scheduleIds: ids, ...(firstOccurrence ? { occurrenceAt: firstOccurrence } : {}) }
        : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}
