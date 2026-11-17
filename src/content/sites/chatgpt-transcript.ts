// 隔离世界与 MAIN world 共用：定位当前地址对应的 ChatGPT 对话根节点。
// 应用外壳会保留其他会话的缓存页面，因此不能简单取第一个可见根节点。
export const TRANSCRIPT_TARGET_ATTR = 'data-chatgpt-conversation-selection-target'
const LOCAL_ID_PREFIX = 'local-chatgpt:'

interface TranscriptCandidate {
  getAttribute(name: string): string | null
  getClientRects(): { length: number }
  closest(selector: string): unknown
}

export function chatGptConversationIdFromPath(pathname: string): string | null {
  const match = pathname.match(/(?:^|\/)c\/([^/]+)\/?$/)
  if (!match) return null
  try { return decodeURIComponent(match[1]) } catch { return null }
}

export function findChatGptTranscriptRoot<T extends TranscriptCandidate>(
  document: { querySelectorAll(selector: string): Iterable<T> | ArrayLike<T> },
  conversationId: string | null
): T | null {
  if (!conversationId) return null
  const roots = Array.from(document.querySelectorAll(`[${TRANSCRIPT_TARGET_ATTR}]`))
    .filter(root => root.getClientRects().length > 0 && !root.closest('[data-app-shell-active-page="false"]'))
  const exact = roots.find(root => root.getAttribute(TRANSCRIPT_TARGET_ATTR) === conversationId)
  if (exact) return exact
  // 当前页面新建的会话：地址换成服务器 ID 后，根节点仍标记 local-chatgpt: 本地 ID。
  // 只在唯一可见的本地根时采用；MAIN world 会再用 React 祖先上的服务器 ID 核对。
  const local = roots.filter(root => root.getAttribute(TRANSCRIPT_TARGET_ATTR)?.startsWith(LOCAL_ID_PREFIX))
  return local.length === 1 ? local[0] : null
}
