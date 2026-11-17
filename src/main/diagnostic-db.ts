import { DIAGNOSTIC_CHUNK_BYTES } from './diagnostics.ts'
import type { DiagnosticSession } from './diagnostics.ts'

export interface DiagnosticFile {
  id: string
  sessionId: string
  path: string
  chunks: number
  bytes: number
  type: string
}
let database: Promise<IDBDatabase> | undefined
function db(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('chatgo-local-diagnostics', 1)
    request.onupgradeneeded = () => {
      const store = request.result
      store.createObjectStore('sessions', { keyPath: 'id' })
      store.createObjectStore('files', { keyPath: 'id' }).createIndex('sessionId', 'sessionId')
      store.createObjectStore('chunks')
      store.createObjectStore('settings')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => { database = undefined; reject(request.error) }
  })
  return database
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('诊断存储事务中断。'))
  })
}

export async function putDiagnosticSession(session: DiagnosticSession): Promise<void> {
  const transaction = (await db()).transaction('sessions', 'readwrite')
  const done = complete(transaction)
  transaction.objectStore('sessions').put(structuredClone(session))
  await done
}
export async function getDiagnosticSession(id: string): Promise<DiagnosticSession | undefined> {
  return result((await db()).transaction('sessions').objectStore('sessions').get(id))
}
export async function latestDiagnosticSession(): Promise<DiagnosticSession | undefined> {
  const sessions = await result<DiagnosticSession[]>((await db()).transaction('sessions').objectStore('sessions').getAll())
  return sessions.sort((a, b) => b.startedAt - a.startedAt)[0]
}
export async function listDiagnosticFiles(sessionId: string): Promise<DiagnosticFile[]> {
  return result((await db()).transaction('files').objectStore('files').index('sessionId').getAll(sessionId))
}

// Each chunk and its file descriptor commit atomically. Independent writers are
// serialized by IndexedDB's readwrite transaction lock, including across tabs.
export async function appendDiagnosticFile(sessionId: string, path: string, data: Blob | string, type = 'application/octet-stream'): Promise<void> {
  if (path.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\'))) throw new Error('诊断文件路径无效。')
  const blob = typeof data === 'string' ? new Blob([data], { type }) : data
  const store = await db()
  // Include an empty chunk for an empty but successfully retrieved response.
  for (let offset = 0; offset < Math.max(blob.size, 1); offset += DIAGNOSTIC_CHUNK_BYTES) {
    const transaction = store.transaction(['files', 'chunks'], 'readwrite')
    const done = complete(transaction)
    const files = transaction.objectStore('files')
    const id = `${sessionId}/${path}`
    const current = await result<DiagnosticFile | undefined>(files.get(id))
    const file = current ?? { id, sessionId, path, chunks: 0, bytes: 0, type }
    const chunk = blob.slice(offset, offset + DIAGNOSTIC_CHUNK_BYTES)
    transaction.objectStore('chunks').put(chunk, [id, file.chunks])
    files.put({ ...file, chunks: file.chunks + 1, bytes: file.bytes + chunk.size })
    await done
  }
}
export async function getDiagnosticChunk(fileId: string, index: number): Promise<Blob> {
  const chunk = await result<Blob | undefined>((await db()).transaction('chunks').objectStore('chunks').get([fileId, index]))
  if (!chunk) throw new Error(`诊断数据块缺失：${index}`)
  return chunk
}
