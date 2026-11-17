// ChatGPT 提问导航：优先读取原生完整轮次，官方目录出现时主动让位。
import type { SiteAdapter } from '@/main/types'
import { chatGptTranscript, onChatGptRouteChange, requestConversationModel } from '../sites/chatgpt-conversation'

interface PromptNode {
  turn: HTMLElement | null
  title: string
  key: string
}

const MIN_PROMPTS = 2
const MAX_TITLE_LENGTH = 60
const UPDATE_DELAY_MS = 150
const ROOT_CHECK_MS = 1000
// 跳转时给 ChatGPT 顶部悬浮标题栏留出的空间。
const JUMP_TOP_OFFSET_PX = 72
const HOST_ID = 'chatgo-conversation-navigator'

let adapter: SiteAdapter | null = null
let enabled = false
let observer: MutationObserver | null = null
let observedRoot: Element | null = null
let themeObserver: MutationObserver | null = null
let updateTimer: number | null = null
let rootTimer: number | null = null
let stopRouteWatch: (() => void) | null = null
let scrollFrame: number | null = null
let host: HTMLDivElement | null = null
let shadow: ShadowRoot | null = null
let prompts: PromptNode[] = []
let lastMounted: PromptNode[] = []
let renderedSignature = ''
let needsIndexUpdate = true
let route = ''
let generation = 0
let updateSequence = 0
let staleTurns = new WeakMap<Element, string>()
let nativeModel = false
let nativeNavigatorShown = false
let activeIndex = -1
let activeButtons: HTMLElement[][] = []

function isVisible(element: Element): boolean {
  const rect = element.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return false
  if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) return false
  const style = window.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0
}

function userMessageOf(turn: HTMLElement): HTMLElement {
  const userSelector = adapter?.selectors.userMessage
  const user = userSelector && (turn.matches(userSelector) ? turn : turn.querySelector<HTMLElement>(userSelector))
  return user || turn
}

function collectPrompts(): PromptNode[] {
  const turnSelector = adapter?.selectors.messageTurn
  const userSelector = adapter?.selectors.userMessage
  if (!turnSelector || !userSelector) return []

  const seen = new Set<Element>()
  const result: PromptNode[] = []
  const root = chatGptTranscript(document)
  if (!root) return []
  for (const element of root.querySelectorAll(turnSelector)) {
    if (!(element instanceof HTMLElement)) continue
    const user = element.matches(userSelector) ? element : element.querySelector(userSelector)
    if (!user || seen.has(user)) continue
    seen.add(user)

    // textContent 不触发布局计算；标题只用于展示与比对。
    const title = (user.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH)
    if (!title) continue
    const key = element.getAttribute('data-turn-key')
      ?? element.getAttribute('data-turn-id')
      ?? element.getAttribute('data-testid')
      ?? user.getAttribute('data-message-id')
      ?? String(result.length)
    if (staleTurns.get(element) === `${key}:${title}`) continue
    result.push({ turn: element, title, key })
  }
  return result
}

function hasNativeNavigator(): boolean {
  const selector = adapter?.selectors.nativeConversationNavigator
  nativeNavigatorShown = Boolean(selector && Array.from(document.querySelectorAll(selector)).some(isVisible))
  return nativeNavigatorShown
}

// 低频巡检：对话根节点替换、官方目录出现或消失都在这里发现，避免观察整个文档。
function inspectPage(): void {
  watchTranscript()
  const shown = nativeNavigatorShown
  if (hasNativeNavigator() !== shown) queueUpdate(true)
}

function createHost(): void {
  if (host?.isConnected) return
  removeHost()
  host = document.createElement('div')
  host.id = HOST_ID
  shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = `
    :host { all: initial; position: fixed; right: 16px; top: 50%; transform: translateY(-50%);
      z-index: 2147483000; width: 36px; color: #0d0d0d;
      --toc-surface: #fff; --toc-text: #0d0d0d; --toc-muted: #a6a6a6;
      --toc-hover: #666; --toc-row-hover: #f5f5f5;
      font: 14px/1.4 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
    :host([data-theme="dark"]) { color: #f4f4f4; --toc-surface: #353535;
      --toc-text: #f4f4f4; --toc-muted: #858585; --toc-hover: #c5c5c5;
      --toc-row-hover: #454545; }
    * { box-sizing: border-box; }
    .rail { display: flex; flex-direction: column; gap: 8px; align-items: center;
      max-height: 50lvh; overflow: auto; width: 36px; padding: 4px 0;
      background: transparent; scrollbar-width: none; }
    .rail::-webkit-scrollbar { display: none; }
    button { font: inherit; cursor: pointer; }
    .mark { display: block; flex: none; width: 18px; height: 2px; padding: 0;
      border: 0; border-radius: 999px; background: var(--toc-muted);
      transition: background-color 160ms ease; }
    .mark[data-active="true"] { background: var(--toc-text); }
    .mark:hover, .mark:focus-visible { background: var(--toc-hover); outline: none; }
    .panel { position: absolute; right: 0; top: 50%; transform: translate(4px, -50%);
      width: min(340px, calc(100vw - 32px)); max-height: 50lvh;
      overflow: auto; padding: 6px; border-radius: 16px;
      background: var(--toc-surface); box-shadow: 0 10px 30px #0000002b, 0 1px 3px #00000014;
      opacity: 0; visibility: hidden; pointer-events: none;
      transition: opacity 160ms ease, transform 160ms ease, visibility 160ms; }
    :host(:hover) .panel, :host(:focus-within) .panel { opacity: 1; visibility: visible;
      pointer-events: auto; transform: translate(0, -50%); }
    .item { display: block; width: 100%; padding: 7px 10px;
      border: 0; border-radius: 8px; background: transparent; color: var(--toc-text);
      text-align: left; }
    .item:hover, .item:focus-visible { background: var(--toc-row-hover); outline: none; }
    .item[data-active="true"] { font-weight: 600; }
    .item-text { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    @media (prefers-reduced-motion: reduce) { .panel, .mark { transition: none; } }
  `
  shadow.append(style)
  ;(document.body ?? document.documentElement).append(host)
  syncTheme()
}

function syncTheme(): void {
  if (!host) return
  const root = document.documentElement
  const explicitTheme = root.getAttribute('data-theme') ?? root.getAttribute('data-color-mode')
  const dark = explicitTheme === 'dark' || root.classList.contains('dark')
    || (explicitTheme == null && window.matchMedia('(prefers-color-scheme: dark)').matches)
  host.dataset.theme = dark ? 'dark' : 'light'
}

function removeHost(): void {
  host?.remove()
  host = null
  shadow = null
  renderedSignature = ''
  activeIndex = -1
  activeButtons = []
}

// 把用户提问顶部对齐到滚动容器可视区顶部（扣掉悬浮标题栏）。
function scrollToPrompt(turn: HTMLElement): void {
  const target = userMessageOf(turn)
  const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
  const scroller = findScroller(target)
  const top = target.getBoundingClientRect().top
  if (scroller) {
    const offset = top - scroller.getBoundingClientRect().top - JUMP_TOP_OFFSET_PX
    scroller.scrollTo({ top: scroller.scrollTop + offset, behavior })
  } else {
    window.scrollTo({ top: window.scrollY + top - JUMP_TOP_OFFSET_PX, behavior })
  }
}

async function jumpTo(index: number): Promise<void> {
  if (checkRoute()) return
  const item = prompts[index]
  if (!item) return
  const page = route
  if (nativeModel) {
    const result = await requestConversationModel(item.key)
    if (route !== page || location.href !== page) return
    if (result.jumped) { setActive(index); return }
  }
  const turn = collectPrompts().find(candidate => candidate.key === item.key)?.turn
  if (!turn?.isConnected) return
  scrollToPrompt(turn)
  setActive(index)
}

function render(items: PromptNode[]): void {
  createHost()
  if (!shadow) return
  const signature = items.map((item) => `${item.key}:${item.title}`).join('\n')
  if (signature === renderedSignature) return
  renderedSignature = signature
  activeIndex = -1
  activeButtons = []
  shadow.querySelectorAll('.rail, .panel').forEach((element) => element.remove())

  const rail = document.createElement('div')
  rail.className = 'rail'
  rail.setAttribute('aria-label', 'ChatGo 对话节点导航')
  const panel = document.createElement('nav')
  panel.className = 'panel'
  panel.setAttribute('aria-label', 'ChatGo 对话提问')
  items.forEach((item, index) => {
    const mark = document.createElement('button')
    mark.type = 'button'
    mark.className = 'mark'
    mark.title = item.title
    mark.setAttribute('aria-label', `跳转到第 ${index + 1} 条提问：${item.title}`)
    mark.dataset.index = String(index)
    mark.dataset.active = 'false'
    mark.addEventListener('click', () => jumpTo(index))
    rail.append(mark)

    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'item'
    button.dataset.index = String(index)
    button.dataset.active = 'false'
    button.title = item.title
    const label = document.createElement('span')
    label.className = 'item-text'
    label.textContent = item.title
    button.append(label)
    button.addEventListener('click', () => jumpTo(index))
    panel.append(button)
    activeButtons.push([mark, button])
  })
  shadow.append(rail, panel)
}

function setActive(index: number): void {
  if (index === activeIndex) return
  activeButtons[activeIndex]?.forEach((element) => { element.dataset.active = 'false' })
  activeButtons[index]?.forEach((element) => { element.dataset.active = 'true' })
  activeIndex = index
}

function updateActive(): void {
  scrollFrame = null
  if (!host || prompts.length === 0) return
  if (checkRoute()) return
  const firstIndex = prompts.findIndex(item => item.turn?.isConnected)
  if (firstIndex < 0) return
  const scroller = findScroller(prompts[firstIndex].turn!)
  const rect = scroller?.getBoundingClientRect()
  const reference = rect ? rect.top + Math.min(rect.height * 0.35, 240) : window.innerHeight * 0.35
  // 虚拟列表顶部之前的轮次未挂载：视口在首个已挂载轮次之上时，归属上一条。
  let active = Math.max(0, firstIndex - 1)
  for (let index = firstIndex; index < prompts.length; index++) {
    const turn = prompts[index].turn
    if (!turn?.isConnected) continue
    if (turn.getBoundingClientRect().top > reference) break
    active = index
  }
  setActive(active)
}

function findScroller(element: Element): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = window.getComputedStyle(parent)
    if (/(auto|scroll|overlay)/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight + 1) {
      return parent
    }
  }
  return null
}

function scheduleActive(): void {
  if (scrollFrame !== null) return
  scrollFrame = window.requestAnimationFrame(updateActive)
}

async function update(): Promise<void> {
  updateTimer = null
  if (!enabled || adapter?.id !== 'chatgpt') return
  checkRoute()
  watchTranscript()
  if (!needsIndexUpdate) {
    scheduleActive()
    return
  }
  needsIndexUpdate = false
  const sequence = ++updateSequence
  const currentGeneration = generation
  const page = route
  const result = await requestConversationModel()
  if (!enabled || sequence !== updateSequence || currentGeneration !== generation || location.href !== page) return
  const mounted = collectPrompts()
  lastMounted = mounted
  nativeModel = Boolean(result.snapshot)
  const items: PromptNode[] = result.snapshot
    ? result.snapshot.prompts.map(item => ({ ...item, turn: mounted.find(node => node.key === item.key)?.turn ?? null }))
    : mounted
  if (items.length < MIN_PROMPTS || hasNativeNavigator()) {
    prompts = []
    removeHost()
    return
  }
  prompts = items
  render(items)
  syncTheme()
  scheduleActive()
}

function queueUpdate(reindex: boolean): void {
  needsIndexUpdate ||= reindex
  if (updateTimer !== null) return
  updateTimer = window.setTimeout(update, UPDATE_DELAY_MS)
}

function checkRoute(): boolean {
  if (route === location.href) return false
  route = location.href
  generation++
  for (const item of [...lastMounted, ...prompts]) if (item.turn) staleTurns.set(item.turn, `${item.key}:${item.title}`)
  lastMounted = []
  prompts = []
  nativeModel = false
  needsIndexUpdate = true
  removeHost()
  return true
}

function scheduleUpdate(): void {
  checkRoute()
  queueUpdate(true)
}

// 只有轮次被增删（新提问、虚拟列表换行、切换编辑分支）才需要重建索引；
// 回复正文的流式更新只影响位置。
function handleMutations(records: MutationRecord[]): void {
  const turnSelector = adapter?.selectors.messageTurn
  const userSelector = adapter?.selectors.userMessage
  if (!turnSelector || !userSelector) { scheduleUpdate(); return }
  const relevant = `${turnSelector}, ${userSelector}`
  const touchesTurns = records.some(record => {
    const target = record.target instanceof Element ? record.target : record.target.parentElement
    // 提问被编辑或切换版本时标题会变。
    if (target?.closest(userSelector)) return true
    return [...record.addedNodes, ...record.removedNodes].some(node =>
      node instanceof Element && (node.matches(relevant) || node.querySelector(relevant) !== null))
  })
  queueUpdate(touchesTurns)
}

// 观察范围收窄到当前对话根节点；根节点被替换（切换会话、外壳换页）时重新挂载。
function watchTranscript(): void {
  const root = chatGptTranscript(document)
  if (root === observedRoot && root?.isConnected) return
  observer?.disconnect()
  observedRoot = root
  if (!root) return
  observer ??= new MutationObserver(handleMutations)
  observer.observe(root, { childList: true, subtree: true })
  queueUpdate(true)
}

export const conversationNavigator = {
  enable(siteAdapter: SiteAdapter): void {
    adapter = siteAdapter
    if (enabled) {
      scheduleUpdate()
      return
    }
    enabled = true
    route = location.href
    generation++
    stopRouteWatch = onChatGptRouteChange(scheduleUpdate)
    rootTimer = window.setInterval(inspectPage, ROOT_CHECK_MS)
    themeObserver = new MutationObserver(syncTheme)
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-color-mode']
    })
    window.addEventListener('scroll', scheduleActive, { capture: true, passive: true })
    window.addEventListener('resize', scheduleActive, { passive: true })
    watchTranscript()
    scheduleUpdate()
  },
  disable(): void {
    if (!enabled) return
    enabled = false
    generation++
    stopRouteWatch?.()
    stopRouteWatch = null
    if (rootTimer !== null) window.clearInterval(rootTimer)
    rootTimer = null
    staleTurns = new WeakMap()
    adapter = null
    observer?.disconnect()
    observer = null
    observedRoot = null
    themeObserver?.disconnect()
    themeObserver = null
    window.removeEventListener('scroll', scheduleActive, { capture: true })
    window.removeEventListener('resize', scheduleActive)
    if (updateTimer !== null) window.clearTimeout(updateTimer)
    if (scrollFrame !== null) window.cancelAnimationFrame(scrollFrame)
    updateTimer = null
    scrollFrame = null
    prompts = []
    lastMounted = []
    needsIndexUpdate = true
    removeHost()
  }
}
