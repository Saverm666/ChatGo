import { diagnosticDirectoryName, diagnosticError, serializeDiagnostic } from './diagnostics.ts'
import type { DiagnosticExportResult } from './diagnostics.ts'
import { getDiagnosticChunk, getDiagnosticSession, listDiagnosticFiles } from './diagnostic-db.ts'
import { createLocalDiagnosticOutput } from './diagnostic-local.ts'

async function* once(text: string) { yield text }

export async function exportDiagnosticSession(sessionId: string): Promise<DiagnosticExportResult> {
  const result: DiagnosticExportResult = { phase: 'failed', files: 0, bytes: 0, errors: [], at: Date.now() }
  try {
    const session = await getDiagnosticSession(sessionId)
    if (!session) throw new Error('未找到诊断会话。')
    const stored = await chrome.storage.session.get('chatgo_diagnostic_storage_error')
    const failure = stored.chatgo_diagnostic_storage_error
    if (failure?.sessionId === sessionId) {
      session.capture = 'partial'
      session.issues.push({ at: failure.at, stage: 'storage-failure', message: failure.error })
    }
    // Freeze descriptor chunk counts: ongoing recording never makes this export
    // chase an unbounded stream or accidentally combine different checkpoints.
    const files = await listDiagnosticFiles(sessionId)
    const name = diagnosticDirectoryName(sessionId, result.at)
    const output = await createLocalDiagnosticOutput(name)
    result.directory = output.directory
    for (const file of files) {
      try {
        async function* chunks() {
          for (let i = 0; i < file.chunks; i++) yield await getDiagnosticChunk(file.id, i)
        }
        await output.write(file.path, chunks())
        result.files++
        result.bytes += file.bytes
      } catch (error) { result.errors.push(`${file.path}: ${diagnosticError(error)}`) }
    }
    result.phase = result.errors.length || session.capture === 'partial' || session.issues.length || session.inFlight.length ? 'partial' : 'saved'
    await output.write('manifest.json', once(serializeDiagnostic({
      schemaVersion: 1, session, exportedAt: result.at, result, files,
      coverage: '仅包含明确加入诊断的页面及采集期间浏览器可获取的数据。启用前的历史接口正文无法回溯。',
      checkpoint: '按导出开始时的文件数据块快照保存；之后产生的事件留待下次导出。',
      pendingRequests: session.inFlight,
      partial: result.phase === 'partial'
    })))
    await output.write('README.txt', once(
      `ChatGo 本机诊断\n会话：${session.id}\n开始：${new Date(session.startedAt).toISOString()}\n` +
      'manifest.json 为文件索引与缺失记录。events/ 为原始事件；network/ 为请求、响应及流数据；pages/ 为快照；assets/ 为前端代码与 source map。\n' +
      '所有内容按用户选择原样保存在本机，可能包含聊天与会话凭据。扩展没有上传诊断包的功能。\n'
    ))
    await output.finish?.()
    result.files += 2
    return result
  } catch (error) {
    return { ...result, phase: 'failed', errors: [...result.errors, diagnosticError(error)] }
  }
}
