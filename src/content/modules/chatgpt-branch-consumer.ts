import type { ChatGptBranchTask } from '../../main/types'
import { sendRuntimeMessage } from '../../main/messaging'
import { BRANCH_DRAFT_TTL_MS } from '../../main/constants'
import { chatGptConversation } from '../../main/chatgpt-branch'
import { attachChatGptNativeQuote } from './chatgpt-native-quote'
import { onChatGptRouteChange } from '../sites/chatgpt-conversation'

interface ConsumerOptions {
  findComposer(): HTMLElement | null
  append(composer: HTMLElement, text: string): Promise<boolean>
  unavailable(): boolean
}

// 同一 content script 串行处理；回执跨刷新保存，后台 ACK 丢失时不会重复附加。
const RECEIPTS_KEY = 'chatgo_branch_quote_receipts'
let running = false
let controller: AbortController | undefined
let options: ConsumerOptions | undefined
let stopRouteWatch: (() => void) | undefined
let wakeRequested = false
let retryRequested = false
let notice: HTMLElement | undefined
const memoryReceipts = new Map<string, number>()

function receipts(): Map<string, number> {
  try {
    for (const [id, at] of JSON.parse(sessionStorage.getItem(RECEIPTS_KEY) ?? '[]')) {
      if (typeof id === 'string' && typeof at === 'number') memoryReceipts.set(id, at)
    }
  } catch { /* 页面禁用 sessionStorage 时仍在本次页面生命周期内去重。 */ }
  for (const [id, at] of memoryReceipts) {
    if (Date.now() - at >= BRANCH_DRAFT_TTL_MS) memoryReceipts.delete(id)
  }
  return memoryReceipts
}

function markDelivered(id: string): void {
  receipts().set(id, Date.now())
  try { sessionStorage.setItem(RECEIPTS_KEY, JSON.stringify([...memoryReceipts])) } catch { /* 内存回执仍有效。 */ }
}

export function showBranchNotice(text: string, retry = false): void {
  notice?.remove()
  notice = document.createElement('div')
  const shadow = notice.attachShadow({ mode: 'open' })
  const panel = document.createElement('div')
  panel.setAttribute('role', 'status')
  panel.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:2147483647;padding:12px 16px;border:1px solid #ddd;border-radius:12px;background:#fff;color:#0a0a0a;font:14px system-ui;box-shadow:0 4px 18px #0002;max-width:360px'
  panel.textContent = text
  const action = document.createElement('button')
  action.textContent = retry ? '重试引用' : '关闭'
  action.style.cssText = 'margin-left:12px;background:#fff;color:#3b82f6;border:0;cursor:pointer;font:inherit'
  action.onclick = () => {
    notice?.remove()
    notice = undefined
    if (retry) void consumeChatGptBranchTasks(true)
  }
  panel.append(action)
  shadow.append(panel)
  ;(document.body ?? document.documentElement).append(notice)
}

export async function consumeChatGptBranchTasks(retry = false): Promise<void> {
  if (!options || !chatGptConversation(location.href)) return
  if (running) {
    wakeRequested = true
    retryRequested ||= retry
    return
  }
  running = true
  const currentOptions = options
  const active = new AbortController()
  controller = active
  let task: ChatGptBranchTask | undefined
  let pageUrl = location.href
  try {
    // 一次唤醒排空当前目标的队列。失败任务由用户重试，避免自动循环插入。
    while (!active.signal.aborted && options === currentOptions) {
      pageUrl = location.href
      const result = await sendRuntimeMessage<ChatGptBranchTask | null>({ type: 'PULL_CHATGPT_BRANCH_TASK', pageUrl, retry })
      retry = false
      if (!result.ok) throw new Error(result.error)
      task = result.data ?? undefined
      if (!task || active.signal.aborted || location.href !== pageUrl) return
      if (receipts().has(task.id)) {
        const ack = await sendRuntimeMessage({ type: 'ACK_CHATGPT_BRANCH_TASK', id: task.id, pageUrl, status: 'success' })
        if (!ack.ok) return
        notice?.remove()
        notice = undefined
        continue
      }
      if (task.status === 'failed') {
        showBranchNotice('引用尚未填入，原有草稿已保留。请在两分钟内重试。', true)
        return
      }
      let composer: HTMLElement | null = null
      const deadline = Math.min(task.draft.createdAt + BRANCH_DRAFT_TTL_MS, Date.now() + 15000)
      while (Date.now() < deadline && !active.signal.aborted && location.href === pageUrl) {
        if (currentOptions.unavailable()) {
          await sendRuntimeMessage({ type: 'ACK_CHATGPT_BRANCH_TASK', id: task.id, pageUrl, status: 'unavailable' })
          showBranchNotice('此分支已无法访问。请回到来源对话重新创建分支。')
          return
        }
        composer = currentOptions.findComposer()
        if (composer) break
        await new Promise(resolve => window.setTimeout(resolve, 100))
      }
      const isCurrent = () => !active.signal.aborted && location.href === pageUrl &&
        Date.now() - task!.draft.createdAt < BRANCH_DRAFT_TTL_MS && options === currentOptions &&
        Boolean(composer?.isConnected) && currentOptions.findComposer() === composer
      if (!composer || !isCurrent()) throw new Error('分支输入框未就绪或页面已切换。')
      let inserted = false
      if (task.draft.nativeQuote) {
        const status = await attachChatGptNativeQuote(composer, task.draft.sourceTurnId, task.draft.nativeQuote, active.signal)
        inserted = status === 'attached'
        if (!inserted && (status === 'cancelled' || active.signal.aborted || location.href !== pageUrl || options !== currentOptions)) throw new Error('引用操作已中断。')
      }
      // Native attachment updates can remount the editor without changing the
      // conversation. Reacquire it before falling back to Markdown.
      if (!inserted && !active.signal.aborted && location.href === pageUrl && options === currentOptions) {
        composer = currentOptions.findComposer()
      }
      if (!inserted && composer && isCurrent()) inserted = await currentOptions.append(composer, task.draft.text)
      if (!inserted) throw new Error('未能确认引用已填入。')
      // 即使页面在最后的确认阶段切换，已插入的任务也不能再次执行。
      markDelivered(task.id)
      const ack = await sendRuntimeMessage({ type: 'ACK_CHATGPT_BRANCH_TASK', id: task.id, pageUrl, status: 'success' })
      if (!ack.ok) throw new Error('引用已填入，但确认回执发送失败。')
      task = undefined
      notice?.remove()
      notice = undefined
    }
  } catch (error) {
    console.warn('[ChatGo] 分支引用待重试。', error)
    if (task && receipts().has(task.id)) {
      // The content is already applied. A lost acknowledgement must not offer
      // another insertion or overwrite the delivery receipt with failure.
      notice?.remove()
      notice = undefined
    } else if (task) {
      await sendRuntimeMessage({ type: 'ACK_CHATGPT_BRANCH_TASK', id: task.id, pageUrl, status: 'failed' })
      if (!active.signal.aborted) showBranchNotice('引用填入未完成，已有草稿保留。请在两分钟内重试。', true)
    }
  } finally {
    running = false
    if (controller === active) controller = undefined
    if (wakeRequested) {
      wakeRequested = false
      const nextRetry = retryRequested
      retryRequested = false
      void consumeChatGptBranchTasks(nextRetry)
    }
  }
}

function handleMessage(message: { type?: string; error?: string }): void {
  if (message.type === 'CHATGPT_BRANCH_TASK_READY') void consumeChatGptBranchTasks()
  if (message.type === 'CHATGPT_BRANCH_FAILED') showBranchNotice(message.error ?? '分支无法访问，请重新创建。')
}

export function startChatGptBranchConsumer(next: ConsumerOptions): void {
  if (options) return
  options = next
  chrome.runtime.onMessage.addListener(handleMessage)
  // 仅 URL 变化时查询，用于 SPA /branch → local → 正式会话的路由跳转。
  stopRouteWatch = onChatGptRouteChange(() => {
    controller?.abort()
    void consumeChatGptBranchTasks()
  })
  void consumeChatGptBranchTasks()
}

export function stopChatGptBranchConsumer(): void {
  if (!options) return
  options = undefined
  controller?.abort()
  chrome.runtime.onMessage.removeListener(handleMessage)
  stopRouteWatch?.()
  stopRouteWatch = undefined
  notice?.remove()
  notice = undefined
}
