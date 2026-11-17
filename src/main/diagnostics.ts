export type DiagnosticPhase = 'idle' | 'recording' | 'stopped' | 'saving' | 'saved' | 'partial' | 'failed'

export interface DiagnosticIssue {
  at: number
  stage: string
  message: string
  tabId?: number
}

export interface DiagnosticTab {
  tabId: number
  url: string
  joinedAt: number
  active: boolean
  endedAt?: number
  reason?: string
}

export interface DiagnosticSession {
  id: string
  version: string
  startedAt: number
  endedAt?: number
  tabs: DiagnosticTab[]
  issues: DiagnosticIssue[]
  inFlight: string[]
  capture: 'complete' | 'partial'
}

export interface DiagnosticExportResult {
  phase: 'saved' | 'partial' | 'failed'
  directory?: string
  files: number
  bytes: number
  at: number
  errors: string[]
}

export interface DiagnosticStatus {
  phase: DiagnosticPhase
  session?: DiagnosticSession
  joined: boolean
  files: number
  bytes: number
  directory?: string
  result?: DiagnosticExportResult
  error?: string
}

export type DiagnosticMessage =
  | { type: 'DIAGNOSTICS_START' }
  | { type: 'DIAGNOSTICS_STOP' }
  | { type: 'DIAGNOSTICS_STATUS' }
  | { type: 'DIAGNOSTICS_SNAPSHOT' }
  | { type: 'DIAGNOSTICS_SAVE'; sessionId?: string }
  | { type: 'DIAGNOSTICS_PAGE_READY' }

export const DIAGNOSTIC_CHUNK_BYTES = 1024 * 1024

export function diagnosticDirectoryName(sessionId: string, at = Date.now()): string {
  const stamp = new Date(at).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/[^0-9]/g, '')
  return `chatgo-diagnostics-${stamp}-${sessionId.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}`
}

export function diagnosticSafeSegment(value: string): string {
  // CDP request IDs / URLs must never become filesystem paths.
  return value.replace(/[^\w.-]/g, '_').replace(/^\.+/, '_') || '_'
}

export function diagnosticError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

export function serializeDiagnostic(value: unknown): string {
  const seen = new WeakSet<object>()
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack }
    if (typeof item === 'bigint') return { $bigint: String(item) }
    if (typeof item === 'function') return { $function: Function.prototype.toString.call(item) }
    if (typeof item === 'object' && item !== null) {
      if (seen.has(item)) return { $reference: 'already serialized / circular' }
      seen.add(item)
    }
    return item
  }, 2) ?? 'null'
}
