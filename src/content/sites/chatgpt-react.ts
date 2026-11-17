// MAIN world only. React can reuse a child subtree while committing the other
// root buffer: a DOM fiber's return chain alone does not identify live props.
export interface ChatGptFiber {
  key?: string | null
  return?: ChatGptFiber
  child?: ChatGptFiber
  sibling?: ChatGptFiber
  alternate?: ChatGptFiber
  stateNode?: { current?: ChatGptFiber }
  memoizedProps?: Record<string, unknown>
  memoizedState?: { memoizedState?: unknown; next?: ChatGptFiber['memoizedState'] }
}

export function currentChatGptFiber(fiber: ChatGptFiber | undefined): ChatGptFiber | undefined {
  if (!fiber) return undefined
  const alternate = fiber.alternate
  // Mounted host nodes frequently have no alternate after a parent bailout.
  // Their shared return chain may still reach the previous root buffer.
  if (!alternate) return fiber
  let a = fiber, b = alternate
  for (let depth = 0; depth < 150; depth++) {
    const parentA = a.return
    if (!parentA) return a.stateNode?.current === a ? fiber : a.stateNode?.current ? alternate : fiber
    const parentB = parentA.alternate
    if (!parentB) {
      if (parentA.return) { a = b = parentA.return; continue }
      return parentA.stateNode?.current && parentA.stateNode.current !== parentA ? alternate : fiber
    }
    if (parentA.child === parentB.child && parentA.child) {
      for (let child: ChatGptFiber | undefined = parentA.child, count = 0; child && count < 20000; child = child.sibling, count++) {
        if (child === a) return fiber
        if (child === b) return alternate
      }
      return undefined
    }
    if (a.return !== b.return) { a = parentA; b = parentB; continue }
    let found = false
    for (const parent of [parentA, parentB]) {
      for (let child = parent.child, count = 0; child && count < 20000; child = child.sibling, count++) {
        if (child === a) { a = parent; b = parent === parentA ? parentB : parentA; found = true; break }
        if (child === b) { b = parent; a = parent === parentA ? parentB : parentA; found = true; break }
      }
      if (found) break
    }
    if (!found) return undefined
  }
  return undefined
}
