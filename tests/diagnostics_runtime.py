"""Real MV3/CDP/IndexedDB tests. All site traffic is a local fixture.

A temporary loopback receiver writes real files, using the same default-save
path as the extension without any directory-picker simulation.
"""
import json
from pathlib import Path
from contextlib import ExitStack
from threading import Thread
import sys
import re
import tempfile
from urllib.parse import urlparse

from chatgpt_branch_runtime import BODY
from diagnostic_websocket_fixture import start_socket_fixture


READ_FILES = r'''async sessionId=>{
  const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('chatgo-local-diagnostics',1);
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
  const get=request=>new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
  const files=await get(db.transaction('files').objectStore('files').index('sessionId').getAll(sessionId));
  const out=[];
  for(const file of files){
    const chunks=[];
    for(let i=0;i<file.chunks;i++)chunks.push(await get(db.transaction('chunks').objectStore('chunks').get([file.id,i])));
    out.push({...file,text:await new Blob(chunks).text()});
  }
  db.close();return out;
}'''


def run_diagnostics(playwright, root, check):
    with tempfile.TemporaryDirectory(prefix='chatgo-diagnostic-mv3-') as folder, ExitStack() as cleanup:
        sys.path.insert(0, str(root))
        from tools.diagnostic_receiver import Receiver
        receiver_root = Path(folder) / 'workspace-diagnostics'
        receiver = Receiver(receiver_root, 0)
        Thread(target=receiver.serve_forever, daemon=True).start()
        cleanup.callback(receiver.server_close)
        cleanup.callback(receiver.shutdown)
        extension = str(root / 'dist')
        args = ['--disable-extensions-except=' + extension, '--load-extension=' + extension]
        socket_server, socket_url = start_socket_fixture(folder)
        context = playwright.chromium.launch_persistent_context(folder, channel='chromium', headless=True, args=args, ignore_https_errors=True)
        context.grant_permissions(['local-network-access'], origin='https://chatgpt.com')
        try:
            posts = [0]
            large_body = 'raw-large-fixture-' + '原始响应正文\n' * 200000
            branch_count = [0]

            def site(route):
                path = urlparse(route.request.url).path
                if path == '/backend-api/diagnostic-fixture':
                    posts[0] += 1
                    route.fulfill(content_type='application/json', headers={'X-Raw-Response': 'preserved'}, body=json.dumps({'answer': 'unaltered-response'}))
                elif path == '/large-response':
                    route.fulfill(content_type='text/plain; charset=utf-8', body=large_body)
                elif path == '/fixture.js':
                    route.fulfill(content_type='text/javascript', body='window.fixtureLoaded=true;\n//# sourceMappingURL=/fixture.js.map')
                elif path == '/fixture.js.map':
                    route.fulfill(content_type='application/json', body='{"version":3,"sources":["fixture-original.ts"],"sourcesContent":["original fixture source"],"mappings":""}')
                elif path == '/fixture.css':
                    route.fulfill(content_type='text/css', body='body { --fixture-style: blue; }')
                else:
                    redirect = ''
                    if path.startswith('/branch/'):
                        branch_count[0] += 1
                        redirect = '<script>history.replaceState({},"","/c/diagnostic-branch-' + str(branch_count[0]) + '")</script>'
                    body = BODY.replace('REPLACE_ROUTE', redirect).replace('</head>', '<script src="/fixture.js"></script><link rel="stylesheet" href="/fixture.css"></head>')
                    route.fulfill(content_type='text/html', body=body)

            context.route('https://chatgpt.com/**', site)
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
            extension_id = worker.url.split('/')[2]
            worker.evaluate("url=>chrome.storage.session.set({chatgo_diagnostic_receiver_url:url})", f'http://127.0.0.1:{receiver.server_port}')
            workspace = context.new_page()
            workspace.goto(f'chrome-extension://{extension_id}/src/options/index.html')
            source = context.new_page()
            source.goto('https://chatgpt.com/c/diagnostic-source')
            source.evaluate('''()=>{document.querySelector('main').__reactFiber$fixture={memoizedProps:{
              conversationId:'diagnostic-source',virtualState:{sentinel:Symbol.for('react.memo_cache_sentinel'),counter:42n}}}}''')
            panel = source.locator('#chatgo-floating-host')
            panel.get_by_role('button', name=re.compile('^(打开 ChatGo|ChatGo)$')).click()
            check(panel.get_by_role('button', name='诊断中心', exact=True).count() == 0,
                  'diagnostics: entry stays hidden before double-click')
            panel.get_by_role('heading', name='ChatGo', exact=True).dblclick()
            source.get_by_text('尚未启用', exact=True).wait_for()
            unattached = worker.evaluate('''async()=>{const tab=(await chrome.tabs.query({url:'https://chatgpt.com/c/diagnostic-source'}))[0];
              try{await chrome.debugger.sendCommand({tabId:tab.id},'Page.getFrameTree');return false}catch{return true}}''')
            check(unattached,
                  'diagnostics: opening the hidden center does not attach a debugger')
            check(panel.get_by_role('button', name='诊断中心', exact=True).count() == 0,
                  'diagnostics: double-click remains the only entry after unlocking')
            pages_before = len(context.pages)
            source.get_by_role('button', name='采集并保存诊断', exact=True).click()
            source.wait_for_function('''()=>Array.from(document.querySelector('#chatgo-floating-host').shadowRoot.querySelectorAll('button')).some(button=>button.textContent.includes('采集并保存诊断')&&!button.disabled)''', timeout=30000)

            initial = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(initial['data']['result']['phase'] in ('saved','partial') and len(context.pages) == pages_before,
                  'diagnostics: one click saves to the workspace with no picker or extra page')

            source.evaluate('''async()=>{
              console.error('diagnostic-console-fixture',{original:'raw-console-value'});
              await fetch('/backend-api/diagnostic-fixture',{method:'POST',headers:{'X-Raw-Request':'preserved'},body:'original-request-body'});
              await fetch('/large-response');
            }''')
            source.evaluate('''async url=>await new Promise((resolve,reject)=>{const socket=new WebSocket(url);
              socket.onopen=()=>socket.send('original-frame');socket.onmessage=e=>{window.fixtureFrame=e.data;socket.close();resolve()};socket.onerror=()=>reject(new Error('fixture socket failed'))})''', socket_url)
            source.evaluate("async url=>{await (await fetch(url)).text()}", socket_url.replace('wss:', 'https:').replace('/fixture-socket', '/fixture-events'))
            source.get_by_role('button', name='采集并保存诊断', exact=True).click()
            source.wait_for_function('''()=>Array.from(document.querySelector('#chatgo-floating-host').shadowRoot.querySelectorAll('button')).some(button=>button.textContent.includes('采集并保存诊断')&&!button.disabled)''', timeout=30000)
            # A separate extension page is also a real extension message sender.
            workspace.wait_for_load_state()
            status = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(status['ok'] and status['data']['session'], 'diagnostics: capture session is accessible from the workspace page')
            session_id = status['data']['session']['id']
            files = workspace.evaluate(READ_FILES, session_id)
            events = '\n'.join(file['text'] for file in files if file['path'] == 'events/events.jsonl')
            check('original-request-body' in events and 'X-Raw-Request' in events and 'raw-console-value' in events,
                  'diagnostics: original request, headers and console payload are preserved locally')
            check(any('unaltered-response' in file['text'] for file in files if file['path'].endswith('response.body')),
                  'diagnostics: response bodies are captured by the real debugger connection')
            large = next((file for file in files if file['text'] == large_body), None)
            check(large is not None, 'diagnostics: large response body is available after capture checkpoint')
            check(large['chunks'] > 1 and large['bytes'] == len(large_body.encode()),
                  'diagnostics: large UTF-8 responses retain every byte across storage chunks')
            check(any(file['path'].endswith('page.html') and 'First reference' in file['text'] for file in files)
                  and any(file['path'].endswith('runtime.json') for file in files),
                  'diagnostics: HTML, DOM markers and read-only runtime probes are saved')
            runtime_files = [json.loads(file['text']) for file in files if file['path'].endswith('runtime.json')]
            check(any('react.memo_cache_sentinel' in json.dumps(row) and 'bigint' in json.dumps(row) for row in runtime_files),
                  'diagnostics: React symbols and BigInt are serialized through real CDP without by-value failure')
            check(any(file['path'].startswith('assets/') and 'fixtureLoaded' in file['text'] for file in files)
                  and any(file['path'].endswith('.css') and '--fixture-style' in file['text'] for file in files),
                  'diagnostics: loaded frontend JS and CSS sources are saved')
            check(any(file['path'].endswith('.map') and 'fixture-original.ts' in file['text'] for file in files),
                  'diagnostics: available source maps are included with frontend code')
            check('original-frame' in events and 'echo:original-frame' in events,
                  'diagnostics: WebSocket frames retain both directions')
            streamed = next((file for file in files if file['text'] == 'data: first 原始片段\n\ndata: second 原始片段\n\n'), None)
            check(streamed is not None, 'diagnostics: SSE chunks retain their original UTF-8 bytes and order')
            check(posts[0] == 1, 'diagnostics: snapshot never replays the recorded POST request')

            # Closing just the floating panel must not end its browser-side capture.
            source.get_by_role('button', name='关闭', exact=True).click()
            before = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(any(tab['active'] for tab in before['data']['session']['tabs']), 'diagnostics: closing the panel keeps recording active')

            # Open a real ChatGo branch through the same selection action used by users.
            source.bring_to_front()
            source.evaluate('''()=>{const p=document.querySelector('p');p.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));
              const range=document.createRange();range.selectNodeContents(p);getSelection().removeAllRanges();getSelection().addRange(range);
              document.dispatchEvent(new Event('selectionchange'));p.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));}''')
            with context.expect_page() as opened:
                source.get_by_role('button', name='对话分支', exact=True).click()
            branch = opened.value
            branch.wait_for_url('**/c/diagnostic-branch-1')
            branch.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("First reference")')
            joined = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(len(joined['data']['session']['tabs']) == 2,
                  'diagnostics: a new ChatGo branch automatically joins its source capture')
            source.bring_to_front()
            source.evaluate('''()=>{const p=document.querySelector('[data-chatgpt-selection-message-id="assistant-2"] p');
              p.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));const range=document.createRange();range.selectNodeContents(p);
              getSelection().removeAllRanges();getSelection().addRange(range);document.dispatchEvent(new Event('selectionchange'));
              p.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));}''')
            source.get_by_role('button', name='对话分支', exact=True).click()
            branch.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("Second reference")')
            reused = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(branch_count[0] == 1 and len(reused['data']['session']['tabs']) == 2,
                  'diagnostics: reused branches stay in the same capture without duplicate attachment')
            unrelated = context.new_page()
            unrelated.goto('https://chatgpt.com/c/unrelated')
            unchanged = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(len(unchanged['data']['session']['tabs']) == 2,
                  'diagnostics: unrelated tabs are not silently enrolled')
            branch.close()
            workspace.wait_for_function("async()=>{const s=await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'});return s.data.session.tabs.filter(tab=>tab.active).length===1}")
            check(True, 'diagnostics: closing one enrolled tab ends only its own capture')
            stopped = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STOP'})")
            check(stopped['ok'] and stopped['data']['phase'] == 'stopped' and all(not tab['active'] for tab in stopped['data']['session']['tabs']),
                  'diagnostics: stop detaches all enrolled tabs and retains the captured session')
            source.evaluate("async()=>{console.log('disabled-capture-fixture');await fetch('/not-recorded')}")
            after_stop = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(after_stop['data']['bytes'] == stopped['data']['bytes'], 'diagnostics: disabled capture records no new raw traffic or console data')

            before_save = set(receiver_root.iterdir())
            saved = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_SAVE'})")
            check(saved['ok'] and saved['data']['result']['phase'] in ('saved','partial'),
                  'diagnostics: explicit retry also uses the default workspace writer')
            exported_directory = Path(saved['data']['result']['directory'])
            manifest = json.loads((exported_directory / 'manifest.json').read_text())
            large_file = next(file for file in manifest['files'] if file['bytes'] > 2000000 and file['path'].endswith('response.body'))
            check((exported_directory / large_file['path']).read_text() == large_body and manifest['session']['id'] == session_id,
                  'diagnostics: real workspace files retain the complete large response')
            saved_again = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_SAVE'})")
            check(saved_again['data']['result']['directory'] != str(exported_directory)
                  and len(set(receiver_root.iterdir()) - before_save) == 2,
                  'diagnostics: repeated default saves never overwrite earlier captures')
            # Make a stored chunk unavailable and verify the writer reports partial.
            workspace.evaluate('''async sessionId=>{
              const db=await new Promise(resolve=>{const request=indexedDB.open('chatgo-local-diagnostics',1);request.onsuccess=()=>resolve(request.result)});
              const files=await new Promise(resolve=>{const r=db.transaction('files').objectStore('files').index('sessionId').getAll(sessionId);r.onsuccess=()=>resolve(r.result)});
              const file=files.find(item=>item.path.endsWith('response.body'));const tx=db.transaction('chunks','readwrite');tx.objectStore('chunks').delete([file.id,0]);
              await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=reject});db.close();
            }''', session_id)
            partial = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_SAVE'})")
            check(partial['data']['result']['phase'] == 'partial' and any('诊断数据块缺失' in error for error in partial['data']['result']['errors']),
                  'diagnostics: incomplete local saves are reported instead of being called successful')
            workspace.evaluate("()=>chrome.storage.session.set({chatgo_diagnostic_receiver_url:'http://127.0.0.1:1'})")
            unavailable = workspace.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_SAVE'})")
            check(unavailable['data']['result']['phase'] == 'failed' and len(context.pages) >= pages_before,
                  'diagnostics: receiver failure retains data and never opens a directory picker')
            workspace.evaluate("url=>chrome.storage.session.set({chatgo_diagnostic_receiver_url:url})", f'http://127.0.0.1:{receiver.server_port}')
        finally:
            context.close()
            socket_server.shutdown()
            socket_server.server_close()

        # A new browser session retains local archives and directory choice, but
        # must never auto-enable the debugger again.
        context = playwright.chromium.launch_persistent_context(folder, channel='chromium', headless=True, args=args)
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
            extension_id = worker.url.split('/')[2]
            page = context.new_page()
            page.goto(f'chrome-extension://{extension_id}/src/options/index.html')
            status = page.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(status['ok'] and status['data']['phase'] == 'idle' and not status['data']['joined'],
                  'diagnostics: browser restart defaults to disabled while archives remain local')
            check(status['data']['session']['id'] == session_id,
                  'diagnostics: local archives remain available after browser restart')
            context.route('https://chatgpt.com/**', site)
            worker.evaluate('''()=>{globalThis.fixtureAttach=chrome.debugger.attach;
              chrome.debugger.attach=async()=>{throw new Error('fixture debugger conflict')}}''')
            conflict_page = context.new_page()
            conflict_page.goto('https://chatgpt.com/c/conflict')
            conflict_panel = conflict_page.locator('#chatgo-floating-host')
            conflict_panel.get_by_role('button', name=re.compile('^(打开 ChatGo|ChatGo)$')).click()
            conflict_panel.get_by_role('heading', name='ChatGo', exact=True).dblclick()
            conflict_page.get_by_role('button', name='采集并保存诊断', exact=True).click()
            conflict_page.get_by_text(re.compile('无法启用页面诊断')).wait_for()
            conflict_status = page.evaluate("async()=>await chrome.runtime.sendMessage({type:'DIAGNOSTICS_STATUS'})")
            check(not conflict_status['data']['joined'] and all(not tab['active'] for tab in conflict_status['data']['session']['tabs']),
                  'diagnostics: debugger attachment conflicts show an error and leave no active target')
            worker.evaluate('()=>{chrome.debugger.attach=globalThis.fixtureAttach}')
        finally:
            context.close()
