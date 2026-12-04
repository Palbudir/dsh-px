export interface CodeHealthRules {
  maxFileLines: number
  maxDenseConstructs: number
}

export interface CodeHealthReport {
  schemaVersion: number
  rules: CodeHealthRules
  summary: {
    sourceFiles: number
    totalLines: number
    totalAny: number
    oversizedCount: number
    denseCount: number
    crossEdgeCount: number
    singleConsumerSharedCount: number
  }
  crossPackageEdges: Record<string, number>
  singleConsumerShared: Record<string, string[]>
  oversizedFiles: Record<string, number>
  anyByFile: Record<string, number>
  denseByFile: Record<string, number>
}

export declare function scanLexical(source: string, options?: { stripStrings?: boolean }): string
export declare function stripCommentsAndStrings(source: string): string
export declare function extractRelativeSpecifiers(commentFreeSource: string): string[]
export declare function analyzeFileMetrics(source: string): {
  lines: number
  anyCount: number
  denseCount: number
}
export declare function analyzeRepository(repoRoot: string, rules?: CodeHealthRules): CodeHealthReport
export declare function evaluateCodeHealth(current: CodeHealthReport, baseline: CodeHealthReport): string[]
