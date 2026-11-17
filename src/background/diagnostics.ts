import type { DiagnosticIssue, DiagnosticMessage, DiagnosticSession, DiagnosticStatus, DiagnosticExportResult } from '../main/diagnostics.ts'
import { diagnosticError, diagnosticSafeSegment, serializeDiagnostic } from '../main/diagnostics.ts'
import { appendDiagnosticFile, getDiagnosticSession, latestDiagnosticSession, listDiagnosticFiles, putDiagnosticSession } from '../main/diagnostic-db.ts'
import { exportDiagnosticSession } from '../main/diagnostic-export.ts'
import { collectDiagnosticRuntime } from '../content/sites/diagnostic-runtime.ts'
import { handleBranchDiagnostic } from './branch-diagnostics.ts'

const SESSION_KEY = 'chatgo_diagnostic_session'
type Target = chrome.debugger.Debuggee & { sessionId?: string }
// CDP event payloads change independently of @types/chrome. Preserve their raw
// wire shape instead of narrowing away fields introduced by a newer browser.
type ProtocolData = Record<string, any>
let current: DiagnosticSession | undefined
let ready: Promise<void> | undefined
let mutation: Promise<unknown> = Promise.resolve()
let result: DiagnosticExportResult | undefined
let phase: DiagnosticStatus['phase'] = 'idle'
let failure: string | undefined
const pending = new Map<string, { target: Target; requestId: string; url: string; at: number }>()
const jobs = new Set<Promise<unknown>>()
const assets = new Set<string>()
const contexts = new Map<string, string>()
const streamSetup = new Map<string, Promise<boolean>>()
const streamWrites = new Map<string, Promise<void>>()
let sequence = 0
let collecting = false
let saving: Promise<DiagnosticExportResult> | undefined
let fatalShutdown: Promise<void> | undefined
let codeJobs: Array<() => Promise<void>> = []
let codeWorkers = 0

function initialize(): Promise<void> {
  ready ??= chrome.storage.session.get(SESSION_KEY).then(async stored => {
    if (stored[SESSION_KEY]) {
      current = await getDiagnosticSession(stored[SESSION_KEY])
      if (current && !current.endedAt) { collecting = true; phase = 'recording' }
    }
  })
  return ready
}
function serial<T>(run: () => Promise<T>): Promise<T> {
  const next = mutation.then(run)
  mutation = next.catch(() => undefined)
  return next
}
function enrolled(tabId?: number): boolean {
  return collecting && typeof tabId === 'number' && Boolean(current?.tabs.some(tab => tab.tabId === tabId && tab.active))
}
function track<T>(job: Promise<T>): Promise<T> {
  jobs.add(job)
  void job.finally(() => jobs.delete(job)).catch(() => undefined)
  return job
}
async function persist(): Promise<void> {
  if (!current) return
  current.inFlight = [...pending.keys()]
  await putDiagnosticSession(current)
}
async function issue(stage: string, error: unknown, tabId?: number): Promise<void> {
  if (!current) return
  const entry: DiagnosticIssue = { stage, message: diagnosticError(error), tabId, at: Date.now() }
  current.issues.push(entry)
  current.capture = 'partial'
  try { await persist() } catch {
    failure = '诊断存储写入失败，请立即导出已有资料并检查可用空间。'
    phase = 'failed'
    if (!fatalShutdown) {
      const session = current
      collecting = false
      session.endedAt = Date.now()
      fatalShutdown = (async () => {
        await chrome.storage.session.set({ chatgo_diagnostic_storage_error: { sessionId: session.id, at: Date.now(), error: failure } })
        for (const tab of session.tabs.filter(item => item.active)) {
          tab.active = false; tab.endedAt = Date.now(); tab.reason = 'storage-failure'
          await chrome.debugger.detach({ tabId: tab.tabId }).catch(() => undefined)
          void chrome.tabs.sendMessage(tab.tabId, { type: 'DIAGNOSTICS_CHANGED' }).catch(() => undefined)
        }
        await chrome.storage.session.remove(SESSION_KEY)
      })()
    }
    await fatalShutdown
  }
}
async function record(path: string, value: unknown, sessionId = current?.id): Promise<void> {
  if (!sessionId) return
  const text = serializeDiagnostic(value)
  await appendDiagnosticFile(sessionId, path, (path.endsWith('.jsonl') ? JSON.stringify(JSON.parse(text)) : text) + '\n', 'application/json')
}
async function event(kind: string, data: unknown, tabId?: number): Promise<void> {
  if (!current) return
  await record('events/events.jsonl', { sequence: ++sequence, at: Date.now(), tabId, kind, data })
}
async function command<T = ProtocolData>(target: Target, method: string, parameters?: object): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      chrome.debugger.sendCommand(target, method, parameters),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`浏览器诊断命令超时：${method}`)), 30000) })
    ]) as T
  } finally { clearTimeout(timer) }
}
function binary(data: string, base64Encoded?: boolean): Blob {
  return base64Encoded ? new Blob([Uint8Array.from(atob(data), character => character.charCodeAt(0))]) : new Blob([data])
}
function targetKey(target: Target): string {
  return `${target.tabId}-${diagnosticSafeSegment(target.sessionId ?? 'main')}`
}
function networkKey(target: Target, requestId: string): string { return `${targetKey(target)}/${diagnosticSafeSegment(requestId)}` }

function enqueueCode(run: () => Promise<void>): void {
  codeJobs.push(run)
  const pump = () => {
    while (codeWorkers < 4 && codeJobs.length) {
      const next = codeJobs.shift()!
      codeWorkers++
      void track(next().catch(error => issue('frontend-resource', error)).finally(() => { codeWorkers--; pump() }))
    }
  }
  pump()
}
async function drain(): Promise<void> {
  // Snapshot/export waits for currently queued code retrieval and capture work.
  // New streaming events continue recording after this checkpoint.
  while (codeWorkers || codeJobs.length) await Promise.allSettled([...jobs])
  await Promise.allSettled([...jobs])
}

async function assetContent(target: Target, frameId: string, url: string, path: string, sessionId: string): Promise<void> {
  try {
    const body = await command(target, 'Page.getResourceContent', { frameId, url })
    await appendDiagnosticFile(sessionId, path, binary(body.content, body.base64Encoded))
  } catch {
    // Read the observed text resource through the page's ordinary GET path.
    // This retains its authenticated/CORS context and works when inspector cache
    // entries predate attachment. It never evaluates the returned source.
    try {
      const read = await command(target, 'Runtime.evaluate', {
        expression: `(async()=>{const response=await fetch(${JSON.stringify(url)},{cache:'force-cache',signal:AbortSignal.timeout(15000)});if(!response.ok)throw new Error('HTTP '+response.status);return await response.text()})()`,
        awaitPromise: true, returnByValue: true
      })
      if (read.exceptionDetails || typeof read.result?.value !== 'string') throw new Error('页面资源读取失败。')
      await appendDiagnosticFile(sessionId, path, read.result.value)
      return
    } catch { /* Cross-origin sources can still be available through CDP IO. */ }
    // Only called for observed JS/CSS/map resources, never for an API request.
    const loaded = await command(target, 'Network.loadNetworkResource', {
      frameId, url, options: { disableCache: false, includeCredentials: true }
    })
    if (!loaded.resource?.success || !loaded.resource.stream) throw new Error(`前端资源无法读取：${url} (${loaded.resource?.httpStatusCode ?? 'unknown'})`)
    const handle = loaded.resource.stream
    try {
      for (;;) {
        const part = await command(target, 'IO.read', { handle, size: 1024 * 1024 })
        await appendDiagnosticFile(sessionId, path, binary(part.data ?? '', part.base64Encoded))
        if (part.eof) break
      }
    } finally { await command(target, 'IO.close', { handle }).catch(() => undefined) }
  }
}
async function captureAsset(target: Target, frameId: string, url: string, kind: string): Promise<void> {
  if (!current) return
  const key = `${targetKey(target)}:${url}`
  if (assets.has(key)) return
  assets.add(key)
  const sessionId = current.id
  const extension = kind === 'Stylesheet' ? 'css' : kind === 'map' ? 'map' : 'js'
  const path = `assets/${crypto.randomUUID()}.${extension}`
  try {
    if (url.startsWith('data:')) {
      const split = url.indexOf(',')
      if (split < 0) throw new Error('内联 source map 格式无效。')
      const encoded = url.slice(split + 1)
      await appendDiagnosticFile(sessionId, path, binary(/;base64/i.test(url.slice(0, split)) ? encoded : decodeURIComponent(encoded), /;base64/i.test(url.slice(0, split))))
    } else {
      if (!/^https?:/.test(url)) throw new Error(`资源协议不支持：${url}`)
      await assetContent(target, frameId, url, path, sessionId)
    }
    await record('assets/index.jsonl', { at: Date.now(), target, url, kind, path, status: 'saved' }, sessionId)
  } catch (error) {
    assets.delete(key)
    await record('assets/index.jsonl', { at: Date.now(), target, url, kind, status: 'missing', error: diagnosticError(error) }, sessionId)
    await issue('frontend-resource', error, target.tabId)
  }
}

async function attach(tabId: number, provisionalUrl?: string): Promise<void> {
  if (!current || enrolled(tabId)) return
  const tab = await chrome.tabs.get(tabId)
  const url = provisionalUrl ?? tab.url ?? ''
  if (!/^https?:/.test(url)) throw new Error('只能诊断已打开的网页。')
  await chrome.debugger.attach({ tabId }, '1.3')
  current.tabs.push({ tabId, url, joinedAt: Date.now(), active: true })
  try {
    await persist()
    // Receive network events before enumerating already loaded scripts.
    await command({ tabId }, 'Network.enable', { maxTotalBufferSize: 128 * 1024 * 1024, maxResourceBufferSize: 32 * 1024 * 1024 })
    await command({ tabId }, 'Page.enable')
    await command({ tabId }, 'Runtime.enable')
    await command({ tabId }, 'Log.enable')
    await command({ tabId }, 'Debugger.enable')
    await command({ tabId }, 'Debugger.setSkipAllPauses', { skip: true })
    await command({ tabId }, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
      filter: [{ type: 'iframe' }, { type: 'worker' }, { type: 'service_worker' }, { exclude: true }] })
    await event('target-joined', { url }, tabId)
    void chrome.tabs.sendMessage(tabId, { type: 'DIAGNOSTICS_CHANGED' }).catch(() => undefined)
  } catch (error) {
    const member = current.tabs.find(item => item.tabId === tabId && item.active)
    if (member) { member.active = false; member.reason = diagnosticError(error) }
    await chrome.debugger.detach({ tabId }).catch(() => undefined)
    throw error
  }
}

async function snapshot(tabId: number): Promise<void> {
  if (!current || !enrolled(tabId)) throw new Error('请先启用当前页面的诊断。')
  const sessionId = current.id
  const prefix = `pages/${tabId}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  await event('snapshot-start', { prefix }, tabId)
  try {
    const runtime = await command({ tabId }, 'Runtime.evaluate', {
      expression: `JSON.stringify((${collectDiagnosticRuntime.toString()})())`, returnByValue: true
    })
    if (runtime.exceptionDetails) throw new Error(runtime.exceptionDetails.text)
    if (typeof runtime.result?.value !== 'string') throw new Error('页面运行时快照未返回可保存的数据。')
    await record(`${prefix}/runtime.json`, JSON.parse(runtime.result.value), sessionId)
  } catch (error) { await issue('page-runtime', error, tabId) }
  try {
    // The top-frame collector returns raw HTML and read-only runtime/DOM probes.
    const page = await chrome.tabs.sendMessage(tabId, { type: 'DIAGNOSTICS_COLLECT_PAGE' }, { frameId: 0 })
    if (!page?.ok) throw new Error(page?.error ?? '页面采集器未响应，请刷新页面后重试。')
    await appendDiagnosticFile(sessionId, `${prefix}/page.html`, page.data.html, 'text/html')
    const { html: _html, ...metadata } = page.data
    await record(`${prefix}/page.json`, metadata, sessionId)
  } catch (error) {
    await issue('page-collector', error, tabId)
    // CDP fallback also works while a document is still mounting its extension.
    try {
      const document = await command({ tabId }, 'DOM.getDocument', { depth: 0 })
      const page = await command({ tabId }, 'DOM.getOuterHTML', { nodeId: document.root.nodeId })
      await appendDiagnosticFile(sessionId, `${prefix}/page-fallback.html`, page.outerHTML, 'text/html')
    } catch (fallback) { await issue('page-html', fallback, tabId) }
  }
  try {
    const tree = await command({ tabId }, 'Page.getResourceTree')
    await record(`${prefix}/resource-tree.json`, tree, sessionId)
    const walk = (node: ProtocolData) => {
      for (const resource of node.resources ?? []) {
        if (['Script', 'Stylesheet'].includes(resource.type)) enqueueCode(() => captureAsset({ tabId }, node.frame.id, resource.url, resource.type))
      }
      for (const child of node.childFrames ?? []) walk(child)
    }
    walk(tree.frameTree)
  } catch (error) { await issue('resource-tree', error, tabId) }
  await drain()
  await event('snapshot-finished', { prefix }, tabId)
  await persist()
}

async function handleProtocol(target: Target, method: string, data: ProtocolData): Promise<void> {
  await initialize()
  if (!current || !enrolled(target.tabId)) return
  const sessionId = current.id
  const requestId = typeof data.requestId === 'string' ? data.requestId : undefined
  const key = requestId && networkKey(target, requestId)
  if (method === 'Runtime.executionContextCreated' && data.context?.auxData?.frameId) {
    contexts.set(`${targetKey(target)}:${data.context.id}`, data.context.auxData.frameId)
  }
  // Begin streaming before awaiting IDB logging. Queue buffered bytes ahead of
  // subsequent dataReceived events so the exported stream keeps wire order.
  if (method === 'Network.responseReceived' && requestId && key) {
    const setup = (async () => {
      try {
        const stream = await command(target, 'Network.streamResourceContent', { requestId })
        await appendDiagnosticFile(sessionId, `network/${key}/response.body`, binary(stream.bufferedData ?? '', true))
        return true
      } catch { return false /* Completed/cached responses use getResponseBody. */ }
    })()
    streamSetup.set(key, setup)
    streamWrites.set(key, setup.then(() => undefined))
    track(setup)
  }
  if (method === 'Network.dataReceived' && data.data && key) {
    const write = (streamWrites.get(key) ?? Promise.resolve()).then(async () => {
      if (await streamSetup.get(key)) await appendDiagnosticFile(sessionId, `network/${key}/response.body`, binary(data.data, true))
    })
    streamWrites.set(key, write)
    track(write)
  }
  if (method === 'Network.requestWillBeSent' && key && requestId) {
    pending.set(key, { target, requestId, url: data.request?.url ?? '', at: Date.now() })
  }
  if ((method === 'Network.loadingFinished' || method === 'Network.loadingFailed') && key) pending.delete(key)
  if (method === 'Page.frameNavigated' || method === 'Page.navigatedWithinDocument') {
    const tab = current.tabs.find(item => item.tabId === target.tabId && item.active)
    if (tab && (method === 'Page.navigatedWithinDocument' || !data.frame.parentId)) tab.url = data.url ?? data.frame.url
  }
  await event(method, { target, params: data }, target.tabId)
  if (method === 'Network.requestWillBeSent' || method === 'Network.loadingFinished' || method === 'Network.loadingFailed') await persist()
  if (method === 'Network.requestWillBeSent' && requestId && data.request?.hasPostData && !('postData' in data.request)) {
    try { await record(`network/${key}/request-body.json`, await command(target, 'Network.getRequestPostData', { requestId }), sessionId) }
    catch (error) { await issue('request-body', error, target.tabId) }
  }
  if (method === 'Network.loadingFailed') await issue('network-failed', data.errorText ?? '请求失败', target.tabId)
  if (method === 'Network.loadingFinished' && requestId && key) {
    try {
      await streamWrites.get(key)
      const streamed = await streamSetup.get(key)
      if (!streamed) {
        const body = await command(target, 'Network.getResponseBody', { requestId })
        await appendDiagnosticFile(sessionId, `network/${key}/response.body`, binary(body.body, body.base64Encoded))
      }
      await record(`network/${key}/response.json`, { streamed: Boolean(streamed), complete: true, receivedAt: Date.now() }, sessionId)
    } catch (error) { await issue(`response-body:${key}`, error, target.tabId) }
    finally { streamSetup.delete(key); streamWrites.delete(key) }
  }
  if (method === 'Debugger.scriptParsed' && data.scriptId) {
    const scriptId = data.scriptId
    enqueueCode(async () => {
      const identity = `${targetKey(target)}:script:${scriptId}`
      if (assets.has(identity)) return
      assets.add(identity)
      const path = `assets/${crypto.randomUUID()}.js`
      try {
        const source = await command(target, 'Debugger.getScriptSource', { scriptId })
        await appendDiagnosticFile(sessionId, path, source.scriptSource, 'text/javascript')
        if (data.url) assets.add(`${targetKey(target)}:${data.url}`)
        await record('assets/index.jsonl', { at: Date.now(), target, url: data.url, scriptId, path, kind: 'Script', status: 'saved' }, sessionId)
        const frameId = data.executionContextAuxData?.frameId ?? contexts.get(`${targetKey(target)}:${data.executionContextId}`)
        if (data.sourceMapURL && frameId) {
          const url = new URL(data.sourceMapURL, data.url).href
          await captureAsset(target, frameId, url, 'map')
        }
      } catch (error) { assets.delete(identity); await issue('script-source', error, target.tabId) }
    })
  }
  if (method === 'Target.attachedToTarget' && data.sessionId) {
    const child: Target = { tabId: target.tabId, sessionId: data.sessionId }
    await command(child, 'Network.enable', { maxTotalBufferSize: 128 * 1024 * 1024, maxResourceBufferSize: 32 * 1024 * 1024 })
    await command(child, 'Runtime.enable')
    await command(child, 'Debugger.enable')
    await command(child, 'Debugger.setSkipAllPauses', { skip: true })
    await command(child, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
      filter: [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }] })
  }
  if (method === 'Runtime.consoleAPICalled') {
    for (const argument of data.args ?? []) {
      if (!argument.objectId) continue
      try {
        const properties = await command(target, 'Runtime.getProperties', { objectId: argument.objectId, ownProperties: true, generatePreview: true })
        await event('console-object-properties', { objectId: argument.objectId, properties,
          note: '访问器未执行，嵌套远程对象按浏览器描述保存。' }, target.tabId)
      } catch (error) { await issue('console-object', error, target.tabId) }
    }
  }
}

async function stop(): Promise<void> {
  if (!current || !collecting) return
  collecting = false
  await drain()
  for (const tab of current.tabs.filter(item => item.active)) {
    await chrome.debugger.detach({ tabId: tab.tabId }).catch(error => issue('detach', error, tab.tabId))
    tab.active = false
    tab.endedAt = Date.now()
    tab.reason = 'stopped'
    void chrome.tabs.sendMessage(tab.tabId, { type: 'DIAGNOSTICS_CHANGED' }).catch(() => undefined)
  }
  current.endedAt = Date.now()
  current.inFlight = [...pending.keys()]
  await putDiagnosticSession(current)
  await chrome.storage.session.remove(SESSION_KEY)
  await handleBranchDiagnostic({ type: 'BRANCH_DIAGNOSTIC', action: 'stop' })
  for (const tab of current.tabs) void chrome.tabs.sendMessage(tab.tabId, { type: 'DIAGNOSTICS_CHANGED' }).catch(() => undefined)
  phase = 'stopped'
}

async function status(tabId?: number): Promise<DiagnosticStatus> {
  await initialize()
  const session = current ?? await latestDiagnosticSession()
  const files = session ? await listDiagnosticFiles(session.id) : []
  return { phase, session, joined: enrolled(tabId), files: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0), directory: 'artifacts/diagnostics', result, error: failure }
}

export async function handleDiagnosticMessage(message: DiagnosticMessage, sender: chrome.runtime.MessageSender): Promise<DiagnosticStatus> {
  await initialize()
  if (sender.frameId && sender.frameId !== 0) throw new Error('请从主页面打开诊断。')
  if (message.type === 'DIAGNOSTICS_STATUS') return status(sender.tab?.id)
  if (message.type === 'DIAGNOSTICS_SAVE') {
    if (!saving) {
      const sessionId = message.sessionId ?? current?.id ?? (await latestDiagnosticSession())?.id
      if (!sessionId) throw new Error('还没有可保存的诊断记录。')
      saving = (async () => {
        phase = 'saving'
        await drain()
        if (current) {
          try { await persist() } catch (error) { await issue('export-checkpoint', error) }
        }
        result = await exportDiagnosticSession(sessionId)
        phase = result.phase
        return result
      })().finally(() => { saving = undefined })
    }
    await saving
    return status(sender.tab?.id)
  }
  return serial(async () => {
    if (message.type === 'DIAGNOSTICS_START') {
      await fatalShutdown
      if (fatalShutdown) await drain()
      if (typeof sender.tab?.id !== 'number') throw new Error('未找到需要诊断的页面。')
      if (!collecting) {
        const next: DiagnosticSession = { id: crypto.randomUUID(), version: chrome.runtime.getManifest().version, startedAt: Date.now(), tabs: [], issues: [], inFlight: [], capture: 'complete' }
        await putDiagnosticSession(next)
        current = next
        pending.clear(); assets.clear(); contexts.clear(); streamSetup.clear(); streamWrites.clear(); sequence = 0; result = undefined; failure = undefined
        fatalShutdown = undefined
        await chrome.storage.session.remove('chatgo_diagnostic_storage_error')
        await chrome.storage.session.set({ [SESSION_KEY]: current.id })
        collecting = true
      }
      try { await attach(sender.tab.id) }
      catch (error) {
        await issue('attach', error, sender.tab.id)
        if (!current!.tabs.some(tab => tab.active)) await stop()
        throw new Error(`无法启用页面诊断：${diagnosticError(error)}。请关闭该页面的开发者工具或其他调试连接后重试。`)
      }
      phase = 'recording'
      if (sender.tab.url && new URL(sender.tab.url).hostname === 'gemini.google.com') {
        const previous = await handleBranchDiagnostic({ type: 'BRANCH_DIAGNOSTIC', action: 'report' })
        if (!previous.enabled) await handleBranchDiagnostic({ type: 'BRANCH_DIAGNOSTIC', action: 'start' })
        void chrome.tabs.sendMessage(sender.tab.id, { type: 'DIAGNOSTICS_CHANGED' }).catch(() => undefined)
      }
    }
    if (message.type === 'DIAGNOSTICS_STOP') await stop()
    if (message.type === 'DIAGNOSTICS_SNAPSHOT') {
      if (typeof sender.tab?.id !== 'number') throw new Error('未找到当前页面。')
      await snapshot(sender.tab.id)
    }
    if (message.type === 'DIAGNOSTICS_PAGE_READY' && enrolled(sender.tab?.id)) {
      await event('page-ready', { url: sender.tab?.url }, sender.tab?.id)
    }
    return status(sender.tab?.id)
  })
}

export async function followDiagnosticBranch(sourceTabId: number, targetTabId: number, destinationUrl?: string): Promise<void> {
  await initialize()
  if (!enrolled(sourceTabId)) return
  await serial(async () => {
    if (!enrolled(sourceTabId)) return
    try { await attach(targetTabId, destinationUrl); await event('branch-follow', { sourceTabId, targetTabId }, targetTabId) }
    catch (error) { await issue('branch-follow', error, targetTabId) }
  })
}

export function recordDiagnosticRuntime(kind: string, data: unknown, tabId?: number): void {
  // No session lookup, IDB access or raw recording in the disabled path.
  if (enrolled(tabId)) void track(event(kind, data, tabId).catch(error => issue('runtime-log', error, tabId)))
}

export function installDiagnosticBackend(): void {
  void initialize().catch(error => { failure = diagnosticError(error) })
  chrome.debugger.onEvent.addListener((target, method, data) => {
    if (!enrolled(target.tabId)) return
    void track(handleProtocol(target, method, data ?? {}).catch(error => issue('protocol', error, target.tabId)))
  })
  chrome.debugger.onDetach.addListener((target, reason) => {
    if (!enrolled(target.tabId) || !current) return
    const tab = current.tabs.find(item => item.tabId === target.tabId && item.active)
    if (tab) { tab.active = false; tab.endedAt = Date.now(); tab.reason = reason }
    if (reason !== 'target_closed') void issue('debugger-detached', reason, target.tabId)
    void persist()
    if (current.tabs.every(item => !item.active)) void serial(stop)
  })
  chrome.tabs.onRemoved.addListener(tabId => {
    if (!current) return
    const tab = current.tabs.find(item => item.tabId === tabId && item.active)
    if (tab) { tab.active = false; tab.endedAt = Date.now(); tab.reason = 'closed'; void persist() }
    if (collecting && current.tabs.every(item => !item.active)) void serial(stop)
  })
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      original(...args)
      if (collecting) void track(event('extension-console', { level, args }).catch(() => undefined))
    }
  }
}
