// MAIN world only. Shapes verified against the captured 2026-10 / 2026-11 ChatGPT turn list.
// Read the committed React tree; never create a store or invoke a React hook.
import { currentChatGptFiber as committed, type ChatGptFiber as Fiber } from './chatgpt-react.ts'
interface TurnEntry { turnKey: string; turn: { items: Array<{ type: string; message?: string }>; messageIds?: string[] } }
type ScrollTarget = (turn: Element) => Element | null
interface TurnListApi { scrollToKey(key: string, target?: ScrollTarget, options?: { align: string }): Promise<void>; getEntryGeometry?: unknown }
export interface ConversationSnapshot {
  conversationId: string
  prompts: Array<{ key: string; title: string }>
  latestNodeId: string | null
}
export type ConversationFailure = 'no-root' | 'no-fiber' | 'foreign-root' | 'no-entries'
export interface ConversationRuntime { snapshot: ConversationSnapshot; scrollTo(key: string): Promise<void> }

// ChatGPT 自己跳转对话轮次时也传入子元素并顶部对齐；这里对齐到用户提问。
const USER_PROMPT_SELECTOR = '[data-user-message-bubble], [data-message-author-role="user"], [data-message-role="user"]'

// 与 chatgpt-transcript.ts 的 findChatGptTranscriptRoot 保持一致（有对照测试）。
// MAIN world 桥接不能与隔离世界共享模块：共享 chunk 会让 crxjs 生成依赖 chrome.runtime 的加载器。
const TRANSCRIPT_TARGET_ATTR = 'data-chatgpt-conversation-selection-target'
export function findMainWorldTranscriptRoot(document: Pick<Document, 'querySelectorAll'>, conversationId: string): Element | null {
  const roots = Array.from(document.querySelectorAll(`[${TRANSCRIPT_TARGET_ATTR}]`))
    .filter(root => root.getClientRects().length > 0 && !root.closest('[data-app-shell-active-page="false"]'))
  const exact = roots.find(root => root.getAttribute(TRANSCRIPT_TARGET_ATTR) === conversationId)
  if (exact) return exact
  const local = roots.filter(root => root.getAttribute(TRANSCRIPT_TARGET_ATTR)?.startsWith('local-chatgpt:'))
  return local.length === 1 ? local[0] : null
}

function fiberOf(element: Element): Fiber | undefined {
  const key = Object.keys(element).find(key => key.startsWith('__reactFiber$'))
  if (!key) return undefined
  const fiber = (element as unknown as Record<string, Fiber>)[key]
  // 无法判定双缓冲时退回 DOM 自带的 fiber：只读 props，最多比当前提交旧一帧。
  return committed(fiber) ?? fiber
}

export function readConversationRuntime(document: Document, urlConversationId: string):
  ConversationRuntime | { failure: ConversationFailure } {
  const root = findMainWorldTranscriptRoot(document, urlConversationId)
  if (!root) return { failure: 'no-root' }
  const start = fiberOf(root)
  if (!start) return { failure: 'no-fiber' }
  // 当前页面新建的会话：地址已是服务器 ID，React 树仍使用 local-chatgpt: 本地 ID。
  const conversationId = root.getAttribute(TRANSCRIPT_TARGET_ATTR) ?? urlConversationId
  if (conversationId !== urlConversationId) {
    let mapped = false
    for (let node: Fiber | undefined = start, depth = 0; node && depth < 150 && !mapped; node = node.return, depth++) {
      mapped = node.memoizedProps?.conversationId === urlConversationId
    }
    if (!mapped) return { failure: 'foreign-root' }
  }
  let entries: TurnEntry[] | undefined
  let api: TurnListApi | undefined
  const inspect = (fiber: Fiber) => {
    const props = fiber.memoizedProps
    if (props?.conversationId != null && props.conversationId !== conversationId) return
    if (props?.conversationId === conversationId && Array.isArray(props.entries)) entries ??= props.entries as TurnEntry[]
    const candidate = props?.turnListApi as Partial<TurnListApi> | undefined
    if (props?.conversationId === conversationId && typeof candidate?.scrollToKey === 'function') api = candidate as TurnListApi
    // The page keeps the virtual-list API in useState; its entries are passed
    // unchanged to the transcript. Only inspect the documented API shape.
    let hook = fiber.memoizedState
    for (let count = 0; hook && count < 250; count++, hook = hook.next) {
      const state = hook.memoizedState as { scrollToKey?: unknown; getEntryGeometry?: unknown } | null
      if (state && typeof state.scrollToKey === 'function' && typeof state.getEntryGeometry === 'function') api ??= state as TurnListApi
    }
  }
  for (let node: Fiber | undefined = start, depth = 0; node && depth < 100; node = node.return, depth++) inspect(node)
  // Virtual rows may own the only entries prop when the parent is memoized.
  const stack = start.child ? [start.child] : []
  for (let count = 0; stack.length && count < 12000 && !(entries && api); count++) {
    const node = stack.pop()!
    const foreign = node.memoizedProps?.conversationId != null && node.memoizedProps.conversationId !== conversationId
    if (!foreign) inspect(node)
    if (node.sibling) stack.push(node.sibling)
    if (!foreign && node.child) stack.push(node.child)
  }
  if (!entries || !entries.every(entry => typeof entry?.turnKey === 'string' && Array.isArray(entry.turn?.items))) {
    return { failure: 'no-entries' }
  }
  const prompts = entries.flatMap(entry => {
    const title = entry.turn.items.filter(item => item.type === 'user-message' && typeof item.message === 'string')
      .map(item => item.message).join(' ').replace(/\s+/g, ' ').trim().slice(0, 60)
    return title ? [{ key: entry.turnKey, title }] : []
  })
  // 只用服务器持久化的消息 ID；turnKey 由前端生成，刷新前后不保证一致。
  const messageId = entries.at(-1)?.turn.messageIds?.at(-1)
  return {
    snapshot: { conversationId: urlConversationId, prompts, latestNodeId: messageId ?? null },
    async scrollTo(key) {
      if (!entries!.some(entry => entry.turnKey === key) || !api) throw new Error('原生轮次跳转尚未就绪。')
      await api.scrollToKey(key, turn => turn.querySelector(USER_PROMPT_SELECTOR) ?? turn, { align: 'top' })
    }
  }
}

export function conversationRuntime(document: Document, conversationId: string): ConversationRuntime | null {
  const result = readConversationRuntime(document, conversationId)
  return 'failure' in result ? null : result
}
