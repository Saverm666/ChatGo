import assert from 'node:assert/strict'
import test from 'node:test'
import { CHATGPT_LINKS_KEY, CHATGPT_SESSION_KEY, handleChatGptBranchMessage, updateChatGptBranchTab } from './chatgpt-branches.ts'
import { BRANCH_DRAFT_TTL_MS } from '../main/constants.ts'
import { BRANCH_LINK_TTL_MS, MAX_BRANCH_LINKS, pruneBranchLinks, sameChatGptConversation } from '../main/chatgpt-branch.ts'
import type { ChatGptBranchLink, ChatGptBranchTask } from '../main/types.ts'
import type { ChatGptBranchMessage } from '../main/messaging.ts'

function fixture() {
  const previous = globalThis.chrome
  const local: Record<string, unknown> = {}, session: Record<string, unknown> = {}
  const tabs = new Map<number, chrome.tabs.Tab>([[1, { id: 1, url: 'https://chatgpt.com/c/source', windowId: 1 } as chrome.tabs.Tab]])
  const activated: number[] = [], focused: number[] = []
  let nextId = 10
  let failNavigation = false
  const area = (store: Record<string, unknown>) => ({
    get: async (key: string) => ({ [key]: structuredClone(store[key]) }),
    set: async (value: Record<string, unknown>) => { Object.assign(store, structuredClone(value)) }
  })
  Object.assign(globalThis, { chrome: {
    storage: { local: area(local), session: area(session) },
    tabs: {
      get: async (id: number) => { const tab = tabs.get(id); if (!tab) throw new Error('closed'); return { ...tab } },
      query: async () => [...tabs.values()].map(tab => ({ ...tab })),
      create: async (options: chrome.tabs.CreateProperties) => {
        const tab = { ...options, id: nextId++, windowId: 2 } as chrome.tabs.Tab
        tabs.set(tab.id!, tab); return { ...tab }
      },
      update: async (id: number, update: chrome.tabs.UpdateProperties) => {
        if (failNavigation) throw new Error('navigation failed')
        Object.assign(tabs.get(id)!, update)
        if (update.active) activated.push(id)
        return tabs.get(id)
      },
      remove: async (id: number) => { tabs.delete(id) },
      sendMessage: async () => undefined
    },
    windows: { update: async (id: number) => { focused.push(id) } }
  } })
  const sender = (id = 1): chrome.runtime.MessageSender => ({ tab: tabs.get(id), frameId: 0 })
  const open = async (node = 'latest', message = 'selected', scope: 'chat' | 'work' = 'chat', tabId = 1) => {
    const url = tabs.get(tabId)!.url!
    const id = new URL(url).pathname.split('/').at(-1)!
    const result = await handleChatGptBranchMessage({
      type: 'OPEN_CHATGPT_BRANCH', branchUrl: `https://chatgpt.com/branch/${id}/${message}${scope === 'work' ? '?surface=work' : ''}`,
      targetScope: scope,
      source: { conversationId: id, scope: url.includes('surface=work') ? 'work' : 'chat', latestNodeId: node },
      draft: { text: '> quote', sourceTurnId: message, sourceUrl: url, sourcePath: new URL(url).pathname, createdAt: Date.now() }
    }, sender(tabId)) as { tabId: number; taskId: string; reused: boolean }
    return result
  }
  const navigate = async (tabId: number, url: string) => {
    tabs.get(tabId)!.url = url
    await updateChatGptBranchTab(tabId, url)
  }
  const pull = (tabId: number, retry = false, pageUrl = tabs.get(tabId)!.url!) =>
    handleChatGptBranchMessage({ type: 'PULL_CHATGPT_BRANCH_TASK', pageUrl, retry }, sender(tabId)) as Promise<ChatGptBranchTask | null>
  const ack = (tabId: number, id: string, status: 'success' | 'failed' | 'unavailable') =>
    handleChatGptBranchMessage({ type: 'ACK_CHATGPT_BRANCH_TASK', id, status, pageUrl: tabs.get(tabId)!.url! }, sender(tabId))
  return { local, session, tabs, activated, focused, sender, open, navigate, pull, ack,
    fail: () => { failNavigation = true }, restore: () => Object.assign(globalThis, { chrome: previous }) }
}

test('unchanged source reuses the same branch across selections, focuses its window and appends separate tasks', async () => {
  const f = fixture()
  try {
    const first = await f.open()
    await f.navigate(first.tabId, 'https://chatgpt.com/c/destination')
    const second = await f.open('latest', 'another-message')
    assert.equal(second.tabId, first.tabId)
    assert.equal(second.reused, true)
    assert.equal(f.tabs.size, 2)
    assert.equal(f.focused.at(-1), 2)
    assert.equal(f.activated.at(-1), first.tabId)
    const task = await f.pull(first.tabId)
    assert.equal(task?.id, first.taskId)
    assert.equal((await f.pull(first.tabId))?.id, first.taskId, 'pull must not delete before success')
    await f.ack(first.tabId, first.taskId, 'success')
    assert.equal((await f.pull(first.tabId))?.id, second.taskId)
    await f.ack(first.tabId, second.taskId, 'success')
    assert.equal(await f.pull(first.tabId), null)
    assert.ok(!JSON.stringify(f.local).includes('> quote'), 'persistent records contain no selected text')
  } finally { f.restore() }
})

test('new source nodes replace associations only after destination is known; late old redirects cannot replace newer links', async () => {
  const f = fixture()
  try {
    const old = await f.open('old')
    const updated = await f.open('updated')
    assert.notEqual(old.tabId, updated.tabId)
    await f.navigate(updated.tabId, 'https://chatgpt.com/c/updated-destination')
    await f.navigate(old.tabId, 'https://chatgpt.com/c/old-destination')
    const links = f.local[CHATGPT_LINKS_KEY] as ChatGptBranchLink[]
    assert.equal(links.length, 1)
    assert.equal(links[0].source.latestNodeId, 'updated')
    assert.equal((await f.open('updated')).tabId, updated.tabId)
  } finally { f.restore() }
})

test('branch B is an independent source for C; chat/work and source surface stay isolated', async () => {
  const f = fixture()
  try {
    const chat = await f.open()
    await f.navigate(chat.tabId, 'https://chatgpt.com/c/branch-b')
    const child = await f.open('b-node', 'b-message', 'chat', chat.tabId)
    assert.notEqual(child.tabId, chat.tabId)
    const work = await f.open('latest', 'selected', 'work')
    await f.navigate(work.tabId, 'https://chatgpt.com/c/work-destination?surface=work')
    assert.notEqual(chat.tabId, work.tabId)
    assert.equal((await f.open('latest', 'other', 'work')).tabId, work.tabId)
    f.tabs.get(1)!.url += '?surface=work'
    const workSource = await f.open()
    assert.notEqual(workSource.tabId, chat.tabId)
  } finally { f.restore() }
})

test('closed tabs and a new browser session reopen the saved conversation, without relying on old tab IDs', async () => {
  const f = fixture()
  try {
    const first = await f.open()
    await f.navigate(first.tabId, 'https://chatgpt.com/c/destination')
    f.tabs.delete(first.tabId)
    await updateChatGptBranchTab(first.tabId)
    const reopened = await f.open()
    assert.notEqual(reopened.tabId, first.tabId)
    assert.equal(f.tabs.get(reopened.tabId)?.url, 'https://chatgpt.com/c/destination')
    f.tabs.delete(reopened.tabId)
    delete f.session[CHATGPT_SESSION_KEY]
    f.tabs.set(first.tabId, { id: first.tabId, url: 'https://chatgpt.com/c/unrelated', windowId: 9 } as chrome.tabs.Tab)
    const restart = await f.open()
    assert.equal(f.tabs.get(restart.tabId)?.url, 'https://chatgpt.com/c/destination')
    assert.notEqual(restart.tabId, first.tabId)
  } finally { f.restore() }
})

test('pending routes and temporary IDs reuse their tab, but only formal destinations enter local storage', async () => {
  const f = fixture()
  try {
    const first = await f.open()
    const second = await f.open('latest', 'other')
    assert.equal(second.tabId, first.tabId)
    await f.navigate(first.tabId, 'https://chatgpt.com/c/local-chatgpt%3Apending')
    assert.deepEqual(f.local[CHATGPT_LINKS_KEY], [])
    assert.equal((await f.pull(first.tabId))?.id, first.taskId)
    await f.ack(first.tabId, first.taskId, 'success')
    assert.equal((await f.pull(first.tabId))?.id, second.taskId)
    await f.ack(first.tabId, second.taskId, 'success')
    await f.navigate(first.tabId, 'https://chatgpt.com/c/formal-id')
    assert.equal((f.local[CHATGPT_LINKS_KEY] as ChatGptBranchLink[])[0].targetUrl, 'https://chatgpt.com/c/formal-id')
  } finally { f.restore() }
})

test('tasks are target-bound, retryable, expiring, and never leak to the source or another scope', async () => {
  const f = fixture()
  try {
    const first = await f.open()
    await f.navigate(first.tabId, 'https://chatgpt.com/c/destination')
    assert.equal(await f.pull(1), null)
    assert.equal(await f.pull(first.tabId, false, 'https://chatgpt.com/c/unrelated'), null)
    assert.equal(await f.pull(first.tabId, false, 'https://chatgpt.com/c/destination?surface=work'), null)
    await f.ack(first.tabId, first.taskId, 'failed')
    assert.equal((await f.pull(first.tabId))?.status, 'failed')
    assert.equal((await f.pull(first.tabId, true))?.status, 'pending')
    const state = f.session[CHATGPT_SESSION_KEY] as { tasks: ChatGptBranchTask[] }
    state.tasks[0].draft.createdAt = Date.now() - BRANCH_DRAFT_TTL_MS
    assert.equal(await f.pull(first.tabId), null)
    assert.equal((f.local[CHATGPT_LINKS_KEY] as ChatGptBranchLink[]).length, 1, 'timeout does not discard association')
  } finally { f.restore() }
})

test('confirmed unavailability removes only the inaccessible association and permits a new branch', async () => {
  const f = fixture()
  try {
    const first = await f.open()
    await f.navigate(first.tabId, 'https://chatgpt.com/c/deleted')
    await f.ack(first.tabId, first.taskId, 'unavailable')
    assert.deepEqual(f.local[CHATGPT_LINKS_KEY], [])
    assert.notEqual((await f.open()).tabId, first.tabId)
  } finally { f.restore() }
})

test('expired or replaced associations cannot be resurrected through an open tab binding', async () => {
  const f = fixture()
  try {
    const first = await f.open()
    await f.navigate(first.tabId, 'https://chatgpt.com/c/old-destination')
    const links = f.local[CHATGPT_LINKS_KEY] as ChatGptBranchLink[]
    links[0].lastUsedAt = Date.now() - BRANCH_LINK_TTL_MS
    const replacement = await f.open()
    assert.notEqual(replacement.tabId, first.tabId)
    await f.navigate(replacement.tabId, 'https://chatgpt.com/c/replacement')
    const next = await f.open('new-node')
    await f.navigate(next.tabId, 'https://chatgpt.com/c/latest')
    assert.notEqual((await f.open()).tabId, replacement.tabId, 'returning to an older source node creates a fresh association')
  } finally { f.restore() }
})

test('unknown latest-node identity always creates a new branch and never fills a redirect back to the source', async () => {
  const f = fixture()
  try {
    const message: ChatGptBranchMessage = { type: 'OPEN_CHATGPT_BRANCH', branchUrl: 'https://chatgpt.com/branch/source/selected',
      targetScope: 'chat', source: null, draft: { text: '> quote', sourceTurnId: 'selected', sourceUrl: f.tabs.get(1)!.url!,
        sourcePath: '/c/source', createdAt: Date.now() } }
    const one = await handleChatGptBranchMessage(message, f.sender()) as { tabId: number }
    await f.navigate(one.tabId, 'https://chatgpt.com/c/source')
    assert.equal(await f.pull(one.tabId), null)
    const two = await handleChatGptBranchMessage(message, f.sender()) as { tabId: number }
    assert.notEqual(one.tabId, two.tabId)
    assert.deepEqual(f.local[CHATGPT_LINKS_KEY], [])
  } finally { f.restore() }
})

test('simultaneous selections use one pending branch with independent tasks; failed navigation removes only its new tab', async () => {
  const f = fixture()
  try {
    const opened = await Promise.all([f.open(), f.open('latest', 'other')])
    assert.equal(opened[0].tabId, opened[1].tabId)
    assert.notEqual(opened[0].taskId, opened[1].taskId)
    assert.equal((f.session[CHATGPT_SESSION_KEY] as { tasks: ChatGptBranchTask[] }).tasks.length, 2)
    f.fail()
    await assert.rejects(f.open('new-node'), /navigation failed/)
    assert.equal(f.tabs.size, 2)
    assert.equal((f.session[CHATGPT_SESSION_KEY] as { tasks: ChatGptBranchTask[] }).tasks.length, 2)
  } finally { f.restore() }
})

test('invalid source/target and subframe requests cannot open or consume branch tasks', async () => {
  const f = fixture()
  try {
    const bad = { type: 'OPEN_CHATGPT_BRANCH', branchUrl: 'https://evil.example/branch/source/selected',
      targetScope: 'chat', source: null, draft: { sourceTurnId: 'selected', text: '> quote', sourceUrl: f.tabs.get(1)!.url! } } as ChatGptBranchMessage
    await assert.rejects(handleChatGptBranchMessage(bad, f.sender()), /无效/)
    await assert.rejects(handleChatGptBranchMessage({ type: 'PULL_CHATGPT_BRANCH_TASK', pageUrl: f.tabs.get(1)!.url! },
      { ...f.sender(), frameId: 3 }), /主页面/)
    assert.equal(f.tabs.size, 1)
  } finally { f.restore() }
})

test('association pruning keeps the most recent 500 and removes expired, temporary or cross-origin destinations', () => {
  const now = Date.now()
  const link = (n: number): ChatGptBranchLink => ({
    source: { conversationId: `source-${n}`, scope: 'chat', latestNodeId: 'node' }, targetScope: 'chat',
    targetUrl: `https://chatgpt.com/c/target-${n}`, createdAt: now - n, lastUsedAt: now - n
  })
  const items = Array.from({ length: 510 }, (_, n) => link(n))
  items.push({ ...link(1000), lastUsedAt: now - BRANCH_LINK_TTL_MS })
  items.push({ ...link(1001), targetUrl: 'https://chatgpt.com/c/local-chatgpt%3Atmp' })
  items.push({ ...link(1002), targetUrl: 'https://example.com/c/wrong' })
  const cleaned = pruneBranchLinks(items, now)
  assert.equal(cleaned.length, MAX_BRANCH_LINKS)
  assert.equal(cleaned.at(-1)?.source.conversationId, 'source-499')
  assert.equal(sameChatGptConversation('https://chatgpt.com/c/x', 'https://chatgpt.com/c/x?surface=work'), false)
})
