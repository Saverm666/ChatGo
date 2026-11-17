"""Regressions derived from locally captured ChatGPT frontend shapes (no account data)."""


def run_captured(browser, output, new_page, load, check):
    # Captured 2026-11 shape: URL has a server ID while the mounted draft uses a local ID.
    for scenario in ['local-native', 'local-fallback', 'local-remount-fallback', 'foreign-local']:
        page = new_page(browser, '<main data-chatgpt-conversation-selection-target="local-chatgpt:fixture"></main>'
                        '<div data-app-shell-active-page="true"><div data-map-composer-conversation="local-chatgpt:fixture">'
                        '<form data-chatgpt-composer><div data-composer-markdown contenteditable="true"><b>Existing draft</b></div>'
                        '</form></div></div>')
        load(page, output, 'branch', 'adapter', 'bridge')
        selected = page.evaluate("()=>{branchTest.init(adapterTest);return !!branchTest.composer()}")
        check(selected, scenario + ': local draft composer is found after server URL assignment')
        result = page.evaluate('''async scenario=>{
          const form=document.querySelector('form');let entries=[],adds=0,removes=0;
          const mapped={memoizedProps:{conversationId:scenario==='foreign-local'?'elsewhere':'destination'}};
          const owner={return:mapped,memoizedProps:{conversationId:'local-chatgpt:fixture'}};
          function publish(){Object.assign(owner.memoizedProps,{selectedTextAttachments:entries,
            onAddSelectedTextAttachment(text){
              adds++;entries=[...entries,{id:'local-quote-'+adds,text}];publish();
              if(scenario==='local-native'){
                const card=document.createElement('span');card.textContent=text;
                card.__reactFiber$fixture={return:{key:'local-quote-'+adds}};form.append(card);
              }
              if(scenario==='local-remount-fallback'){
                const editor=form.querySelector('[contenteditable]');editor.replaceWith(editor.cloneNode(true));
              }
            },onSelectedTextAttachmentRemove(id){removes++;entries=entries.filter(e=>e.id!==id);publish()}})}
          publish();form.__reactFiber$fixture={return:owner};
          bridgeTest.setLegacy(null);
          let task={id:'local-task',status:'pending',draft:{text:'> New quote',sourceTurnId:'source',createdAt:Date.now(),
            nativeQuote:{label:'New quote',markdown:'New quote'}}};
          let failed=0,success=0;
          window.chrome={runtime:{onMessage:{addListener:()=>{},removeListener:()=>{}},sendMessage:async m=>{
            if(m.type==='PULL_CHATGPT_BRANCH_TASK')return {ok:true,data:task};
            if(m.type==='ACK_CHATGPT_BRANCH_TASK'){
              if(m.status==='success'){success++;task=success===1&&scenario==='local-native'?{...task,id:'local-task-2'}:null}else{failed++;task.status='failed'};
              return {ok:true};
            }return {ok:true};
          }}};
          branchTest.startConsumer();
          const deadline=Date.now()+6000;
          while(success<(scenario==='local-native'?2:1)&&!failed&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
          return {adds,removes,entries:entries.length,success,failed,text:form.querySelector('[contenteditable]').textContent};
        }''', scenario)
        if scenario == 'local-native':
            check(result == dict(adds=2, removes=0, entries=2, success=2, failed=0, text='Existing draft'),
                  'reused local-ID branch: mounted native callback attaches consecutive quotes and confirms delivery')
        elif scenario == 'foreign-local':
            check(result == dict(adds=0, removes=0, entries=0, success=0, failed=1, text='Existing draft'),
                  'foreign local draft: ownership mismatch cancels native callbacks and Markdown insertion')
        else:
            check(result['success'] == 1 and result['entries'] == 0 and result['text'].count('> New quote') == 1,
                  scenario + ': unavailable native quote falls back once while preserving the existing draft')
        page.close()

    page = new_page(browser)
    load(page, output, 'bridge', 'nav', 'adapter')
    page.evaluate('''()=>{
      const main=document.querySelector('main');
      main.setAttribute('data-chatgpt-conversation-selection-target','destination');
      const entries=Array.from({length:40},(_,i)=>({turnKey:'user-'+i,
        turn:{items:[{type:'user-message',message:'Question '+i},{type:'assistant-message'}],messageIds:['user-'+i,'assistant-'+i]}}));
      window.nativeScrolls=[];
      const mount=key=>{main.innerHTML='<section data-turn-key="'+key+'"><div data-user-message-bubble>Mounted '+key+'</div></section>'};
      const api={getEntryGeometry(){},async scrollToKey(key){nativeScrolls.push(key);mount(key)}};
      const owner={memoizedProps:{conversationId:'destination',entries},memoizedState:{memoizedState:api}};
      main.__reactFiber$fixture={return:owner};window.fixtureOwner=owner;window.fixtureMount=mount;
      mount('user-39');
      // A second, mounted conversation must never contribute nodes.
      const other=document.createElement('aside');other.setAttribute('data-chatgpt-conversation-selection-target','elsewhere');
      other.innerHTML='<section data-turn-key="foreign"><div data-user-message-bubble>Foreign question</div></section>';document.body.append(other);
      navTest.enable(adapterTest);
    }''')
    page.wait_for_function('document.querySelector("#chatgo-conversation-navigator")?.shadowRoot.querySelectorAll(".item").length===40')
    page.evaluate('document.querySelector("#chatgo-conversation-navigator").shadowRoot.querySelector(".item").click()')
    page.wait_for_function('nativeScrolls[0]==="user-0"')
    check(page.evaluate('document.querySelector("[data-turn-key=user-0]")!==null'),
          'captured virtual list: complete 40-node navigation jumps to an unmounted turn via native API')
    page.wait_for_timeout(250)
    check(page.evaluate('document.querySelector("#chatgo-conversation-navigator").shadowRoot.querySelectorAll(".item").length===40'),
          'captured virtual list: scrolling and unmounting DOM do not remove other questions')
    page.evaluate('history.pushState({},"","/c/elsewhere")')
    page.wait_for_timeout(250)
    check(page.evaluate('!document.querySelector("#chatgo-conversation-navigator")'),
          'conversation switch: old committed React entries cannot populate the new route')
    page.evaluate('''()=>{
      const main=document.querySelector('main');main.setAttribute('data-chatgpt-conversation-selection-target','elsewhere');
      fixtureOwner.memoizedProps={conversationId:'elsewhere',entries:[{turnKey:'new-1',turn:{items:[{type:'user-message',message:'New one'}]}},
        {turnKey:'new-2',turn:{items:[{type:'user-message',message:'New two'}]}}]};
      fixtureMount('new-2');
    }''')
    page.wait_for_function('document.querySelector("#chatgo-conversation-navigator")?.shadowRoot.querySelectorAll(".item").length===2')
    check(page.evaluate('document.querySelector("#chatgo-conversation-navigator").shadowRoot.textContent.includes("New one")'),
          'conversation switch: only the newly committed conversation populates navigation')
    page.close()

    for scenario in ['reuse', 'remount', 'shared-subtree', 'missing-preview', 'route-change']:
        page = new_page(browser)
        load(page, output, 'bridge')
        result = page.evaluate('''async scenario=>{
          const form=document.querySelector('form'),editor=form.querySelector('[contenteditable]');editor.innerHTML='<b>Existing draft</b>';
          let entries=[{id:'old',text:'Previous quote'}],added=0,removed=[];
          const owner={memoizedProps:{}};form.__reactFiber$fixture={return:owner};
          const rootState={},previousRoot={stateNode:rootState},currentRoot={stateNode:rootState};
          if(scenario==='shared-subtree'){
            previousRoot.alternate=currentRoot;currentRoot.alternate=previousRoot;
            previousRoot.child=currentRoot.child=owner;owner.return=previousRoot;
            owner.alternate={return:currentRoot,memoizedProps:{selectedTextAttachments:[]},alternate:owner};
            rootState.current=previousRoot;
          }
          function publish(){owner.memoizedProps={selectedTextAttachments:entries,
            onAddSelectedTextAttachment(text){
              entries=[...entries,{id:'quote-'+(++added),text}];publish();
              if(scenario==='shared-subtree')rootState.current=currentRoot;
              if(scenario==='remount'){const editor=form.querySelector('[contenteditable]');editor.replaceWith(editor.cloneNode(true))}
              if(scenario==='route-change')history.pushState({},'','/c/other');
              if(scenario!=='missing-preview'){
                const card=document.createElement('span');card.textContent=text;card.__reactFiber$fixture={return:{key:'quote-'+added}};form.append(card);
              }
            },onSelectedTextAttachmentRemove(id){removed.push(id);entries=entries.filter(entry=>entry.id!==id);publish()}}}
          publish();
          async function attach(id){return await new Promise(resolve=>{
            function receive(event){if(event.data?.type==='chatgo:attach-native-quote-result'&&event.data.id===id){window.removeEventListener('message',receive);resolve(event.data)}}
            window.addEventListener('message',receive);
            window.postMessage({source:'chatgo-content',type:'chatgo:attach-native-quote',id,messageId:'source',
              label:'New quote',markdown:'New quote',pageUrl:location.href,expiresAt:Date.now()+2600},location.origin)
          })}
          const first=await attach('first');
          const second=scenario==='reuse'?await attach('second'):null;
          return {first,second,entries,removed,text:form.querySelector('[contenteditable]').innerHTML};
        }''', scenario)
        if scenario in ['reuse', 'remount', 'shared-subtree']:
            check(result['first']['ok'] and result['text'] == '<b>Existing draft</b>' and result['entries'][0]['id'] == 'old',
                  'native composer ' + scenario + ': callback adds native card while preserving draft and existing references')
            if scenario == 'reuse':
                check(result['second']['ok'] and len(result['entries']) == 3,
                      'native composer reuse: a second reference uses the mounted composer callback again')
        else:
            check(not result['first']['ok'] and len(result['entries']) == 1 and result['removed'] == ['quote-1'],
                  'native composer ' + scenario + ': unconfirmed insertion rolls back only its new reference')
        page.close()

    page = new_page(browser, '<main></main>' + ''.join(
        '<div data-app-shell-active-page="' + active + '"><div data-map-composer-conversation="' + owner + '">'
        '<form data-chatgpt-composer><div id="' + name + '" data-composer-markdown contenteditable="true">' + text + '</div></form></div></div>'
        for active, owner, name, text in [('false','old','hidden-old','Hidden old draft'),
            ('true','unrelated','wrong-owner','Other draft'),('true','destination','correct','Current draft')]))
    load(page, output, 'branch', 'adapter', 'bridge')
    result = page.evaluate('''async()=>{
      branchTest.init(adapterTest);
      const selected=branchTest.composer().id;
      const editor=document.querySelector('#correct'),form=editor.closest('form');let entries=[];
      const owner={memoizedProps:{}};form.__reactFiber$fixture={return:owner};
      function publish(){owner.memoizedProps={selectedTextAttachments:entries,
        onAddSelectedTextAttachment(text){entries=[...entries,{id:'current-quote',text}];publish();
          const card=document.createElement('span');card.textContent=text;card.__reactFiber$fixture={return:{key:'current-quote'}};form.append(card)},
        onSelectedTextAttachmentRemove(id){entries=entries.filter(entry=>entry.id!==id);publish()}}}
      publish();
      const response=await new Promise(resolve=>{window.addEventListener('message',function receive(e){
        if(e.data?.type==='chatgo:attach-native-quote-result'){window.removeEventListener('message',receive);resolve(e.data)}});
        window.postMessage({source:'chatgo-content',type:'chatgo:attach-native-quote',id:'multiple-composers',messageId:'source',
          label:'Reference',markdown:'Reference',pageUrl:location.href,expiresAt:Date.now()+2600},location.origin)});
      return {selected,ok:response.ok,entries,texts:['hidden-old','wrong-owner','correct'].map(id=>document.getElementById(id).textContent)};
    }''')
    check(result['selected'] == 'correct' and result['ok'] and len(result['entries']) == 1 and
          result['texts'] == ['Hidden old draft','Other draft','Current draft'],
          'cached multi-conversation page: both worlds use the active matching composer and preserve all drafts')
    page.close()

    page = new_page(browser)
    load(page, output, 'bridge')
    runtime_source = '''
      const marker="chatgpt-global",binding={},uuid={a:()=>"retained-native-card"};
      function add(e,t,n,a,r,i){let o=n.trim();0!==o.length&&e.set(binding,t,e=>[...e,{id:uuid.a(),text:null==a?o:n,source:a,sourceMessageId:r,sourceOccurrence:i}])}
      const exports=Object.defineProperties({}, {global:{get:()=>marker},add:{get:()=>add},list:{get:()=>binding}});
      export const __webpack_require__={c:{Current:{exports}}};
    '''
    page.route('https://chatgpt.com/cdn/assets/retained-runtime.js', lambda route: route.fulfill(content_type='text/javascript', body=runtime_source))
    page.route('https://chatgpt.com/cdn/assets/removed-startup.js', lambda route: route.fulfill(content_type='text/javascript',
        body='import {__webpack_require__} from "./retained-runtime.js";window.startupReady=!!__webpack_require__;'))
    result = page.evaluate('''async()=>{
      const script=document.createElement('script');script.type='module';script.src='/cdn/assets/removed-startup.js';
      await new Promise((resolve,reject)=>{script.onload=resolve;script.onerror=reject;document.head.append(script)});
      await new Promise(resolve=>setTimeout(resolve,60));script.remove();performance.clearResourceTimings();
      const form=document.querySelector('form');let entries=[];
      const scope={scope:{__scopeBrand:'AppScope'},get:()=>entries,set:(_binding,_key,update)=>{
        entries=update(entries);
        if(entries.length){const card=document.createElement('span');card.textContent='Reference';
          card.__reactFiber$fixture={return:{key:entries[0].id}};form.append(card)}
      }};
      form.__reactFiber$fixture={memoizedState:{memoizedState:{current:scope}}};
      return await new Promise(resolve=>{window.addEventListener('message',function receive(e){
        if(e.data?.type==='chatgo:attach-native-quote-result'){window.removeEventListener('message',receive);resolve({ok:e.data.ok,ids:entries.map(entry=>entry.id)})}});
        window.postMessage({source:'chatgo-content',type:'chatgo:attach-native-quote',id:'removed-startup',messageId:'source',
          label:'Reference',markdown:'Reference',pageUrl:location.href,expiresAt:Date.now()+2600},location.origin)})
    }''')
    check(result == {'ok': True, 'ids': ['retained-native-card']},
          'long-lived reused page: native references still work after startup scripts and resource timings disappear')
    page.close()
