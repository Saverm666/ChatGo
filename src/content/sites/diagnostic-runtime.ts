// This function is serialized for CDP Runtime.evaluate. Keep every helper inside
// it: no imports, extension globals, hook invocation or arbitrary getter calls.
export function collectDiagnosticRuntime() {
  const seen = new WeakSet<object>()
  function describe(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'function') return { function: Function.prototype.toString.call(value) }
      if (typeof value === 'symbol') return { symbol: String(value) }
      if (typeof value === 'undefined') return { missing: 'undefined' }
      if (typeof value === 'bigint') return { bigint: String(value) }
      return value
    }
    if (seen.has(value)) return { reference: 'already described' }
    seen.add(value)
    if (value instanceof Element) return { element: value.tagName, attributes: Object.fromEntries(value.getAttributeNames().map(key => [key, value.getAttribute(key)])) }
    const properties = Object.getOwnPropertyDescriptors(value)
    if (depth >= 5) return { notExpanded: 'depth limit', ownKeys: Object.keys(properties) }
    return Object.fromEntries(Object.entries(properties).map(([key, property]) => [key,
      'value' in property ? describe(property.value, depth + 1) : { notExpanded: 'accessor not invoked' }]))
  }
  const anchors = Array.from(document.querySelectorAll('main, [data-conversation-transcript], [data-turn-key], #prompt-textarea, [data-composer-markdown]'))
  const rows: unknown[] = []
  const visited = new WeakSet<object>()
  for (const element of anchors) {
    const property = Object.keys(element).find(key => key.startsWith('__reactFiber$'))
    let fiber = property ? (element as unknown as Record<string, unknown>)[property] as Record<string, unknown> | undefined : undefined
    for (let count = 0; fiber && count < 80; count++, fiber = fiber.return as typeof fiber) {
      if (visited.has(fiber)) break
      visited.add(fiber)
      const props = fiber.memoizedProps
      if (!props || typeof props !== 'object') continue
      const fields = Object.entries(Object.getOwnPropertyDescriptors(props)).filter(([key]) =>
        /conversation|turn|message|virtual|scroll|item|range|overscan|offset|index|size/i.test(key))
      if (!fields.length) continue
      rows.push({ key: fiber.key, fields: Object.fromEntries(fields.map(([key, descriptor]) =>
        [key, 'value' in descriptor ? describe(descriptor.value) : { notExpanded: 'accessor not invoked' }])) })
    }
  }
  return { url: location.href, capturedAt: Date.now(), reactAncestors: rows,
    coverage: '只读当前 React 祖先上的会话和虚拟列表相关属性；循环、访问器及深层对象明确标记，不调用站点业务函数。' }
}
