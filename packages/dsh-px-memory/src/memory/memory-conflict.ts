import type { MemoryEntry } from '../role/store'

export interface MemoryOverlapCandidate {
  id: string
  text: string
  scope: 'project' | 'role'
  entryRevision: number
  overlapScore: number
}

const ASCII_TOKEN = /[a-z0-9_./-]{2,}/gi
const CJK_SEQ = /[\u4e00-\u9fff]{2,}/g

/** Extract normalized ASCII tokens and CJK character bigrams for deterministic topic overlap scoring. */
export function memoryFeatureTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const match of lower.matchAll(ASCII_TOKEN)) {
    tokens.add(match[0])
  }
  for (const match of lower.matchAll(CJK_SEQ)) {
    const seq = match[0]
    for (let i = 0; i < seq.length - 1; i++) {
      tokens.add(seq.slice(i, i + 2))
    }
  }
  return tokens
}

export function computeOverlapScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0
  }
  let shared = 0
  for (const token of a) {
    if (b.has(token)) {
      shared++
    }
  }
  if (shared === 0) {
    return 0
  }
  const union = a.size + b.size - shared
  const jaccard = shared / union
  const containment = shared / Math.min(a.size, b.size)
  return Number(Math.max(jaccard, containment * 0.85).toFixed(3))
}

/** Surface active memories in the same visibility scope that substantially overlap a candidate rule. */
export function findOverlappingMemories(
  existing: readonly MemoryEntry[],
  candidateText: string,
  project: string | null,
  excludeIds: ReadonlySet<string> = new Set(),
  threshold = 0.35,
  limit = 3
): MemoryOverlapCandidate[] {
  const candidateTokens = memoryFeatureTokens(candidateText)
  if (candidateTokens.size === 0) {
    return []
  }
  const scored: MemoryOverlapCandidate[] = []
  for (const entry of existing) {
    if (excludeIds.has(entry.id)) {
      continue
    }
    if (entry.project !== null && entry.project !== project) {
      continue
    }
    const score = computeOverlapScore(candidateTokens, memoryFeatureTokens(entry.text))
    if (score >= threshold) {
      scored.push({
        id: entry.id,
        text: entry.text,
        scope: entry.project === null ? 'role' : 'project',
        entryRevision: entry.entryRevision ?? 1,
        overlapScore: score
      })
    }
  }
  return scored.sort((x, y) => y.overlapScore - x.overlapScore || x.id.localeCompare(y.id)).slice(0, limit)
}
