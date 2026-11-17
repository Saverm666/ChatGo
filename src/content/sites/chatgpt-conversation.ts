import type { ConversationSnapshot } from './chatgpt-conversation-runtime'
import { chatGptConversationIdFromPath, findChatGptTranscriptRoot, TRANSCRIPT_TARGET_ATTR } from './chatgpt-transcript'

export interface ConversationModelResult { snapshot: ConversationSnapshot | null; jumped: boolean; reason?: string }

let lastModelResult: { at: number; pageUrl: string; reason: string | null; prompts: number | null; ms: number } | null = null
export function lastConversationModelResult() { return lastModelResult }

export function hasVirtualChatGptTranscript(): boolean {
  return Boolean(document.querySelector(`[${TRANSCRIPT_TARGET_ATTR}]`))
}

export function requestConversationModel(key?: string): Promise<ConversationModelResult> {
  if (!hasVirtualChatGptTranscript()) return Promise.resolve({ snapshot: null, jumped: false, reason: 'no-transcript' })
  const pageUrl = location.href
  const id = crypto.randomUUID()
  const startedAt = performance.now()
  return new Promise(resolve => {
    const finish = (result: ConversationModelResult) => {
      clearTimeout(timer)
      window.removeEventListener('message', receive)
      lastModelResult = { at: Date.now(), pageUrl, reason: result.reason ?? null,
        prompts: result.snapshot?.prompts.length ?? null, ms: Math.round(performance.now() - startedAt) }
      resolve(result)
    }
    const receive = (event: MessageEvent) => {
      const result = event.data
      if (event.source !== window || event.origin !== location.origin || result?.source !== 'chatgo-page' ||
          result.type !== 'chatgo:conversation-model-result' || result.id !== id) return
      finish(location.href === pageUrl && result.pageUrl === pageUrl
        ? { snapshot: result.snapshot ?? null, jumped: Boolean(result.jumped), reason: result.reason }
        : { snapshot: null, jumped: false, reason: 'route-changed' })
    }
    const timer = window.setTimeout(() => finish({ snapshot: null, jumped: false, reason: 'timeout' }), key ? 2500 : 800)
    window.addEventListener('message', receive)
    window.postMessage({ source: 'chatgo-content', type: 'chatgo:conversation-model', id, pageUrl, key }, location.origin)
  })
}

export function chatGptTranscript(document: Document): Element | null {
  if (document.querySelector(`[${TRANSCRIPT_TARGET_ATTR}]`)) {
    return findChatGptTranscriptRoot(document, chatGptConversationIdFromPath(location.pathname))
  }
  return [...document.querySelectorAll('#thread, main#main, [data-conversation-transcript], main, [role="main"]')]
    .find(root => root.getClientRects().length > 0) ?? null
}

// 路由变化：MAIN world 拦截 history 后通知；低频轮询只兜底桥接缺失（如扩展重载后未刷新页面）。
export function onChatGptRouteChange(callback: () => void): () => void {
  let last = location.href
  const check = () => {
    if (location.href === last) return
    last = location.href
    callback()
  }
  const receive = (event: MessageEvent) => {
    if (event.source === window && event.origin === location.origin &&
      event.data?.source === 'chatgo-page' && event.data.type === 'chatgo:route-changed') check()
  }
  window.addEventListener('message', receive)
  window.addEventListener('popstate', check)
  const timer = window.setInterval(check, 1000)
  return () => {
    window.removeEventListener('message', receive)
    window.removeEventListener('popstate', check)
    window.clearInterval(timer)
  }
}
