import type { ChatGptBranchLink, ChatGptBranchScope, ChatGptBranchSource } from './types.ts'

export const BRANCH_LINK_TTL_MS = 90 * 24 * 60 * 60 * 1000
export const MAX_BRANCH_LINKS = 500

export function chatGptScope(url: string): ChatGptBranchScope {
  const parsed = new URL(url)
  return parsed.searchParams.get('surface')?.toLowerCase() === 'work' ||
    /(^|\/)work(\/|$)/i.test(parsed.pathname) ? 'work' : 'chat'
}

export function chatGptConversation(url: string): { id: string; scope: ChatGptBranchScope; temporary: boolean } | null {
  try {
    const parsed = new URL(url)
    if (parsed.origin !== 'https://chatgpt.com') return null
    const encoded = parsed.pathname.match(/(?:^|\/)c\/([^/]+)\/?$/)?.[1]
    if (!encoded) return null
    let id = decodeURIComponent(encoded)
    if (id.includes('%')) id = decodeURIComponent(id)
    return { id, scope: chatGptScope(url), temporary: id.startsWith('local-chatgpt:') }
  } catch { return null }
}

export function sameChatGptConversation(left: string, right: string): boolean {
  const a = chatGptConversation(left), b = chatGptConversation(right)
  return Boolean(a && b && a.id === b.id && a.scope === b.scope)
}

export function branchLinkKey(source: ChatGptBranchSource, targetScope: ChatGptBranchScope): string {
  return JSON.stringify([source.conversationId, source.scope, targetScope])
}

// 只保留元数据；不把无效、临时会话地址或过期条目带入持久关联。
export function pruneBranchLinks(links: ChatGptBranchLink[], now = Date.now()): ChatGptBranchLink[] {
  const unique = new Map<string, ChatGptBranchLink>()
  for (const link of links.slice().sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
    const target = chatGptConversation(link.targetUrl)
    if (!link.source?.conversationId || !link.source.latestNodeId ||
      !['chat', 'work'].includes(link.source.scope) || !['chat', 'work'].includes(link.targetScope) ||
      !Number.isFinite(link.createdAt) || !Number.isFinite(link.lastUsedAt) ||
      now - link.lastUsedAt >= BRANCH_LINK_TTL_MS || !target || target.temporary ||
      target.scope !== link.targetScope || target.id === link.source.conversationId) continue
    const key = branchLinkKey(link.source, link.targetScope)
    if (!unique.has(key)) unique.set(key, link)
    if (unique.size === MAX_BRANCH_LINKS) break
  }
  return [...unique.values()]
}
