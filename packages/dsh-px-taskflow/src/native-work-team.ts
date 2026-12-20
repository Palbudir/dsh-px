/** DSH 0.3.0-rc.4 Team/Subagent read helpers shared by native-work. */
export interface SubagentDescendantLike {
  kind?: string
  id: string
  name?: string
  path?: string
  activity?: string
}

export interface SubagentCatalogItemLike {
  id: string
  name?: string
  label?: string
}

export interface SubagentsWorkLike {
  rootOf?: (agent: unknown) => { id: string; status?: string }
  listDescendants?: (rootId: string) => Promise<SubagentDescendantLike[]>
}

export interface ObservedSessionLike {
  header: { id: string; parentSession?: string; origin?: string }
  inheritedEventCount?: number
  events: ReadonlyArray<{ type: string }>
  projections?: { values?: Record<string, unknown> }
  data?: { getState?: (key: string) => { value?: { failure?: string | null } } | undefined }
  [Symbol.dispose]?: () => void
}

export interface SessionQueryWorkLike {
  observeSession?: (id: string) => Promise<ObservedSessionLike>
}

export interface LiveTeamMemberSummary {
  id: string
  name: string
  role: string
  status: string
}

export function buildStoredTeamMembers(
  teamId: string,
  catalog: SubagentCatalogItemLike[] | undefined
): LiveTeamMemberSummary[] {
  return [
    { id: teamId, name: 'lead', role: 'lead', status: 'inactive' },
    ...(catalog ?? []).map((entry) => ({
      id: entry.id,
      name: entry.name ?? entry.label ?? entry.id,
      role: 'teammate',
      status: 'inactive'
    }))
  ]
}

export async function buildLiveSubagentTeamMembers(
  subagents: SubagentsWorkLike | undefined,
  root: { id: string; status?: string }
): Promise<LiveTeamMemberSummary[]> {
  const descendants = subagents?.listDescendants
    ? await subagents.listDescendants(root.id).catch(() => [] as SubagentDescendantLike[])
    : []
  return [
    { id: root.id, name: 'lead', role: 'lead', status: root.status ?? 'idle' },
    ...descendants
      .filter((entry) => entry.kind === 'child')
      .map((entry) => ({
        id: entry.id,
        name: entry.path ?? entry.name ?? entry.id,
        role: 'teammate',
        status: entry.activity ?? 'inactive'
      }))
  ]
}
