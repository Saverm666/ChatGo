import assert from 'node:assert/strict'
import test from 'node:test'
import { findChatGptTranscriptRoot } from './chatgpt-transcript.ts'
import { findMainWorldTranscriptRoot, readConversationRuntime } from './chatgpt-conversation-runtime.ts'
import type { ChatGptFiber } from './chatgpt-react.ts'

// 结构取自 2026-11-17 诊断包：地址为服务器 ID，对话根节点与 React props 仍为本地 ID。
const SERVER_ID = '6afc0f84-3ab4-83ea-b236-da590df34a55'
const LOCAL_ID = 'local-chatgpt:c9163416-6626-45eb-b2af-240cde704929'

interface FakeRoot {
  id: string
  visible?: boolean
  inactivePage?: boolean
  fiber?: ChatGptFiber
}

function element(root: FakeRoot) {
  const node: Record<string, unknown> = {
    getAttribute: (name: string) => name === 'data-chatgpt-conversation-selection-target' ? root.id : null,
    getClientRects: () => ({ length: root.visible === false ? 0 : 1 }),
    closest: (selector: string) => selector.includes('active-page="false"') && root.inactivePage ? {} : null
  }
  if (root.fiber) node.__reactFiber$test = root.fiber
  return node as unknown as Element
}

function page(...roots: FakeRoot[]) {
  const elements = roots.map(element)
  return { document: { querySelectorAll: () => elements } as unknown as Document, elements }
}

test('prefers the root whose id equals the address', () => {
  const { document, elements } = page({ id: 'other' }, { id: SERVER_ID })
  assert.equal(findChatGptTranscriptRoot(document, SERVER_ID), elements[1])
})

test('accepts the only visible local-id root after the address switched to the server id', () => {
  const { document, elements } = page({ id: 'cached', visible: false }, { id: LOCAL_ID })
  assert.equal(findChatGptTranscriptRoot(document, SERVER_ID), elements[1])
})

test('never guesses between several local roots or picks a cached inactive page', () => {
  assert.equal(findChatGptTranscriptRoot(page({ id: LOCAL_ID }, { id: 'local-chatgpt:other' }).document, SERVER_ID), null)
  assert.equal(findChatGptTranscriptRoot(page({ id: LOCAL_ID, inactivePage: true }).document, SERVER_ID), null)
  assert.equal(findChatGptTranscriptRoot(page({ id: 'another-server-id' }).document, SERVER_ID), null)
})

test('MAIN world copy of the root finder matches the isolated-world implementation', () => {
  const cases: FakeRoot[][] = [
    [{ id: 'other' }, { id: SERVER_ID }],
    [{ id: 'cached', visible: false }, { id: LOCAL_ID }],
    [{ id: LOCAL_ID }, { id: 'local-chatgpt:other' }],
    [{ id: LOCAL_ID, inactivePage: true }],
    [{ id: 'another-server-id' }],
    [{ id: SERVER_ID, inactivePage: true }, { id: LOCAL_ID }]
  ]
  for (const roots of cases) {
    const { document } = page(...roots)
    assert.equal(findMainWorldTranscriptRoot(document, SERVER_ID), findChatGptTranscriptRoot(document, SERVER_ID))
  }
})

function transcriptFiber(mappedId: string | null): ChatGptFiber {
  const outer: ChatGptFiber = { key: LOCAL_ID, memoizedProps: mappedId ? { conversationId: mappedId } : {} }
  const scrollToKey = async () => undefined
  const list: ChatGptFiber = {
    return: outer,
    memoizedProps: {
      conversationId: LOCAL_ID,
      turnListApi: { scrollToKey },
      entries: [
        { turnKey: 't1', turn: { items: [{ type: 'user-message', message: '第一个问题' }], messageIds: ['u1', 'a1'] } },
        { turnKey: 't2', turn: { items: [{ type: 'user-message', message: '第二个问题' }], messageIds: ['u2', 'a2'] } }
      ]
    }
  }
  return { return: list }
}

test('reads the native model of a session-created conversation through its local id', () => {
  const { document } = page({ id: LOCAL_ID, fiber: transcriptFiber(SERVER_ID) })
  const result = readConversationRuntime(document, SERVER_ID)
  assert.ok(!('failure' in result))
  assert.deepEqual(result.snapshot, {
    conversationId: SERVER_ID,
    prompts: [{ key: 't1', title: '第一个问题' }, { key: 't2', title: '第二个问题' }],
    latestNodeId: 'a2'
  })
})

test('rejects a local root that React does not map to the current address', () => {
  const { document } = page({ id: LOCAL_ID, fiber: transcriptFiber('some-other-conversation') })
  assert.deepEqual(readConversationRuntime(document, SERVER_ID), { failure: 'foreign-root' })
})

test('jumps to the user prompt with top alignment', async () => {
  const calls: unknown[][] = []
  const fiber = transcriptFiber(SERVER_ID)
  ;(fiber.return!.memoizedProps!.turnListApi as { scrollToKey: unknown }).scrollToKey =
    async (...args: unknown[]) => { calls.push(args) }
  const result = readConversationRuntime(page({ id: LOCAL_ID, fiber }).document, SERVER_ID)
  assert.ok(!('failure' in result))
  await result.scrollTo('t2')
  const [key, target, options] = calls[0] as [string, (turn: unknown) => unknown, unknown]
  assert.equal(key, 't2')
  assert.deepEqual(options, { align: 'top' })
  const prompt = {}
  assert.equal(target({ querySelector: () => prompt }), prompt)
})
