import { DIAGNOSTIC_CHUNK_BYTES } from './diagnostics.ts'

export interface DiagnosticOutput {
  directory: string
  write(path: string, parts: AsyncIterable<Blob | string>): Promise<void>
  finish?(): Promise<void>
}
const DEFAULT_RECEIVER = 'http://127.0.0.1:18765'

class ReceiverError extends Error {
  readonly retryable: boolean
  constructor(message: string, retryable = false) { super(message); this.retryable = retryable }
}

// Configuration is internal to the extension (also used by isolated browser
// tests). A captured bundle can never be redirected to a remote host.
export function diagnosticReceiverOrigin(value: unknown): string {
  const url = new URL(typeof value === 'string' ? value : DEFAULT_RECEIVER)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash) throw new Error('诊断接收地址必须是本机 127.0.0.1。')
  return url.origin
}

export async function createLocalDiagnosticOutput(name: string): Promise<DiagnosticOutput> {
  const config = await chrome.storage.session.get('chatgo_diagnostic_receiver_url')
  const origin = diagnosticReceiverOrigin(config.chatgo_diagnostic_receiver_url)
  let token: string | undefined
  async function request(path: string, method = 'GET', body?: Blob | string, headers: Record<string, string> = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(origin + path, {
          method, body, credentials: 'omit', redirect: 'error', cache: 'no-store',
          headers: { 'X-ChatGo-Diagnostics': '1', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
          signal: AbortSignal.timeout(15000)
        })
        const data = await response.json()
        if (!response.ok) throw new ReceiverError(data.error ?? `本机保存失败 (${response.status})`, response.status >= 500)
        return data
      } catch (error) {
        if (error instanceof ReceiverError && !error.retryable) throw error
        if (attempt === 2) {
          if (error instanceof ReceiverError) throw error
          throw new Error('无法连接本机诊断接收程序，资料已保留。请重试；接收程序可用 pnpm diagnostics:receiver 启动。')
        }
        await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 150))
      }
    }
  }
  const health = await request('/health')
  if (health.service !== 'chatgo-diagnostic-receiver' || health.protocol !== 1) throw new Error('本机端口未运行兼容的 ChatGo 诊断接收程序。')
  const begin = await request('/exports', 'POST', JSON.stringify({ name }), { 'Content-Type': 'application/json' })
  if (typeof begin.id !== 'string' || typeof begin.token !== 'string' || typeof begin.path !== 'string') throw new Error('本机保存程序返回无效结果。')
  token = begin.token
  const prefix = `/exports/${encodeURIComponent(begin.id)}`
  return {
    directory: begin.path,
    async write(path, parts) {
      const endpoint = `${prefix}/files/${encodeURIComponent(path)}`
      let chunks = 0, bytes = 0
      try {
        for await (const part of parts) {
          const blob = typeof part === 'string' ? new Blob([part]) : part
          for (let offset = 0; offset < Math.max(blob.size, 1); offset += DIAGNOSTIC_CHUNK_BYTES) {
            const chunk = blob.slice(offset, offset + DIAGNOSTIC_CHUNK_BYTES)
            await request(endpoint, 'PUT', chunk, { 'Content-Type': 'application/octet-stream', 'X-Chunk-Index': String(chunks) })
            chunks++; bytes += chunk.size
          }
        }
        await request(endpoint + '/complete', 'POST', JSON.stringify({ chunks, bytes }), { 'Content-Type': 'application/json' })
      } catch (error) {
        await request(endpoint + '/abort', 'POST', '{}', { 'Content-Type': 'application/json' }).catch(() => undefined)
        throw error
      }
    },
    async finish() { await request(prefix + '/complete', 'POST', '{}', { 'Content-Type': 'application/json' }) }
  }
}
