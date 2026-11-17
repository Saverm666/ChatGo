import assert from 'node:assert/strict'
import test from 'node:test'
import { currentChatGptFiber, type ChatGptFiber } from './chatgpt-react.ts'

test('keeps a mounted host without alternate when a cached page reuses its subtree', () => {
  const state: { current?: ChatGptFiber } = {}
  const previous: ChatGptFiber = { stateNode: state }
  const current: ChatGptFiber = { stateNode: state }
  previous.alternate = current
  current.alternate = previous
  const host: ChatGptFiber = { return: previous }
  previous.child = current.child = host
  state.current = current
  assert.equal(currentChatGptFiber(host), host)
})

test('selects shared live children rather than the unrelated alternate after a root commit', () => {
  const state: { current?: ChatGptFiber } = {}
  const previous: ChatGptFiber = { stateNode: state }
  const current: ChatGptFiber = { stateNode: state }
  previous.alternate = current
  current.alternate = previous
  const live: ChatGptFiber = { return: previous, memoizedProps: { selectedTextAttachments: ['new'] } }
  const obsolete: ChatGptFiber = { return: current, memoizedProps: { selectedTextAttachments: [] }, alternate: live }
  live.alternate = obsolete
  previous.child = current.child = live
  state.current = current
  assert.equal(currentChatGptFiber(live), live)
  assert.equal(currentChatGptFiber(obsolete), live)
})
