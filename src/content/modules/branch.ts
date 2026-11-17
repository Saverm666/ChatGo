// 分支提问模块：选区转引用 Markdown → 使用站点原生分支 → 在分支输入框回填

import type { BranchPromptDraft, SiteAdapter } from '@/main/types'
import { readSettings } from '@/main/storage'
import { isGeminiBranchDestination } from '@/main/gemini-route'
import { sendRuntimeMessage } from '@/main/messaging'
import {
  listSelectorAlternatives,
  waitForValue
} from '@/main/utils'
import { markdownCopy } from './markdown-copy'
import { formatBranchQuotedMarkdown } from './branch-quote'
import { attachChatGptNativeQuote } from './chatgpt-native-quote'
import { calculateBranchButtonPosition } from './branch-position'
import {
  buildChatGptBranchUrl,
  type ChatGptBranchScope,
  getChatGptBranchScopeFromUrl,
  isLocalChatGptConversationUrl
} from './chatgpt-branch-route'
import { requestGeminiBranch } from './gemini-native-branch'
import { isChatGptBranchSourceStable } from '../sites/chatgpt'
import { hasVirtualChatGptTranscript, requestConversationModel } from '../sites/chatgpt-conversation'
import { chatGptConversation } from '../../main/chatgpt-branch'
import { findGeminiBranchSource } from '../sites/gemini'
import { beginBranchDiagnostic, markBranchDiagnostic } from './branch-diagnostics'
import { consumeChatGptBranchTasks, startChatGptBranchConsumer, stopChatGptBranchConsumer } from './chatgpt-branch-consumer'

const BRANCH_BUTTON_IDLE_LABEL = '分支提问'
const CHAT_BRANCH_LABEL = '对话分支'
const WORK_BRANCH_LABEL = '工作分支'
const BRANCH_BUTTON_LOADING_LABEL = '分支中…'
const BRANCH_BUTTON_ERROR_LABEL = '重试分支'
const SELECTION_IDLE_DELAY_MS = 300
const NATIVE_TOOLBAR_RETRY_DELAY_MS = 32
const NATIVE_TOOLBAR_MAX_RETRIES = 12
const NATIVE_ASK_ACTION_PATTERN = /^(?:向\s*ChatGPT\s*提问|询问\s*ChatGPT|Ask\s+ChatGPT)$/i
const NATIVE_WRITE_ACTION_PATTERN = /^(?:开始写作|Start\s+writing)$/i

interface SelectionSnapshot {
  markdown: string
  text: string
  rect: DOMRect
  backward: boolean
  messageId: string | null
  turn: HTMLElement | null
}

let enabled = false
let adapter: SiteAdapter | null = null
let root: HTMLDivElement | null = null
let button: HTMLButtonElement | null = null
let workButton: HTMLButtonElement | null = null
let activeActionButton: HTMLButtonElement | null = null
let activeSelection: SelectionSnapshot | null = null
let selectionRefreshTimer: number | null = null
let selectionRefreshFrame: number | null = null
let actionInFlight = false
let consumeInFlight = false
let consumeController: AbortController | null = null
let geminiBranchController: AbortController | null = null
let errorResetTimer: number | null = null
let mouseSelectionInProgress = false
let mouseSelectionChanged = false
let nativeToolbarRetryTimer: number | null = null
let nativeToolbarRetryCount = 0
let nativeToolbarPreparing = false

function getBoundaryRect(node: Node | null, offset: number): DOMRect | null {
  if (!node) return null
  const boundary = document.createRange()
  try {
    boundary.setStart(node, offset)
    boundary.collapse(true)
    const rects = Array.from(boundary.getClientRects()).filter((rect) => rect.height > 0)
    if (rects.length > 0) return rects[0]
    const fallback = boundary.getBoundingClientRect()
    return fallback.height > 0 ? fallback : null
  } catch {
    return null
  } finally {
    boundary.detach()
  }
}

function getRangeDisplayRect(selection: Selection, range: Range): DOMRect | null {
  const focusRect = getBoundaryRect(selection.focusNode, selection.focusOffset)
  if (focusRect) return focusRect
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0)
  if (rects.length > 0) return rects[rects.length - 1]
  const fallback = range.getBoundingClientRect()
  return fallback.width > 0 || fallback.height > 0 ? fallback : null
}

function isBackwardSelection(selection: Selection): boolean {
  if (!selection.anchorNode || !selection.focusNode) return false
  if (
    selection.anchorNode === selection.focusNode &&
    selection.anchorOffset === selection.focusOffset
  ) {
    return false
  }
  const directionRange = document.createRange()
  try {
    directionRange.setStart(selection.anchorNode, selection.anchorOffset)
    directionRange.setEnd(selection.focusNode, selection.focusOffset)
    return directionRange.collapsed
  } catch {
    return false
  } finally {
    directionRange.detach()
  }
}

function ensureUi(): void {
  if (root || !document.body) return
  root = document.createElement('div')
  root.className = 'chatgo-branch-root'
  root.hidden = true
  button = document.createElement('button')
  button.type = 'button'
  button.className = 'chatgo-branch-button'
  button.textContent = adapter?.id === 'chatgpt' ? CHAT_BRANCH_LABEL : BRANCH_BUTTON_IDLE_LABEL
  button.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    e.stopPropagation()
  })
  button.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    openSelectionInBranch(adapter?.id === 'chatgpt' ? 'chat' : undefined)
      .catch((error) => console.error('[ChatGo] 打开分支失败。', error))
  })
  root.appendChild(button)
  if (adapter?.id === 'chatgpt') {
    workButton = document.createElement('button')
    workButton.type = 'button'
    workButton.className = 'chatgo-branch-button'
    workButton.textContent = WORK_BRANCH_LABEL
    workButton.addEventListener('pointerdown', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    workButton.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      openSelectionInBranch('work').catch((error) => console.error('[ChatGo] 打开分支失败。', error))
    })
    root.appendChild(workButton)
  }
  ;(document.body ?? document.documentElement).appendChild(root)
  injectStyles()
}

function injectStyles(target: Document | ShadowRoot = document): void {
  if (target.querySelector('#chatgo-branch-styles')) return
  const style = document.createElement('style')
  style.id = 'chatgo-branch-styles'
  style.textContent = `
    .chatgo-branch-root { position: fixed; z-index: 2147483646; display: flex; gap: 6px; width: max-content; }
    .chatgo-branch-root[hidden] { display: none !important; }
    .chatgo-branch-root:not([data-embedded="true"]) .chatgo-branch-button {
      padding: 6px 12px; border-radius: 999px; border: 1px solid #0A0A0A;
      background: #FFFFFF; color: #0A0A0A; font-size: 13px; font-family: system-ui, sans-serif;
      white-space: nowrap; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,0.15);
      transition: border-color 0.15s, color 0.15s;
    }
    .chatgo-branch-root:not([data-embedded="true"]) .chatgo-branch-button:hover {
      border-color: #3B82F6; color: #3B82F6;
    }
    .chatgo-branch-root:not([data-embedded="true"]) .chatgo-branch-button:disabled {
      opacity: 0.6; cursor: wait;
    }
    .chatgo-branch-root:not([data-embedded="true"])[data-state="error"] .chatgo-branch-button {
      border-color: #dc2626; color: #dc2626;
    }
    .chatgo-branch-root[data-embedded="true"] {
      position: static; z-index: auto; display: contents;
    }
    .chatgo-branch-root[data-embedded="true"] .chatgo-branch-button {
      background: var(--chatgo-native-toolbar-bg, #FFFFFF);
      color: inherit; white-space: nowrap; position: relative;
    }
    .chatgo-branch-root[data-embedded="true"] .chatgo-branch-button::before {
      content: "";
      position: absolute;
      inset-block: 5px;
      inset-inline-start: 0;
      width: 1px;
      background: color-mix(in srgb, currentColor 16%, transparent);
      pointer-events: none;
    }
    .chatgo-branch-root[data-embedded="true"] .chatgo-branch-button:hover {
      background: color-mix(
        in srgb,
        var(--chatgo-native-toolbar-bg, #FFFFFF) 93%,
        currentColor
      );
      color: inherit;
    }
    .chatgo-branch-root[data-embedded="true"] .chatgo-branch-button:disabled {
      opacity: 1; cursor: default;
    }
  `
  if (target instanceof Document) {
    ;(target.head ?? target.documentElement).appendChild(style)
  } else {
    target.appendChild(style)
  }
}

function setButtonState(state: string, label: string): void {
  ensureUi()
  if (!root || !button) return
  root.dataset.state = state
  ;(activeActionButton ?? button).textContent = label
  button.disabled = state === 'loading'
  if (workButton) workButton.disabled = state === 'loading'
}

function resetButtonState(): void {
  if (!root || !button) return
  delete root.dataset.state
  button.textContent = adapter?.id === 'chatgpt' ? CHAT_BRANCH_LABEL : BRANCH_BUTTON_IDLE_LABEL
  button.removeAttribute('title')
  button.disabled = false
  if (workButton) {
    workButton.textContent = WORK_BRANCH_LABEL
    workButton.removeAttribute('title')
    workButton.disabled = false
  }
  activeActionButton = null
}

function hideUi(): void {
  cachedNativeToolbar = null
  activeSelection = null
  nativeToolbarPreparing = false
  if (nativeToolbarRetryTimer) {
    window.clearTimeout(nativeToolbarRetryTimer)
    nativeToolbarRetryTimer = null
  }
  nativeToolbarRetryCount = 0
  if (errorResetTimer) {
    window.clearTimeout(errorResetTimer)
    errorResetTimer = null
  }
  if (!root) return
  if (root.hidden && !root.dataset.state) return
  resetButtonState()
  root.hidden = true
}

function hasExpandedSelection(): boolean {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false
  return Boolean(selection.toString().replace(/\u00a0/g, ' ').trim())
}

function closestElement(node: Node | null): Element | null {
  if (node instanceof Element) return node
  return node?.parentElement ?? null
}

function findSelectionTurn(range: Range): HTMLElement | null {
  const selector = adapter?.selectors.messageTurn
  if (!selector) return null
  for (const node of [range.commonAncestorContainer, range.endContainer, range.startContainer]) {
    const turn = closestElement(node)?.closest(selector)
    if (turn instanceof HTMLElement) return turn
  }
  return null
}

function findSelectionMessageId(
  selection: Selection,
  range: Range,
  turn: HTMLElement | null
): string | null {
  // 登录后的新版消息 id 在助手消息容器上，外层 data-turn-key 是用户消息 id。
  for (const node of [selection.focusNode, range.commonAncestorContainer, range.endContainer, range.startContainer]) {
    const message = closestElement(node)?.closest('[data-chatgpt-selection-message-id]')
    if (!(message instanceof HTMLElement) || (turn && !turn.contains(message))) continue
    const messageId = message.dataset.chatgptSelectionMessageId?.trim()
    if (messageId) return messageId
  }
  for (const node of [
    selection.focusNode,
    range.commonAncestorContainer,
    range.endContainer,
    range.startContainer
  ]) {
    const message = closestElement(node)?.closest('[data-message-id]')
    if (!(message instanceof HTMLElement) || (turn && !turn.contains(message))) continue
    const messageId = message.dataset.messageId?.trim()
    if (messageId) return messageId
  }
  // 登录态新版会话页（data-turn-key 形态）：用户消息行没有独立 id 属性，
  // data-turn-key 本身就是该轮用户消息 id（助手消息 id 见上面的 selection-message-id）。
  const turnKey = turn?.dataset.turnKey?.trim()
  if (turnKey) return turnKey
  // ChatGPT 新版外壳（octane）把消息 id 直接放在消息行（li[data-message-role]）的 id 上。
  if (turn?.id?.trim()) return turn.id.trim()
  for (const node of [range.commonAncestorContainer, range.startContainer, range.endContainer]) {
    const row = closestElement(node)?.closest('[data-message-role]')
    if (!(row instanceof HTMLElement)) continue
    if (turn && !turn.contains(row)) continue
    if (row.id.trim()) return row.id.trim()
  }
  return null
}

function getSelectionSnapshot(): SelectionSnapshot | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const text = selection.toString().replace(/\u00a0/g, ' ').trim()
  if (!text) return null
  const range = selection.getRangeAt(0)
  const rect = getRangeDisplayRect(selection, range)
  if (!rect) return null
  // 排除在输入框内的选区
  const container = range.commonAncestorContainer
  const el = container instanceof Element ? container : container.parentElement
  if (el?.closest("input, textarea, [contenteditable='true']")) return null
  const markdown = markdownCopy.getSelectionMarkdown() || text
  const turn = findSelectionTurn(range)
  return {
    markdown,
    text,
    rect,
    backward: isBackwardSelection(selection),
    messageId: findSelectionMessageId(selection, range, turn),
    turn
  }
}

function getSelectionGeometry(): Pick<SelectionSnapshot, 'rect' | 'backward'> | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const rect = getRangeDisplayRect(selection, range)
  if (!rect) return null
  return { rect, backward: isBackwardSelection(selection) }
}

function matchesActionLabel(element: HTMLElement, pattern: RegExp): boolean {
  return [
    element.textContent ?? '',
    element.getAttribute('aria-label') ?? '',
    element.getAttribute('title') ?? ''
  ].some((label) => pattern.test(label.replace(/\s+/g, ' ').trim()))
}

interface NativeSelectionToolbar {
  element: HTMLElement
  referenceAction: HTMLElement
  insertionAnchor: HTMLElement
}

let cachedNativeToolbar: NativeSelectionToolbar | null = null
let cachedNativeToolbarUrl = ''

function findNativeSelectionToolbarInRoot(
  searchRoot: ParentNode
): NativeSelectionToolbar | null {
  const actions = Array.from(searchRoot.querySelectorAll<HTMLElement>('button, [role="button"]'))
  const askAction = actions.find((action) =>
    matchesActionLabel(action, NATIVE_ASK_ACTION_PATTERN) && isVisibleElement(action)
  )
  const writeAction = actions.find((action) =>
    matchesActionLabel(action, NATIVE_WRITE_ACTION_PATTERN) && isVisibleElement(action)
  )
  if (!askAction) return null

  const askParent = askAction.parentElement
  if (!askParent) return null
  let commonParent: HTMLElement | null = askParent
  while (writeAction && commonParent && !commonParent.contains(writeAction)) {
    commonParent = commonParent.parentElement
  }
  if (!commonParent || commonParent.getBoundingClientRect().width > 600) {
    commonParent = askParent
  }
  const rect = commonParent.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0 || rect.width > 600 || rect.height > 80) return null
  let insertionAnchor = askAction
  while (insertionAnchor.parentElement !== commonParent) {
    const parent = insertionAnchor.parentElement
    if (!parent) return null
    insertionAnchor = parent
  }
  return { element: commonParent, referenceAction: askAction, insertionAnchor }
}

function findNativeSelectionToolbar(): NativeSelectionToolbar | null {
  if (adapter?.id !== 'chatgpt') return null
  const cached = cachedNativeToolbar
  if (cached && cachedNativeToolbarUrl === location.href && cached.element.isConnected &&
      cached.insertionAnchor.parentElement === cached.element &&
      cached.insertionAnchor.contains(cached.referenceAction) &&
      matchesActionLabel(cached.referenceAction, NATIVE_ASK_ACTION_PATTERN) && isVisibleElement(cached.referenceAction)) {
    const rect = cached.element.getBoundingClientRect()
    if (rect.width > 0 && rect.width <= 600 && rect.height > 0 && rect.height <= 80) return cached
  }
  cachedNativeToolbar = null
  const remember = (toolbar: NativeSelectionToolbar): NativeSelectionToolbar => {
    cachedNativeToolbar = toolbar
    cachedNativeToolbarUrl = location.href
    return toolbar
  }
  const directToolbar = findNativeSelectionToolbarInRoot(document)
  if (directToolbar) return remember(directToolbar)

  const shadowRoots: ShadowRoot[] = []
  const searchOpenShadowRoots = (searchRoot: ParentNode): void => {
    searchRoot.querySelectorAll('*').forEach((element) => {
      if (!element.shadowRoot || shadowRoots.includes(element.shadowRoot)) return
      shadowRoots.push(element.shadowRoot)
      searchOpenShadowRoots(element.shadowRoot)
    })
  }
  searchOpenShadowRoots(document)
  for (const shadowRoot of shadowRoots) {
    const toolbar = findNativeSelectionToolbarInRoot(shadowRoot)
    if (toolbar) return remember(toolbar)
  }
  return null
}

function isTransparentColor(color: string): boolean {
  const normalized = color.replace(/\s+/g, '').toLowerCase()
  return (
    !normalized ||
    normalized === 'transparent' ||
    normalized === 'rgba(0,0,0,0)' ||
    normalized.endsWith(',0)')
  )
}

function getNativeToolbarBackground(toolbar: NativeSelectionToolbar): string {
  for (const element of [toolbar.referenceAction, toolbar.element]) {
    const background = window.getComputedStyle(element).backgroundColor
    if (!isTransparentColor(background)) return background
  }
  const pageBackground = window.getComputedStyle(document.body).backgroundColor
  return isTransparentColor(pageBackground) ? '#FFFFFF' : pageBackground
}

function embedInNativeSelectionToolbar(): boolean {
  if (!root) return false
  const toolbar = findNativeSelectionToolbar()
  if (!toolbar) return false
  const toolbarRoot = toolbar.element.getRootNode()
  if (toolbarRoot instanceof ShadowRoot) injectStyles(toolbarRoot)
  const nativeClasses = toolbar.referenceAction.getAttribute('class') ?? ''
  for (const action of [button, workButton]) {
    const className = `${nativeClasses} chatgo-branch-button`.trim()
    if (action && action.className !== className) action.className = className
  }
  if (root.parentElement !== toolbar.element || root.previousElementSibling !== toolbar.insertionAnchor) {
    toolbar.insertionAnchor.after(root)
  }
  const background = getNativeToolbarBackground(toolbar)
  if (root.style.getPropertyValue('--chatgo-native-toolbar-bg') !== background) {
    root.style.setProperty('--chatgo-native-toolbar-bg', background)
  }
  root.dataset.embedded = 'true'
  root.style.removeProperty('left')
  root.style.removeProperty('top')
  root.hidden = false
  return true
}

function scheduleNativeToolbarRetry(): void {
  if (
    adapter?.id !== 'chatgpt' ||
    nativeToolbarRetryTimer ||
    nativeToolbarRetryCount >= NATIVE_TOOLBAR_MAX_RETRIES
  ) {
    return
  }
  nativeToolbarRetryCount += 1
  nativeToolbarRetryTimer = window.setTimeout(() => {
    nativeToolbarRetryTimer = null
    if (!enabled || actionInFlight) return
    if (embedInNativeSelectionToolbar()) {
      nativeToolbarRetryCount = 0
      return
    }
    if (activeSelection || nativeToolbarPreparing) scheduleNativeToolbarRetry()
  }, NATIVE_TOOLBAR_RETRY_DELAY_MS)
}

function prepareNativeToolbarButton(): void {
  if (adapter?.id !== 'chatgpt') return
  ensureUi()
  if (!root || !button) return
  nativeToolbarPreparing = true
  resetButtonState()
  button.disabled = true
  if (workButton) workButton.disabled = true
  nativeToolbarRetryCount = 0
  if (!embedInNativeSelectionToolbar()) scheduleNativeToolbarRetry()
}

function positionUi(snapshot: Pick<SelectionSnapshot, 'rect' | 'backward'>): void {
  ensureUi()
  if (!root) return
  if (embedInNativeSelectionToolbar()) {
    nativeToolbarRetryCount = 0
    return
  }
  if (adapter?.id === 'chatgpt') {
    root.hidden = true
    scheduleNativeToolbarRetry()
    return
  }
  delete root.dataset.embedded
  root.style.removeProperty('--chatgo-native-toolbar-bg')
  for (const action of [button, workButton]) {
    if (action) action.className = 'chatgo-branch-button'
  }
  scheduleNativeToolbarRetry()
  const parent = document.body ?? document.documentElement
  if (root.parentElement !== parent) parent.appendChild(root)
  root.hidden = false
  const rootWidth = Math.max(root.offsetWidth || 0, 90)
  const rootHeight = Math.max(root.offsetHeight || 0, 34)
  const { left, top } = calculateBranchButtonPosition({
    anchor: snapshot.rect,
    buttonWidth: rootWidth,
    buttonHeight: rootHeight,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    backward: snapshot.backward
  })
  root.style.left = `${left}px`
  root.style.top = `${top}px`
}

function syncSelectionUi(): void {
  if (!enabled || actionInFlight) return
  const snapshot = getSelectionSnapshot()
  if (!snapshot) {
    hideUi()
    return
  }
  activeSelection = snapshot
  nativeToolbarPreparing = false
  if (errorResetTimer) {
    window.clearTimeout(errorResetTimer)
    errorResetTimer = null
  }
  resetButtonState()
  if (nativeToolbarRetryTimer) {
    window.clearTimeout(nativeToolbarRetryTimer)
    nativeToolbarRetryTimer = null
  }
  nativeToolbarRetryCount = 0
  positionUi(snapshot)
}

function scheduleSelectionSync(delayMs = 0, options: { hideFirst?: boolean } = {}): void {
  if (!enabled) return
  const { hideFirst = true } = options
  if (hideFirst && !actionInFlight) hideUi()
  if (selectionRefreshFrame) {
    window.cancelAnimationFrame(selectionRefreshFrame)
    selectionRefreshFrame = null
  }
  if (selectionRefreshTimer) {
    window.clearTimeout(selectionRefreshTimer)
    selectionRefreshTimer = null
  }
  const runSync = (): void => {
    selectionRefreshFrame = window.requestAnimationFrame(() => {
      selectionRefreshFrame = null
      syncSelectionUi()
    })
  }
  if (delayMs <= 0) {
    runSync()
    return
  }
  selectionRefreshTimer = window.setTimeout(() => {
    selectionRefreshTimer = null
    runSync()
  }, delayMs)
}

function scheduleSelectionPositionSync(): void {
  if (!enabled || !activeSelection || selectionRefreshFrame) return
  selectionRefreshFrame = window.requestAnimationFrame(() => {
    selectionRefreshFrame = null
    if (!activeSelection) return
    const geometry = getSelectionGeometry()
    if (!geometry) {
      hideUi()
      return
    }
    activeSelection = { ...activeSelection, ...geometry }
    positionUi(activeSelection)
  })
}

function isVisibleElement(element: Element): element is HTMLElement {
  return element instanceof HTMLElement && element.getClientRects().length > 0
}

// 普适化：在新对话页找到输入框并粘贴草稿
function findComposer(): HTMLElement | null {
  if (adapter?.findComposer) return adapter.findComposer(document, location.href)
  const selector = adapter?.selectors.composer
  if (selector) {
    // 按选择器书写顺序逐条尝试，而不是把整张列表交给 querySelectorAll：
    // 后者按文档顺序混排所有分支，而登录态 ChatGPT 会话页里的“写作块”同样是
    // div.ProseMirror[contenteditable="true"]，且排在真正的输入框之前
    // （2026-09-25 实测：写作块 @294k、输入框 @466k），会抢占 findComposer。
    for (const part of listSelectorAlternatives(selector)) {
      for (const el of document.querySelectorAll(part)) {
        if (el instanceof HTMLElement && el.getClientRects().length > 0) return el
      }
    }
  }
  // ChatGPT 的写作区块也是可编辑元素；页面加载时未出现输入框就继续等待，
  // 不能把文档编辑区当作通用输入框。
  if (adapter?.id === 'chatgpt') return null
  // 通用回退
  const fallbackCandidates = Array.from(document.querySelectorAll('div[contenteditable="true"], textarea'))
  for (const el of fallbackCandidates) {
    if (el instanceof HTMLElement && el.getClientRects().length > 0) return el
  }
  return null
}

function getComposerPlainText(composer: HTMLElement): string {
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    return composer.value.replace(/\u200b/g, '').trim()
  }
  return String(composer.innerText ?? composer.textContent ?? '').replace(/\u200b/g, '').trim()
}

function normalizeComparableText(text: string): string {
  return String(text ?? '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim()
}

function composerContainsText(text: string, composer = findComposer()): boolean {
  if (!(composer instanceof HTMLElement)) return false
  const target = normalizeComparableText(text)
  if (!target) return false
  return normalizeComparableText(getComposerPlainText(composer)).includes(target)
}

function placeCaretAtEnd(element: HTMLElement): void {
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
    element.setSelectionRange(element.value.length, element.value.length)
    return
  }
  const selection = window.getSelection()
  if (!selection) return
  const range = document.createRange()
  range.selectNodeContents(element)
  range.collapse(false)
  selection.removeAllRanges()
  selection.addRange(range)
}

async function insertTextIntoComposer(composer: HTMLElement, text: string): Promise<boolean> {
  const normalizedText = String(text ?? '').replace(/\r\n/g, '\n')
  if (!normalizedText.trim()) return false
  const draftText = normalizedText.replace(/^\n+/, '')
  if (composerContainsText(draftText, composer)) return true
  composer.focus()
  const range = document.createRange()
  range.selectNodeContents(composer)
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
  const beforeInput = new InputEvent('beforeinput', {
    bubbles: true,
    cancelable: true,
    inputType: 'insertText',
    data: draftText
  })
  composer.dispatchEvent(beforeInput)
  let inserted = false
  try {
    inserted = document.execCommand('insertText', false, draftText)
  } catch {
    inserted = false
  }
  if (!inserted) {
    // 回退：直接设置 textContent（textarea）或 DOM 拼装（contenteditable）
    if (composer instanceof HTMLTextAreaElement) {
      composer.value = draftText
      composer.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      composer.textContent = draftText
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
    }
  }
  composer.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'insertText', data: draftText })
  )
  placeCaretAtEnd(composer)
  if (composerContainsText(draftText, composer)) return true
  const confirmed = await waitForValue(
    () => (composerContainsText(draftText) ? true : null),
    { timeoutMs: 1500, intervalMs: 80 }
  )
  return Boolean(confirmed)
}

// 复用分支时只在尾部插入，保留站点编辑器结构、原有草稿和附件。
async function appendTextIntoComposer(composer: HTMLElement, text: string): Promise<boolean> {
  const before = getComposerPlainText(composer)
  const addition = `${before ? '\n\n' : ''}${text.replace(/^\n+/, '')}`
  composer.focus()
  placeCaretAtEnd(composer)
  const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: addition })
  const expected = normalizeComparableText(`${before}${addition}`)
  const confirmed = () => normalizeComparableText(getComposerPlainText(composer)).includes(expected)
  if (!composer.dispatchEvent(event)) return confirmed()
  let inserted = false
  try { inserted = document.execCommand('insertText', false, addition) } catch { /* 回退到安全的尾部追加。 */ }
  if (!inserted && !confirmed()) {
    // 站点若已处理了部分输入，停止本次回退，避免再追加一份。
    if (getComposerPlainText(composer) !== before) return false
    if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
      composer.setRangeText(addition, composer.value.length, composer.value.length, 'end')
    } else {
      const selection = window.getSelection()
      if (!selection?.rangeCount || !composer.contains(selection.anchorNode)) return false
      const range = selection.getRangeAt(0)
      range.collapse(false)
      range.insertNode(document.createTextNode(addition))
    }
  }
  composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: addition }))
  placeCaretAtEnd(composer)
  return Boolean(await waitForValue(() => {
    return confirmed() ? true : null
  }, { timeoutMs: 1500, intervalMs: 80 }))
}

// 消费待处理的分支草稿（在新对话页加载后调用）
async function consumePendingBranchDraft(): Promise<void> {
  if (adapter?.id === 'chatgpt') {
    await consumeChatGptBranchTasks()
    // 兼容升级前仍在中转的原有草稿。
  }
  if (!enabled || consumeInFlight) return
  consumeInFlight = true
  const controller = new AbortController()
  consumeController = controller
  let diagnosticId: string | undefined
  try {
    const result = await sendRuntimeMessage<Pick<BranchPromptDraft, 'text' | 'strategy' | 'sourceTurnId' | 'nativeQuote' | 'diagnosticId'>>({
      type: 'CONSUME_BRANCH_DRAFT'
    })
    if (controller.signal.aborted || !result.ok || !result.data?.text) return
    diagnosticId = result.data.diagnosticId
    markBranchDiagnostic(diagnosticId, 'target.draft-received')
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    if (nav) {
      for (const key of ['requestStart', 'responseStart', 'responseEnd', 'domInteractive', 'domContentLoadedEventEnd'] as const) {
        if (nav[key] > 0) markBranchDiagnostic(diagnosticId, `target.navigation.${key}`, nav[key], performance.timeOrigin + nav[key])
      }
    }
    markBranchDiagnostic(diagnosticId, 'target.composer-wait-start')
    const composer = await waitForValue(() => findComposer(), {
      timeoutMs: 15000,
      intervalMs: 100,
      signal: controller.signal
    })
    if (!composer || controller.signal.aborted) {
      markBranchDiagnostic(diagnosticId, 'target.composer-timeout-or-cancelled')
      return
    }
    markBranchDiagnostic(diagnosticId, 'target.composer-ready')
    const destinationUrl = location.href
    const isCurrent = () => !controller.signal.aborted && enabled && composer.isConnected &&
      location.href === destinationUrl && findComposer() === composer
    if (adapter?.id === 'chatgpt' && result.data.strategy === 'native-chatgpt') {
      if (!result.data.nativeQuote) {
        console.info('[ChatGo] 原生引用回退：来源选区没有可传递的引用内容。')
      } else {
        try {
          const status = await attachChatGptNativeQuote(
            composer,
            result.data.sourceTurnId,
            result.data.nativeQuote,
            controller.signal
          )
          if (status === 'attached' || status === 'cancelled') return
        } catch (error) {
          console.warn('[ChatGo] 原生选区引用未能附加，改用 Markdown 引用。', error)
        }
      }
    }
    if (!isCurrent()) {
      markBranchDiagnostic(diagnosticId, 'target.context-changed')
      return
    }
    markBranchDiagnostic(diagnosticId, 'target.insert-start')
    const inserted = composerContainsText(result.data.text, composer)
      || await insertTextIntoComposer(composer, result.data.text)
    if (!inserted) console.warn('[ChatGo] 未能把选区写入新对话输入框。')
    markBranchDiagnostic(diagnosticId, inserted ? 'target.insert-confirmed' : 'target.insert-failed')
  } catch (error) {
    markBranchDiagnostic(diagnosticId, 'target.failed')
    console.error('[ChatGo] 自动填充分支草稿失败。', error)
  } finally {
    if (consumeController === controller) {
      consumeController = null
      consumeInFlight = false
    }
  }
}

// 直接打开 ChatGPT 的 /branch/{conversationId}/{messageId} 路由，不操作消息菜单。
async function openChatGptBranchRoute(
  snapshot: SelectionSnapshot,
  branchUrl: string
): Promise<void> {
  const pageUrl = location.href
  const targetScope = getChatGptBranchScopeFromUrl(branchUrl)
  let source = adapter?.getBranchSource?.(pageUrl, document) ?? null
  const model = await requestConversationModel()
  if (location.href !== pageUrl) throw new Error('来源对话已切换，请重新选择引用。')
  const conversation = chatGptConversation(pageUrl)
  if (model.snapshot && conversation && !conversation.temporary && isChatGptBranchSourceStable(pageUrl, document)) {
    source = model.snapshot.latestNodeId ? { conversationId: conversation.id, scope: conversation.scope,
      latestNodeId: model.snapshot.latestNodeId } : null
  } else if (hasVirtualChatGptTranscript()) {
    // A virtual window cannot establish the latest message from DOM order.
    source = null
  }
  const result = await sendRuntimeMessage({
    type: 'OPEN_CHATGPT_BRANCH',
    branchUrl,
    targetScope,
    source,
    draft: {
      text: formatBranchQuotedMarkdown(snapshot.markdown),
      nativeQuote: snapshot.messageId ? {
        label: snapshot.text,
        markdown: snapshot.markdown
      } : undefined,
      sourceTurnId: snapshot.messageId ?? `${Date.now()}`,
      sourcePath: window.location.pathname,
      sourceUrl: window.location.href,
      strategy: 'native-chatgpt',
      createdAt: Date.now()
    }
  })
  if (!result.ok) throw new Error(result.error ?? '打开 ChatGPT 分支失败。')
  hideUi()
}

async function openGeminiNativeBranch(snapshot: SelectionSnapshot): Promise<void> {
  const diagnosticId = await beginBranchDiagnostic()
  const sourceUrl = location.href
  const source = findGeminiBranchSource(snapshot.turn, sourceUrl)
  if (!source) throw new Error('未能从当前 Gemini 回复解析会话与轮次 ID，请刷新页面后重试。')
  markBranchDiagnostic(diagnosticId, 'source.identity-parsed')
  const controller = new AbortController()
  geminiBranchController = controller
  let draftSaved = false
  try {
    const branchUrl = await requestGeminiBranch(source, controller.signal, diagnosticId)
    if (controller.signal.aborted || !enabled || location.href !== sourceUrl) return
    if (!isGeminiBranchDestination(sourceUrl, branchUrl)) throw new Error('Gemini 返回的分支地址无效。')
    markBranchDiagnostic(diagnosticId, 'source.save-draft-start')
    const saved = await sendRuntimeMessage({
      type: 'CREATE_BRANCH_DRAFT',
      draft: {
        text: formatBranchQuotedMarkdown(snapshot.markdown),
        sourceTurnId: source.turnId, sourcePath: location.pathname,
        sourceUrl, strategy: 'native-gemini', createdAt: Date.now(), diagnosticId
      }
    })
    if (!saved.ok) throw new Error(saved.error ?? '保存 Gemini 分支草稿失败。')
    markBranchDiagnostic(diagnosticId, 'source.save-draft-end')
    draftSaved = true
    if (controller.signal.aborted || !enabled || location.href !== sourceUrl) {
      await sendRuntimeMessage({ type: 'CLEAR_BRANCH_DRAFT' })
      return
    }
    // The background binds the draft to a newly created tab before navigating.
    // Never click a native menu, invoke the site router, or fill the source tab.
    markBranchDiagnostic(diagnosticId, 'source.open-tab-start')
    const opened = await sendRuntimeMessage({ type: 'OPEN_BRANCH_TAB', url: branchUrl })
    markBranchDiagnostic(diagnosticId, 'source.open-tab-end')
    if (!opened.ok) throw new Error(opened.error ?? '打开 Gemini 分支标签页失败。')
    hideUi()
  } catch (error) {
    markBranchDiagnostic(diagnosticId, 'source.failed')
    if (draftSaved) await sendRuntimeMessage({ type: 'CLEAR_BRANCH_DRAFT' })
    throw error
  } finally {
    if (geminiBranchController === controller) geminiBranchController = null
  }
}

// 打开分支：保存草稿 → 在新标签打开该站点新对话页
async function openSelectionInBranch(scope?: ChatGptBranchScope): Promise<void> {
  if (actionInFlight || !activeSelection || !adapter) return
  const snapshot = activeSelection
  activeActionButton = scope === 'work' ? workButton : button
  let draftSaved = false
  let failed = false
  actionInFlight = true
  setButtonState('loading', BRANCH_BUTTON_LOADING_LABEL)
  try {
    if (adapter.id === 'chatgpt') {
      const scopeValue = scope ?? getChatGptBranchScopeFromUrl(window.location.href)
      const branchUrl = buildChatGptBranchUrl(window.location.href, snapshot.messageId ?? '', scopeValue)
      if (!branchUrl) {
        if (isLocalChatGptConversationUrl(window.location.href)) {
          throw new Error('当前聊天分支尚未保存为正式会话。请先在此分支发送一条消息，再重试分支。')
        }
        throw new Error('无法从当前对话和框选消息生成 ChatGPT 分支地址。')
      }
      await openChatGptBranchRoute(snapshot, branchUrl)
      return
    }
    if (adapter.id === 'gemini') {
      await openGeminiNativeBranch(snapshot)
      return
    }

    // 其余站点使用通用的新对话页回填逻辑：
    // ChatGPT / Gemini 已在上面走各自的原生分支，不会走到这里。
    const newUrl = adapter.getNewConversationUrl?.(new URL(window.location.href)) ?? window.location.origin
    // 保存草稿到 service worker
    const saveResult = await sendRuntimeMessage({
      type: 'CREATE_BRANCH_DRAFT',
      draft: {
        text: formatBranchQuotedMarkdown(snapshot.markdown),
        sourceTurnId: snapshot.messageId ?? `${Date.now()}`,
        sourcePath: window.location.pathname,
        sourceUrl: window.location.href,
        createdAt: Date.now()
      }
    })
    if (!saveResult.ok) throw new Error(saveResult.error ?? '保存分支草稿失败。')
    draftSaved = true
    const openResult = await sendRuntimeMessage({
      type: 'OPEN_BRANCH_TAB',
      url: newUrl
    })
    if (!openResult.ok) throw new Error(openResult.error ?? '打开分支标签页失败。')
    hideUi()
  } catch (error) {
    failed = true
    if (draftSaved) {
      await sendRuntimeMessage({ type: 'CLEAR_BRANCH_DRAFT' })
    }
    console.error('[ChatGo] 打开分支失败。', error)
    const localConversation = adapter.id === 'chatgpt' && isLocalChatGptConversationUrl(window.location.href)
    setButtonState('error', localConversation ? '先发送消息' : BRANCH_BUTTON_ERROR_LABEL)
    if (activeActionButton && error instanceof Error) activeActionButton.title = error.message
    if (localConversation && activeActionButton) {
      activeActionButton.title = '当前分支尚未保存。先在此分支发送一条消息，再创建新的分支。'
    }
    if (adapter.id === 'gemini' && activeActionButton && error instanceof Error) {
      activeActionButton.title = error.message
    }
    errorResetTimer = window.setTimeout(() => {
      errorResetTimer = null
      actionInFlight = false
      scheduleSelectionSync()
    }, localConversation ? 4000 : 1400)
  } finally {
    if (!failed) actionInFlight = false
  }
}

// 事件处理
function handleVisibilityChange(): void {
  if (document.visibilityState !== 'visible') return
  scheduleSelectionSync(0, { hideFirst: false })
  consumePendingBranchDraft().catch((error) =>
    console.error('[ChatGo] 恢复分支草稿失败。', error)
  )
}

function handleSelectionChange(): void {
  if (!enabled || !mouseSelectionInProgress) return
  mouseSelectionChanged = true
  // 嵌入 ChatGPT 原生工具条后，由原生父节点统一控制显示周期。
  if (!actionInFlight && root && !root.hidden && root.dataset.embedded !== 'true') hideUi()
}

function handleMouseDown(event: MouseEvent): void {
  if (root && event.target instanceof Node && root.contains(event.target)) return
  if (event.button !== 0) return
  mouseSelectionInProgress = true
  mouseSelectionChanged = false
  if (!actionInFlight) hideUi()
}

function handleMouseUp(event: MouseEvent): void {
  if (root && event.target instanceof Node && root.contains(event.target)) return
  if (event.button !== 0) return
  mouseSelectionInProgress = false
  if (!mouseSelectionChanged || !hasExpandedSelection()) {
    mouseSelectionChanged = false
    return
  }
  mouseSelectionChanged = false
  prepareNativeToolbarButton()
  scheduleSelectionSync(SELECTION_IDLE_DELAY_MS, { hideFirst: false })
}

function handleViewportChange(): void {
  if (!enabled) return
  if (!activeSelection && (!root || root.hidden)) return
  scheduleSelectionPositionSync()
}

export const branch = {
  enable(siteAdapter: SiteAdapter): void {
    if (enabled) return
    enabled = true
    adapter = siteAdapter
    if (adapter.id === 'chatgpt') startChatGptBranchConsumer({
      findComposer,
      append: appendTextIntoComposer,
      unavailable: () => adapter?.isBranchUnavailable?.(document) ?? false
    })
    ensureUi()
    document.addEventListener('selectionchange', handleSelectionChange, true)
    document.addEventListener('mouseup', handleMouseUp, true)
    document.addEventListener('mousedown', handleMouseDown, true)
    window.addEventListener('resize', handleViewportChange)
    window.addEventListener('scroll', handleViewportChange, true)
    window.addEventListener('pageshow', handleVisibilityChange)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    scheduleSelectionSync(0, { hideFirst: false })
    consumePendingBranchDraft().catch((error) =>
      console.error('[ChatGo] 初始化分支草稿失败。', error)
    )
    console.log('[ChatGo] 分支提问已开启。')
  },

  disable(): void {
    if (!enabled) return
    enabled = false
    if (adapter?.id === 'chatgpt') stopChatGptBranchConsumer()
    geminiBranchController?.abort()
    geminiBranchController = null
    consumeController?.abort()
    consumeController = null
    cachedNativeToolbar = null
    cachedNativeToolbarUrl = ''
    if (errorResetTimer) {
      window.clearTimeout(errorResetTimer)
      errorResetTimer = null
    }
    if (selectionRefreshFrame) {
      window.cancelAnimationFrame(selectionRefreshFrame)
      selectionRefreshFrame = null
    }
    if (selectionRefreshTimer) {
      window.clearTimeout(selectionRefreshTimer)
      selectionRefreshTimer = null
    }
    if (nativeToolbarRetryTimer) {
      window.clearTimeout(nativeToolbarRetryTimer)
      nativeToolbarRetryTimer = null
    }
    nativeToolbarRetryCount = 0
    nativeToolbarPreparing = false
    document.removeEventListener('selectionchange', handleSelectionChange, true)
    document.removeEventListener('mouseup', handleMouseUp, true)
    document.removeEventListener('mousedown', handleMouseDown, true)
    window.removeEventListener('resize', handleViewportChange)
    window.removeEventListener('scroll', handleViewportChange, true)
    window.removeEventListener('pageshow', handleVisibilityChange)
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    if (root) {
      root.remove()
      root = null
      button = null
      workButton = null
      activeActionButton = null
    }
    activeSelection = null
    actionInFlight = false
    consumeInFlight = false
    console.log('[ChatGo] 分支提问已关闭。')
  },

  async syncSettings(): Promise<void> {
    const settings = await readSettings()
    enabled = settings.branchEnabled
  }
}
