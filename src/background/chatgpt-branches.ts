import { BRANCH_DRAFT_TTL_MS } from '../main/constants.ts'
import { BRANCH_LINK_TTL_MS, branchLinkKey, chatGptConversation, chatGptScope, pruneBranchLinks, sameChatGptConversation } from '../main/chatgpt-branch.ts'
import type { ChatGptBranchLink, ChatGptBranchSource, ChatGptBranchScope, ChatGptBranchTask } from '../main/types.ts'
import type { ChatGptBranchMessage } from '../main/messaging.ts'
import { followDiagnosticBranch } from './diagnostics.ts'

export const CHATGPT_LINKS_KEY = 'chatgo_chatgpt_branch_links'
export const CHATGPT_SESSION_KEY = 'chatgo_chatgpt_branch_session'

interface BranchBinding {
  id: string
  sourceConversationId: string
  source?: ChatGptBranchSource
  targetScope: ChatGptBranchScope
  tabId: number
  branchUrl: string
  targetUrl?: string
  confirmed: boolean
  createdAt: number
}
interface BranchSession { tasks: ChatGptBranchTask[]; bindings: BranchBinding[] }

// 所有读-改-写通过同一条队列，service worker 重启后从 session 恢复。
let operation: Promise<unknown> = Promise.resolve()
function serialize<T>(run: () => Promise<T>): Promise<T> {
  const result = operation.then(run)
  operation = result.catch(() => undefined)
  return result
}

async function readSession(): Promise<BranchSession> {
  const stored = await chrome.storage.session.get(CHATGPT_SESSION_KEY)
  const state = (stored[CHATGPT_SESSION_KEY] as BranchSession | undefined) ?? { tasks: [], bindings: [] }
  state.tasks = state.tasks.filter(task => Date.now() - task.draft.createdAt < BRANCH_DRAFT_TTL_MS)
  state.bindings = state.bindings.filter(binding => Date.now() - binding.createdAt < BRANCH_LINK_TTL_MS)
  return state
}
async function saveSession(state: BranchSession): Promise<void> {
  await chrome.storage.session.set({ [CHATGPT_SESSION_KEY]: state })
}
async function readLinks(): Promise<ChatGptBranchLink[]> {
  const stored = await chrome.storage.local.get(CHATGPT_LINKS_KEY)
  const links = pruneBranchLinks((stored[CHATGPT_LINKS_KEY] as ChatGptBranchLink[] | undefined) ?? [])
  await chrome.storage.local.set({ [CHATGPT_LINKS_KEY]: links })
  return links
}
function notify(tabId: number, type = 'CHATGPT_BRANCH_TASK_READY', error?: string): void {
  void chrome.tabs.sendMessage(tabId, { type, error }).catch(() => undefined)
}

function bindingMatches(binding: BranchBinding, url: string): boolean {
  return binding.targetUrl ? sameChatGptConversation(binding.targetUrl, url) : url === binding.branchUrl
}

async function registerDestination(state: BranchSession, tabId: number, url: string): Promise<void> {
  const target = chatGptConversation(url)
  if (!target) return
  for (const binding of state.bindings) {
    if (binding.tabId !== tabId || binding.confirmed || binding.targetScope !== target.scope ||
      binding.sourceConversationId === target.id) continue
    binding.targetUrl = url
    for (const task of state.tasks) {
      if (task.draft.targetTabId === tabId && task.branchUrl === binding.branchUrl && !task.targetUrl) task.targetUrl = url
      // 临时会话持久化后，同一绑定内尚未填入的任务跟随正式 ID。
      else if (task.draft.targetTabId === tabId && task.branchUrl === binding.branchUrl &&
        task.targetUrl && chatGptConversation(task.targetUrl)?.temporary) task.targetUrl = url
    }
    if (target.temporary) continue
    binding.confirmed = true
    if (!binding.source) continue
    const links = await readLinks()
    const key = branchLinkKey(binding.source, binding.targetScope)
    const existing = links.find(link => branchLinkKey(link.source, link.targetScope) === key)
    // 较早创建的分支晚完成跳转时，不能覆盖新分支关联。
    if (existing && existing.createdAt > binding.createdAt) continue
    const link: ChatGptBranchLink = {
      source: binding.source, targetScope: binding.targetScope, targetUrl: url,
      createdAt: binding.createdAt, lastUsedAt: Date.now()
    }
    await chrome.storage.local.set({ [CHATGPT_LINKS_KEY]: pruneBranchLinks([
      link, ...links.filter(item => branchLinkKey(item.source, item.targetScope) !== key)
    ]) })
  }
}

async function openBranch(message: Extract<ChatGptBranchMessage, { type: 'OPEN_CHATGPT_BRANCH' }>, sender: chrome.runtime.MessageSender) {
  const sourceTabId = sender.tab?.id
  const sourceUrl = sender.tab?.url
  const sourceConversation = sourceUrl && chatGptConversation(sourceUrl)
  const branchUrl = new URL(message.branchUrl)
  if (typeof sourceTabId !== 'number' || !sourceConversation || sourceConversation.temporary ||
    !['chat', 'work'].includes(message.targetScope) ||
    branchUrl.origin !== 'https://chatgpt.com' ||
    branchUrl.pathname !== `/branch/${encodeURIComponent(sourceConversation.id)}/${encodeURIComponent(message.draft.sourceTurnId)}` ||
    chatGptScope(message.branchUrl) !== message.targetScope || !message.draft.text?.trim() ||
    !sameChatGptConversation(message.draft.sourceUrl, sourceUrl!)) throw new Error('分支来源或目标地址无效。')
  const incomingSource = message.source
  if (incomingSource && (incomingSource.conversationId !== sourceConversation.id || incomingSource.scope !== sourceConversation.scope ||
    typeof incomingSource.latestNodeId !== 'string' || !incomingSource.latestNodeId.trim())) throw new Error('分支来源节点无效。')
  const source = incomingSource ? { conversationId: incomingSource.conversationId, scope: incomingSource.scope,
    latestNodeId: incomingSource.latestNodeId } : undefined

  const state = await readSession()
  const links = await readLinks()
  const key = source && branchLinkKey(source, message.targetScope)
  const link = source && links.find(item => branchLinkKey(item.source, item.targetScope) === key &&
    item.source.latestNodeId === source.latestNodeId)
  let binding = source && state.bindings.findLast(item => item.source &&
    branchLinkKey(item.source, item.targetScope) === key && item.source.latestNodeId === source.latestNodeId &&
    (!item.confirmed || Boolean(link && item.targetUrl && sameChatGptConversation(item.targetUrl, link.targetUrl))))
  let tab: chrome.tabs.Tab | undefined
  if (binding) {
    const candidate = await chrome.tabs.get(binding.tabId).catch(() => undefined)
    if (candidate?.url && bindingMatches(binding, candidate.url) && candidate.id !== sourceTabId) tab = candidate
  }
  if (!tab && link) {
    tab = (await chrome.tabs.query({ url: 'https://chatgpt.com/*' })).find(candidate =>
      candidate.id !== sourceTabId && candidate.url && sameChatGptConversation(candidate.url, link.targetUrl))
  }
  let created = false
  const targetUrl = tab && binding && binding.tabId === tab.id ? binding.targetUrl : link?.targetUrl
  if (!tab) {
    // 关闭的临时会话不能重新生成旧上下文；只有正式 URL 才能重开。
    tab = await chrome.tabs.create({ url: 'about:blank', openerTabId: sourceTabId, active: false })
    created = true
  }
  if (typeof tab.id !== 'number') throw new Error('无法识别分支标签页。')
  const targetTabId = tab.id
  const now = Date.now()
  const task: ChatGptBranchTask = {
    id: crypto.randomUUID(), source, targetScope: message.targetScope,
    targetUrl, branchUrl: !created && binding?.tabId === targetTabId ? binding.branchUrl : message.branchUrl, status: 'pending',
    draft: { ...message.draft, sourceTabId, targetTabId, createdAt: now, strategy: 'native-chatgpt' }
  }
  // 同一个目标只需一个监测绑定；已离开/关闭的旧 tab 不再作为复用依据。
  if (!binding || binding.tabId !== targetTabId || !tab.url || !bindingMatches(binding, tab.url)) {
    binding = { id: task.id, sourceConversationId: sourceConversation.id, source, targetScope: message.targetScope, tabId: targetTabId,
      branchUrl: task.branchUrl, targetUrl, confirmed: Boolean(targetUrl && !chatGptConversation(targetUrl)?.temporary),
      createdAt: Math.max(now, ...state.bindings.map(item => item.createdAt + 1), ...links.map(item => item.createdAt + 1)) }
    state.bindings = state.bindings.filter(item => item.tabId !== targetTabId)
    state.bindings.push(binding)
  }
  state.tasks.push(task)
  try {
    await saveSession(state)
    await followDiagnosticBranch(sourceTabId, targetTabId, targetUrl ?? message.branchUrl)
    if (created) await chrome.tabs.update(targetTabId, { url: targetUrl ?? message.branchUrl, active: true })
    else await chrome.tabs.update(targetTabId, { active: true })
    if (typeof tab.windowId === 'number') await chrome.windows.update(tab.windowId, { focused: true })
  } catch (error) {
    state.tasks = state.tasks.filter(item => item.id !== task.id)
    if (created) {
      state.bindings = state.bindings.filter(item => item.tabId !== targetTabId)
      await chrome.tabs.remove(targetTabId).catch(() => undefined)
    }
    await saveSession(state)
    throw error
  }
  if (link) {
    link.lastUsedAt = now
    await chrome.storage.local.set({ [CHATGPT_LINKS_KEY]: pruneBranchLinks(links) })
  }
  notify(targetTabId)
  return { tabId: targetTabId, taskId: task.id, reused: Boolean(link || !created) }
}

export function handleChatGptBranchMessage(message: ChatGptBranchMessage, sender: chrome.runtime.MessageSender): Promise<unknown> {
  return serialize(async () => {
    if (sender.frameId && sender.frameId !== 0) throw new Error('分支操作仅支持主页面。')
    if (message.type === 'OPEN_CHATGPT_BRANCH') return openBranch(message, sender)
    const tabId = sender.tab?.id
    if (typeof tabId !== 'number') return null
    const tab = await chrome.tabs.get(tabId)
    if (!tab.url || !sameChatGptConversation(tab.url, message.pageUrl)) return null
    const state = await readSession()
    await registerDestination(state, tabId, tab.url)
    const matches = (task: ChatGptBranchTask) => task.draft.targetTabId === tabId &&
      Boolean(task.targetUrl && sameChatGptConversation(task.targetUrl, message.pageUrl))
    if (message.type === 'PULL_CHATGPT_BRANCH_TASK') {
      const task = state.tasks.find(matches)
      if (task && message.retry) task.status = 'pending'
      await saveSession(state)
      return task ?? null
    }
    const task = state.tasks.find(item => item.id === message.id && matches(item))
    if (!task) { await saveSession(state); return null }
    if (message.status === 'success') state.tasks = state.tasks.filter(item => item.id !== task.id)
    else if (message.status === 'unavailable') {
      const links = await readLinks()
      await chrome.storage.local.set({ [CHATGPT_LINKS_KEY]: links.filter(link =>
        !sameChatGptConversation(link.targetUrl, message.pageUrl)) })
      const rejected = state.tasks.filter(matches)
      state.tasks = state.tasks.filter(item => !matches(item))
      state.bindings = state.bindings.filter(item => item.tabId !== tabId)
      for (const item of rejected) notify(item.draft.sourceTabId, 'CHATGPT_BRANCH_FAILED', '原分支已无法访问，请重新选择文字创建分支。')
    } else task.status = 'failed'
    await saveSession(state)
    return { acknowledged: true }
  })
}

export function updateChatGptBranchTab(tabId: number, url?: string): Promise<void> {
  return serialize(async () => {
    const state = await readSession()
    if (!url) {
      state.bindings = state.bindings.filter(binding => binding.tabId !== tabId)
      state.tasks = state.tasks.filter(task => task.draft.targetTabId !== tabId)
    } else {
      await registerDestination(state, tabId, url)
    }
    await saveSession(state)
    if (url && state.tasks.some(task => task.draft.targetTabId === tabId)) notify(tabId)
  })
}
