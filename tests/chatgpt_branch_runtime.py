"""Packaged MV3 extension regressions against local ChatGPT-shaped pages."""
import json
import tempfile
from urllib.parse import urlparse


BODY = r'''<!doctype html><html><head><style>
body {font:16px sans-serif;padding:30px} section {margin:20px} [contenteditable] {min-height:40px;border:1px solid #ccc}
</style></head><body><main id="main">
<section data-turn-key="user-1"><div data-chatgpt-selection-message-id="assistant-1"><p>First reference</p></div></section>
<section data-turn-key="user-2"><div data-chatgpt-selection-message-id="assistant-2"><p>Second reference</p></div></section>
</main><form data-chatgpt-composer><div data-composer-markdown contenteditable="true"></div></form>
<div style="display:inline-flex;height:32px"><button>Ask ChatGPT</button><button>Start writing</button></div>
<script>
window.addEventListener('message',e=>{
 if(e.data?.type==='chatgo:attach-native-quote')window.postMessage({source:'chatgo-page',type:'chatgo:attach-native-quote-result',
 id:e.data.id,ok:false},location.origin);
});
</script>REPLACE_ROUTE</body></html>'''


def run_extension(playwright, root, check):
    extension = str(root / 'dist')
    with tempfile.TemporaryDirectory(prefix='chatgo-mv3-') as folder:
        context = playwright.chromium.launch_persistent_context(
            folder, channel='chromium', headless=True,
            args=['--disable-extensions-except=' + extension, '--load-extension=' + extension])
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
            worker.evaluate('''async()=>{await chrome.storage.local.set({floatingPanelEnabled:false,
                conversationNavigatorEnabled:false,formulaCopierEnabled:false});}''')
            counter = [0]

            def route_site(route):
                parsed = urlparse(route.request.url)
                script = ''
                if parsed.path.startswith('/branch/'):
                    counter[0] += 1
                    destination = '/c/branch-' + str(counter[0]) + ('?' + parsed.query if parsed.query else '')
                    script = '<script>history.replaceState({}, "", ' + json.dumps(destination) + ')</script>'
                route.fulfill(content_type='text/html', body=BODY.replace('REPLACE_ROUTE', script))

            context.route('https://chatgpt.com/**', route_site)
            source = context.new_page()
            source.goto('https://chatgpt.com/c/source')

            def quote(page, message='assistant-1', scope='chat'):
                page.bring_to_front()
                page.wait_for_selector('.chatgo-branch-root', state='attached')
                page.evaluate('''id=>{
                    const p=document.querySelector('[data-chatgpt-selection-message-id="'+id+'"] p');
                    p.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));
                    const range=document.createRange();range.selectNodeContents(p);
                    const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
                    document.dispatchEvent(new Event('selectionchange'));
                    p.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));
                }''', message)
                page.get_by_role('button', name='工作分支' if scope == 'work' else '对话分支', exact=True).click()

            with context.expect_page() as opened:
                quote(source)
            branch = opened.value
            branch.wait_for_url('**/c/branch-1')
            editor = branch.locator('[data-composer-markdown]')
            branch.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("First reference")')
            editor.fill('Existing draft')
            quote(source, 'assistant-2')
            branch.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("Second reference")')
            check(counter[0] == 1 and editor.inner_text().startswith('Existing draft'),
                  'packaged MV3: second selection activates the existing branch and appends to its draft')
            branch_url = branch.url
            branch.close()
            with context.expect_page() as reopened:
                quote(source)
            branch = reopened.value
            branch.wait_for_url(branch_url)
            branch.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("First reference")')
            check(counter[0] == 1, 'packaged MV3: closed branch reopens its saved conversation URL')

            with context.expect_page() as child:
                quote(branch, 'assistant-2')
            child_page = child.value
            child_page.wait_for_url('**/c/branch-2')
            child_page.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("Second reference")')
            check(child_page.url != branch.url, 'packaged MV3: selection inside a branch creates its own child branch')

            with context.expect_page() as work:
                quote(source, scope='work')
            work_page = work.value
            work_page.wait_for_url('**/c/branch-3?surface=work')
            work_page.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("First reference")')
            quote(source, 'assistant-2', 'work')
            work_page.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("Second reference")')
            check(counter[0] == 3, 'packaged MV3: work branch reuses separately from the conversation branch')

            source.evaluate('''()=>{
                const turn=document.createElement('section');turn.dataset.turnKey='user-3';
                turn.innerHTML='<div data-chatgpt-selection-message-id="assistant-3"><p>New answer</p></div>';
                document.querySelector('main').append(turn);
            }''')
            with context.expect_page() as advanced:
                quote(source, 'assistant-1')
            advanced_page = advanced.value
            advanced_page.wait_for_url('**/c/branch-4')
            advanced_page.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("First reference")')
            quote(source, 'assistant-2')
            advanced_page.wait_for_function('document.querySelector("[data-composer-markdown]").textContent.includes("Second reference")')
            check(counter[0] == 4, 'packaged MV3: a new mainline node creates a replacement branch that subsequent selections reuse')
            links = worker.evaluate('''async()=> (await chrome.storage.local.get('chatgo_chatgpt_branch_links')).chatgo_chatgpt_branch_links''')
            check(len(links) == 3 and all('reference' not in json.dumps(link) for link in links),
                  'packaged MV3: persisted source, child and work associations contain metadata only')
        finally:
            context.close()
