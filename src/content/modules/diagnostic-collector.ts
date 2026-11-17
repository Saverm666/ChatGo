import type { SiteAdapter } from '../../main/types'
import { lastConversationModelResult, requestConversationModel } from '../sites/chatgpt-conversation'

function nativeProbe(): Promise<unknown> {
  if (location.hostname !== 'chatgpt.com') return Promise.resolve({ supported: false })
  return new Promise(resolve => {
    const id = crypto.randomUUID()
    const finish = (value: unknown) => {
      clearTimeout(timer)
      window.removeEventListener('message', receive)
      resolve(value)
    }
    const receive = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== location.origin ||
        event.data?.source !== 'chatgo-page' || event.data.type !== 'chatgo:diagnose-native-quote-result' || event.data.id !== id) return
      finish(event.data)
    }
    const timer = window.setTimeout(() => finish({ error: '原生引用诊断桥接未响应。' }), 5000)
    window.addEventListener('message', receive)
    window.postMessage({ source: 'chatgo-content', type: 'chatgo:diagnose-native-quote', id }, location.origin)
  })
}

// 时间线与分支复用都依赖原生会话模型；记录失败原因（no-root / foreign-root / no-entries / timeout）。
async function probeConversationModel(): Promise<unknown> {
  if (location.hostname !== 'chatgpt.com') return null
  const previous = lastConversationModelResult()
  const result = await requestConversationModel()
  return {
    previous,
    reason: result.reason ?? null,
    prompts: result.snapshot?.prompts.length ?? null,
    latestNodeId: result.snapshot?.latestNodeId ?? null
  }
}

export async function collectDiagnosticPage(adapter: SiteAdapter | null): Promise<unknown> {
  const selectors = {
    messageRoot: adapter?.selectors.messageRoot,
    messageTurn: adapter?.selectors.messageTurn,
    userMessage: adapter?.selectors.userMessage,
    assistantMessage: adapter?.selectors.assistantMessage,
    composer: adapter?.selectors.composer,
    nativeNavigator: adapter?.selectors.nativeConversationNavigator
  }
  const counts = Object.fromEntries(Object.entries(selectors).map(([key, value]) =>
    [key, value ? document.querySelectorAll(value).length : null]))
  const turns = adapter?.selectors.messageTurn ? Array.from(document.querySelectorAll<HTMLElement>(adapter.selectors.messageTurn)) : []
  const scrollers = new Set<HTMLElement>()
  for (const anchor of [...turns.slice(0, 1), ...Array.from(document.querySelectorAll<HTMLElement>('main, [data-conversation-transcript]'))]) {
    for (let element: HTMLElement | null = anchor; element; element = element.parentElement) {
      if (/(auto|scroll|overlay)/.test(getComputedStyle(element).overflowY)) scrollers.add(element)
    }
  }
  const geometry = (element: HTMLElement) => ({
    tag: element.tagName, attributes: Object.fromEntries(element.getAttributeNames().map(name => [name, element.getAttribute(name)])),
    connected: element.isConnected, rect: element.getBoundingClientRect().toJSON(),
    scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
    overflowY: getComputedStyle(element).overflowY
  })
  return {
    at: Date.now(), url: location.href, title: document.title, userAgent: navigator.userAgent,
    adapter: adapter?.id, selectors, counts, visibility: document.visibilityState,
    html: document.documentElement.outerHTML,
    turns: turns.map(geometry), scrollers: [...scrollers].map(geometry),
    virtualMarkers: Array.from(document.querySelectorAll<HTMLElement>(
      '[data-index], [data-item-index], [data-virtual-index], [data-virtualized], [data-toc-item-index], [aria-rowcount]'
    )).map(geometry),
    resources: performance.getEntriesByType('resource').map(entry => entry.toJSON()),
    scripts: Array.from(document.scripts).map(script => ({ src: script.src, type: script.type })),
    stylesheets: Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"], link[rel="modulepreload"]')).map(link => ({ href: link.href, rel: link.rel })),
    nativeQuote: await nativeProbe(),
    conversationModel: await probeConversationModel(),
    coverage: 'DOM 快照包含当前挂载内容；已被虚拟列表卸载的节点需结合网络与页面运行时资料分析。'
  }
}
