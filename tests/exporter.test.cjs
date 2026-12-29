'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { environment, JSDOM, JSZip } = require('./fixtures.cjs');
const { setTimeout: sleep } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const base = { purpose:'memory', mode:'personal', online:false, uniqueOnly:true, account:'space1',
    formats:['json','reader','agent','md','uploads','generated','images'], output:'zip' };
async function until(fn) {
    for (let i=0; i<400; i++) { if (fn()) return; await sleep(20); }
    assert.fail('Expected UI state did not appear: ' + fn);
}
function scenario(t, fetch) {
    const env = environment(fetch);
    t.after(() => env.w.close());
    return env;
}
const body = (id, suffix, time=1000) => {
    const mapping = {};
    let parent = null;
    function add(mid, role, text, metadata = {}) {
        const message = { id:mid, create_time:1234 + Object.keys(mapping).length,
            author:{ role }, metadata, content:{ content_type:'text', parts:[text] } };
        mapping[mid] = { id:mid, message, parent, children:[] };
        if (parent) mapping[parent].children.push(mid);
        parent = mid;
    }
    add('question','user','我想保留这段文字 </script><b>输入</b>');
    add('answer','assistant','[计划](sandbox:/mnt/data/方案(修改版).pdf)');
    if (suffix) add('new-' + id,'user',suffix);
    return { conversation_id:id, mapping, create_time:time, update_time:time+100, current_node:parent, title:'对话 ' + id };
};
const entry = data => ({ id:data.conversation_id, title:data.title, readBody:async () => data, offlineOnly:true });
function disk(name='ChatGPT-test', store=new Map(), prefix='', onWrite) {
    return { name, store,
        async getDirectoryHandle(child) { return disk(child, store, prefix+child+'/', onWrite); },
        async removeEntry(child) { store.delete(prefix+child); },
        async getFileHandle(child,{ create }={}) {
            const key = prefix + child;
            if (!create && !store.has(key)) throw Error('missing');
            return { getFile:async () => new Blob([store.get(key)]), async createWritable(){
                let data;
                return { write:async value => { data = Buffer.from(value); }, abort:async () => {},
                    close:async () => { store.set(key,data); onWrite?.(key, data); } };
            } };
        } };
}
async function legacyZip() {
    const zip = new JSZip();
    const data = body('original');
    const other = body('branch','这条新增',1200);
    other.is_archived = true;
    for (const b of [data, other]) {
        const prefix = '项目/' + b.title;
        zip.file(prefix + '.json', JSON.stringify(b));
        zip.file(prefix + '.md', '# User');
    }
    zip.file('项目/' + data.title + '_files/方案(修改版).pdf','fixture');
    zip.file('attachment-export-report.json', JSON.stringify({conversations:[
        {conversation_id:'original',downloaded:[{messageId:'answer',name:'方案(修改版).pdf',kind:'sandbox',
            reference_key:'sandbox:answer:sandbox:/mnt/data/方案(修改版).pdf'}]},
        {conversation_id:'branch',failures:[{kind:'sandbox',message_id:'answer',sandbox_path:'sandbox:/mnt/data/方案(修改版'}]}]}));
    zip.file('export-error-report.json', JSON.stringify({issues:[{conversation_id:'unavailable',title:'未读取',stage:'fetch'}]}));
    zip.file('损坏.md','x');
    zip.file('损坏.json','{broken');
    return zip.generateAsync({type:'blob',compression:'DEFLATE'});
}
test('Balanced sandbox links, pure uploads, suggestions and selected-set ownership',async t => {
    const {api}=scenario(t);
    assert.equal(api.sandboxLinks('[x](sandbox:/foo(1)(2).pdf)')[0].path,'sandbox:/foo(1)(2).pdf');
    assert.equal(api.sandboxLinks('[x](<sandbox:/foo (1).pdf>)')[0].path,'sandbox:/foo (1).pdf');
    const a=body('a'), b=body('b','新增',1300);
    const ea=entry(a), eb=entry(b);
    await api.enrich(ea,a); await api.enrich(eb,b);
    assert.equal(api.branchStats([eb,ea]).get('b').newChars,2);
    assert.equal(api.branchStats([eb]).get('b').newTurns,2);
    assert.equal(api.branchStats([ea,eb]).get('a').childIds[0],'b');
    a.mapping.answer.message.content.parts=['OK'];
    a.mapping.question.message.content.parts=['短'];
    await api.enrich(ea,a);
    assert.equal(api.suggestion(ea),'建议排除');
    assert.equal(api.suggestion(ea,0),'建议保留');
    a.mapping.question.message.content.parts=[''];
    a.mapping.question.message.metadata.attachments=[{id:'file-x',name:'图.png'}];
    await api.enrich(ea,a);
    assert.equal(ea.metrics.userChars,0);
    assert.equal(ea.metrics.uploads,1);
    assert.equal(ea.metrics.turns,1);
    assert.equal(api.suggestion(ea),'建议保留');
    const conflict=new Map([['k',[{id:'a',read:async()=>Buffer.from('a')},{id:'b',read:async()=>Buffer.from('b')}]]]);
    assert.equal(await api.readDonor(conflict,'k','c'),null);
});
test('Home -> repair -> filters -> preview -> ZIP -> reader -> re-open as repair',async t=>{
    const {w,api,$,downloaded}=scenario(t);
    const file=await legacyZip();
    w.HTMLInputElement.prototype.click = function(){
        if(this.type==='file'){Object.defineProperty(this,'files',{value:[file]});this.onchange();}
        else w.HTMLElement.prototype.click.call(this);
    };
    w.ChatGPTExporter.showDialog();
    $('[data-purpose=repair]').click();
    $('#g-f-agent').click();
    $('#export-all-btn').click();
    await until(() => $('.g-row'));
    assert.match($('#g-warning').textContent,/损坏/);
    assert.equal(w.document.querySelectorAll('.g-row').length,3);
    function set(id,value) { const input=$('#g-'+id);input.value=value;input.dispatchEvent(new w.Event('input')); }
    set('min-turns',99);
    assert.equal($('.g-row input').value,'unavailable');
    set('min-turns',0);set('archived','archived');
    assert.equal(w.document.querySelectorAll('.g-row').length,2);
    set('archived','all');set('repair','local');
    assert.equal($('.g-row input').value,'branch');
    $('.g-row button').click();
    await until(()=>$('#g-view'));
    assert.match($('#g-preview').textContent,/共享历史/);
    $('#g-view').value='mine';$('#g-view').onchange();
    assert.match($('#g-preview').textContent,/这条新增/);
    assert.equal($('#g-preview b'),null);
    $('#g-pin').click();
    set('repair','all');set('search','original');
    assert.match($('#g-selection').textContent,/筛选外 1/);
    $('#g-all').click();
    $('#g-export').click();
    await until(()=>$('.gre-task-title') && !api.active);
    assert.equal(downloaded.length,1,$('.gre-task-body').textContent);
    const file2=downloaded[0];
    const archive=await api.openBackup(file2);
    const report=await archive.json('备份清单.json');
    assert.equal(report.records.length,2);
    assert.equal(report.records.filter(r=>r.status==='complete').length,2);
    assert.equal(new Set(report.records.map(r=>r.files[0].path)).size,1);
    const b=report.records.find(r=>r.id==='branch');
    assert.equal(b.files[0].via,'shared');
    assert.equal(b.files[0].from,'original');
    const projection=await archive.json(b.agent);
    assert.equal(projection.messages.filter(m=>m.include_for_distillation).length,1);
    const markdown=Buffer.from(await archive.read(b.md)).toString();
    assert.match(markdown,/# 对话 branch/);
    assert.match(markdown,/## User/);
    assert.ok(!markdown.includes('(sandbox:'));
    const restored=await api.listBackup(file2,api.createTaskSession());
    assert.equal(restored.entries.reduce((n,e)=>n+e.missing,0),0);
    const reader=new JSDOM(Buffer.from(await archive.read('打开我.html')).toString(),{runScripts:'outside-only'});
    const rw=reader.window;
    t.after(()=>rw.close());
    rw.HTMLElement.prototype.scrollIntoView=()=>{};
    rw.eval(rw.document.scripts[1].textContent);
    assert.equal(rw.document.querySelectorAll('#nav button').length,2);
    assert.equal(rw.document.querySelector('#main pre b'),null);
    rw.document.querySelector('#mine').click();
    assert.equal(rw.document.querySelectorAll('#main .assistant').length,0);
    const search=rw.document.querySelector('#search');
    search.value='这条新增';search.oninput();
    await until(()=>rw.document.querySelector('mark'));
    assert.equal(rw.document.querySelectorAll('#nav button').length,1);
    assert.equal($('.gre-confirm'),null);
    if (process.env.GRE_FIXTURES) {
        for(const key of archive.members.keys()){
            if(key.endsWith('/') || key.endsWith('.html'))continue;
            const target=path.join(process.env.GRE_FIXTURES,key);
            fs.mkdirSync(path.dirname(target),{recursive:true});
            fs.writeFileSync(target, await archive.read(key));
        }
    }
});

test('Folder interruption, reopen, verify writes, repair changed files and discard progress',async t=>{
    const {api,w,$}=scenario(t);
    const store=new Map();
    let stopped=false;
    const folder=disk('ChatGPT-task',store,'',(key,data)=>{
        if(key==='任务进度.json' && !stopped && JSON.parse(data).records.some(r=>r.json)){
            stopped=true;api.cancelActiveExport();
        }
    });
    const archive=await legacyZip();
    const input=await api.listBackup(archive,api.createTaskSession());
    const entries=input.entries.filter(e=>!e.missingBody);
    const opts={...base,output:'folder'};
    await api.runExport(opts,entries,folder);
    const task=()=>JSON.parse(store.get('任务进度.json'));
    assert.equal(task().finished,false);
    assert.equal(task().records.length,1);
    assert.ok(task().records[0].json);
    w.showDirectoryPicker=async()=>folder;
    w.ChatGPTExporter.showDialog();
    assert.match($('#g-recent').textContent,/ChatGPT-task/);
    $('#g-resume').click();
    await until(()=>$('[data-resume=save]'));
    await $('[data-resume=save]').onclick();
    assert.equal(JSON.parse(store.get('备份清单.json')).unprocessed.length,1);
    const resume=task();
    await api.runExport(opts,entries,folder,resume);
    assert.ok(task().finished,$('.gre-task-body').textContent);
    assert.equal(task().records.length,2);
    assert.equal(api.loadExportHistory(opts.account).items.original.time,1100);
    assert.equal(w.localStorage.getItem('gre-unfinished-folder-v2'),null);
    const f=task().records[0].files[0].path;
    store.set(f,Buffer.from('bad'));
    await api.runExport(opts,entries,folder,task());
    assert.equal(store.get(f).toString(),'fixture');
    assert.equal(task().finished,true);
    await api.resumeDirectory(opts.account);
    await $('[data-resume=discard]').onclick();
    assert.ok(!store.has('任务进度.json') && store.has(f));
});
test('Simulated listing: one failure, cached statistics, manual ZIP confirmation, incremental filter',async t=>{
    const calls=new Map();
    const {api,w,$,downloaded}=scenario(t,async url=>{
        calls.set(url,(calls.get(url)||0)+1);
        if(url.startsWith('/api/auth/'))return Response.json({accessToken:'fixture'});
        if(url.includes('gizmos/'))return Response.json({items:[]});
        if(url.includes('conversations?'))return Response.json({total:2,items:url.includes('is_archived')?[]:[
            {id:'bad',title:'bad',update_time:3000},{id:'ok',title:'ok',update_time:1100}]});
        if(url.endsWith('/bad'))return new Response('',{status:404});
        if(url.endsWith('/ok'))return Response.json(body('ok'));
        throw Error('Unexpected request');
    });
    w.document.cookie='oai-did=offline';
    w.document.cookie='_account=space1';
    w.ChatGPTExporter.showDialog();
    $('[data-purpose=memory]').click();
    $('#export-all-btn').click();
    await until(()=>$('.g-row'));
    await $('#g-analyse').onclick();
    assert.match($('#g-status').textContent,/失败 1/);
    $('#g-search').value='保留';
    $('#g-search').oninput();
    assert.equal($('.g-row input').value,'ok');
    $('.g-row input').click();
    await $('#g-export').onclick();
    assert.equal(downloaded.length,1,$('.gre-task-body').textContent);
    assert.equal(calls.get('/backend-api/conversation/ok'),1);
    assert.equal(api.loadExportHistory('space1').items.ok,undefined);
    $('.gre-confirm').click();
    assert.ok(api.loadExportHistory('space1').items.ok);
    w.ChatGPTExporter.showDialog();
    $('[data-purpose=memory]').click();
    $('#g-incremental').click(); $('#export-all-btn').click();
    await until(()=>$('.g-row'));
    assert.equal(w.document.querySelectorAll('.g-row').length,1);
    assert.equal($('.g-row input').value,'bad');
    $('#g-f-uploads').click();
    assert.equal(w.document.querySelectorAll('.g-row').length,2);
});
test('Partial attachments stay pending. A long Retry-After stops the batch.',async t=>{
    const { api,w,$ }=scenario(t,async url=>{
        if(url.startsWith('/api/auth/'))return Response.json({accessToken:'fixture'});
        if(url.includes('interpreter/'))return new Response('',{status:429,headers:{'retry-after':'240'}});
        throw Error('Unexpected request');
    });
    w.document.cookie='oai-did=offline';
    const folder=disk();
    const items=[entry(body('first')),entry(body('next'))].map(e=>({...e,offlineOnly:false}));
    await api.runExport({...base,online:true},items,folder);
    const report=JSON.parse(folder.store.get('备份清单.json'));
    assert.match(report.stopped,/240/);
    assert.equal(report.records[0].status,'partial');
    assert.equal(report.unprocessed.length,1);
    assert.equal(api.loadExportHistory(base.account).items.first,undefined);
    assert.match($('.gre-task-title').textContent,/部分/);
});
test('Crash after attachment: a new page recovers the last row from its matching journal',async t=>{
    const {api}=scenario(t);
    const old=await legacyZip(), input=await api.listBackup(old,api.createTaskSession());
    const store=new Map();
    let snapshot;
    const folder=disk('ChatGPT-crash',store,'',key=>{
        if(key==='当前对话进度.json') snapshot=new Map(store);
    });
    const source={name:old.name,size:old.size,fingerprint:await api.sourceIdentity(old)};
    await api.runExport({...base,source,output:'folder'},input.entries.filter(e=>e.id==='original'),folder);
    assert.ok(snapshot.has('当前对话进度.json'));
    assert.equal(JSON.parse(snapshot.get('任务进度.json')).records[0].files.length,0);
    const next=scenario(t);
    let rewritten=0;
    next.w.showDirectoryPicker=async()=>disk('ChatGPT-crash',snapshot,'',key=>{
        if(key.startsWith('生成文件/'))rewritten++;
    });
    await next.api.resumeDirectory(base.account,async()=>old);
    await next.$('[data-resume=go]').onclick();
    assert.equal(JSON.parse(snapshot.get('任务进度.json')).finished,true);
    assert.equal(rewritten,0);
    assert.equal(JSON.parse(snapshot.get('备份清单.json')).records[0].files.length,1);
    assert.ok(!next.api.loadExportHistory(base.account).items.original);
});
test('Memory mode opens a local backup without selecting missing bodies; named filters and pin survive rule changes',async t=>{
    const {w,$}=scenario(t);
    const file=await legacyZip();
    w.HTMLInputElement.prototype.click=function(){
        if(this.type==='file'){Object.defineProperty(this,'files',{value:[file]});this.onchange();}
        else w.HTMLElement.prototype.click.call(this);
    };
    w.ChatGPTExporter.showDialog();
    $('[data-purpose=memory]').click(); $('#g-local').click();
    await until(()=>$('.g-row'));
    assert.equal(w.document.querySelectorAll('.g-row').length,2);
    assert.equal($('#g-repair').value,'ready');
    $('.g-row button').click();
    await until(()=>$('#g-pin'));
    $('#g-pin').click();
    $('#g-min-turns').value='90'; $('#g-min-turns').oninput();
    assert.equal(w.document.querySelectorAll('.g-row').length,1);
    w.prompt=()=>'自定义';
    $('#g-save').click();
    $('#g-min-turns').value='0'; $('#g-min-turns').oninput();
    $('#g-presets').value='0'; $('#g-presets').onchange();
    assert.equal($('#g-min-turns').value,'90');
    $('#g-delete-preset').click();
    assert.equal($('#g-presets').options.length,1);
});
test('Consecutive transport failures pause, but an individual failed request is isolated',async t=>{
    let calls=0;
    const {api,w}=scenario(t,async url=>{
        if(url.startsWith('/api/auth/'))return Response.json({accessToken:'fixture'});
        calls++; throw new TypeError('failed');
    });
    w.document.cookie='oai-did=offline';
    const folder=disk();
    await api.runExport({...base,online:true},['a','b','c','d'].map(id=>({id,title:id})),folder);
    assert.equal(calls,3);
    const report=JSON.parse(folder.store.get('备份清单.json'));
    assert.match(report.stopped,/连续三次/);
    assert.equal(report.unprocessed.length,4);
});
test('Generated document fetch keeps balanced path, skips unselected files and reuses exact bytes', async t=>{
    let fileGets=0;
    const {api,w}=scenario(t,async (url,init)=>{
        if(url.startsWith('/api/auth/'))return Response.json({accessToken:'fixture'});
        if(url.includes('/interpreter/download?')){
            const parsed=new URL(url,'https://chatgpt.com/');
            assert.equal(parsed.searchParams.get('sandbox_path'),'/mnt/data/方案(修改版).pdf');
            return Response.json({download_url:'https://files.invalid/test.pdf'});
        }
        if(url.startsWith('https://files.invalid/')){
            assert.ok(!init.headers);
            fileGets++;
            return new Response('sample',{headers:{'content-type':'application/pdf'}});
        }
        throw Error('Unexpected request');
    });
    w.document.cookie='oai-did=offline';
    const input=['a','b'].map(id=>{
        const item=body(id);
        item.mapping.question.message.metadata.attachments=[{id:'file-omitted',name:'非本轮.txt'}];
        return {...entry(item),offlineOnly:false};
    });
    const root=disk();
    await api.runExport({...base,formats:['md','generated','agent'],online:true},input,root);
    const result=JSON.parse(root.store.get('备份清单.json'));
    assert.equal(fileGets,1);
    assert.equal(result.unique_files,1);
    assert.equal(result.duplicate_references,1);
    assert.ok(result.records.every(row=>row.status==='complete' && row.excluded.length===1));
    assert.ok(result.records.every(row=>!row.json && !row.files.some(f=>f.category==='uploads')));
    assert.equal(result.records[1].files[0].via,'shared');
});
test('Short Retry-After is respected and backup validation rejects corrupted bytes',async t=>{
    let count=0,wait=0;
    const {w,api}=scenario(t,async()=>++count===1 ? new Response('',{status:429,headers:{'Retry-After':'8'}}) : Response.json({ok:true}));
    w.document.cookie='oai-did=offline';
    const session=api.createTaskSession();
    session.wait=async ms=>{wait=ms;};
    await api.apiFetch('/backend-api/test',{session});
    assert.equal(wait,8000);
    assert.equal(count,2);
    const zip=new JSZip();
    zip.file('data.txt','sample');
    const bytes=await zip.generateAsync({type:'nodebuffer',compression:'STORE'});
    bytes[bytes.indexOf('sample')]=65;
    const archive=await api.openBackup(new Blob([bytes]));
    await assert.rejects(archive.read('data.txt'),/校验失败/);
});