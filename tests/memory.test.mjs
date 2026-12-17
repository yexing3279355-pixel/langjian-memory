import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { similarity } from '../src/tools.mjs';

function fixture() {
  return mkdtempSync(join(tmpdir(),'琅笺 模拟-'));
}
function invoke(dir,script,input,session='') {
  const args = typeof dir === 'string' ? [dir] : script === 'server.mjs'
    ? [dir.store,dir.project] : [dir.project,dir.store];
  const result = spawnSync(process.execPath,[fileURLToPath(new URL('../src/'+script,import.meta.url)),...args],
    {cwd:dir.project,input,encoding:'utf8',env:{...process.env,CODEX_THREAD_ID:session},timeout:10000,windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  return result.stdout.trim();
}
function call(dir,name,args,session='',expectedError=false) {
  const message = (id,method,params)=>JSON.stringify({jsonrpc:'2.0',id,method,params});
  const input = [message(1,'initialize',{protocolVersion:'2025-06-18'}),
    message(undefined,'notifications/initialized',{}),message(2,'tools/call',{name:'memory_'+name,arguments:args}),''];
  const [hello,reply] = invoke(dir,'server.mjs',input.join('\n'),session).split('\n').map(s=>JSON.parse(s));
  assert.equal(hello.result.protocolVersion,'2025-06-18');
  const text = reply.result.content[0].text;
  assert.equal(reply.result.isError,expectedError,text);
  return text;
}
function hook(dir,id,prompt,changes={}) {
  const name = prompt ? 'UserPromptSubmit' : 'SessionStart';
  const raw = invoke(dir,'hook.mjs',JSON.stringify({session_id:id,cwd:dir.project ?? dir,hook_event_name:name,
    prompt,source:'startup',...changes}));
  if (!raw) return '';
  const result = JSON.parse(raw).hookSpecificOutput;
  assert.equal(result.hookEventName,name);
  return result.additionalContext;
}
const sample = {content:'模拟灯塔的观测记录里写着，周一夜里看见一艘蓝色帆船。',
  project:'全局',importance:2,keywords:['模拟灯塔','蓝色帆船'],source:'测试甲，第一行'};
const save = (dir,extra={},session='writer')=>{
  const result = call(dir,'remember',{...sample,...extra},session);
  const match = result.match(/id=([a-z0-9-]+)/);
  assert.ok(match,result);
  return match[1];
};

test('shared projects read, recall and write in one existing store only',()=>{
  const store=fixture(), project=fixture(), shared={store,project};
  assert.throws(()=>save(shared),/共享记忆库不存在/);
  const id=save(store);
  assert.match(call(shared,'read',{id}),/蓝色帆船/);
  assert.equal(hook(shared,'other','模拟灯塔和蓝色帆船',{cwd:store}),'');
  assert.match(hook(shared,'visitor','模拟灯塔和蓝色帆船'),/蓝色帆船/);
  const next=save(shared,{content:'第二天灯塔旁有两只海鸥。'});
  assert.match(call(store,'read',{id:next}),/两只海鸥/);
  assert.ok(!existsSync(join(project,'.langjian-memory')));
});

test('empty hooks and invalid writes do not create or adopt other databases',()=>{
  const dir=fixture();
  for(const old of ['.dsh-meow','.agy-meow']) {
    mkdirSync(join(dir,old)); writeFileSync(join(dir,old,'memory.db'),'unused test fixture');
  }
  assert.equal(hook(dir,'alpha'), '');
  assert.equal(hook(dir,'alpha','模拟灯塔和蓝色帆船'), '');
  call(dir,'remember',{...sample,source:''},'',true);
  call(dir,'stats',{cwd:fixture()},'',true);
  assert.ok(!existsSync(join(dir,'.langjian-memory')));
  save(dir);
  assert.ok(existsSync(join(dir,'.langjian-memory','memory.db')));
});
test('similar records keep independent IDs, sources, history and search results after restart',()=>{
  const dir=fixture(), a=save(dir);
  assert.ok(similarity(sample.content,sample.content.replace('周一','周二')) >= 0.8);
  const b=save(dir,{content:sample.content.replace('周一','周二'),source:'测试乙，第二行'});
  assert.notEqual(a,b);
  assert.match(call(dir,'find_similar',{id:a}),/周二/);
  const results=call(dir,'search',{query:'模拟灯塔'});
  assert.match(results,/周一/);
  assert.match(results,/周二/);
  const c=save(dir,{content:'模拟灯塔的周一记录已改为白色小船。',replaces:[a],source:'勘误表'});
  const old=call(dir,'read',{id:a});
  assert.match(old,/archived/); assert.ok(old.includes(c));
  assert.match(old,/测试甲，第一行/);
  assert.match(call(dir,'read',{id:b}),/测试乙，第二行/);
  assert.match(call(dir,'read',{id:b}),/active/);
  assert.ok(!call(dir,'search',{query:'模拟灯塔'}).includes(sample.content));
  call(dir,'update',{id:b,title:'独立观测'});
  assert.match(call(dir,'read',{id:b}),/独立观测/);
});
test('a missing replacement ID cancels the entire correction',()=>{
  const dir=fixture(), id=save(dir);
  call(dir,'remember',{...sample,replaces:[id,'missing'],content:'错误记录'},'',true);
  assert.match(call(dir,'read',{id}),/active/);
  assert.match(call(dir,'stats',{}),/合计 active：1/);
  call(dir,'update',{id,content:'直接覆盖'},'',true);
  assert.match(call(dir,'read',{id}),/周一/);
});
test('per-session deduplication, compact reset, project and workspace scoping',()=>{
  const dir=fixture(), prompt='还记得模拟灯塔的蓝色帆船吗？';
  save(dir);
  save(dir,{content:'其他项目的模拟灯塔和蓝色帆船',project:'另一个项目'});
  save(dir,{content:'模拟用户喜欢看海',level:'user'});
  assert.match(hook(dir,'a'),/喜欢看海/);
  assert.equal(hook(dir,'a','今天天气如何'), '');
  const first=hook(dir,'a',prompt);
  assert.match(first,/周一/); assert.doesNotMatch(first,/其他项目/);
  assert.equal(hook(dir,'a',prompt),'');
  assert.match(hook(dir,'b',prompt),/周一/);
  assert.match(hook(dir,'a',null,{source:'compact'}),/喜欢看海/);
  assert.match(hook(dir,'a',prompt),/周一/);
  assert.equal(hook(dir,'c',prompt,{cwd:fixture()}),'');
  assert.equal(hook(dir,'',prompt),'');
  assert.doesNotMatch(call(fixture(),'search',{query:'模拟灯塔'}),/周一/);
});
test('all seven levels and independently readable backups',()=>{
  const dir=fixture();
  for(const level of ['user','soul','fact','topic','rules','project','lesson']) {
    save(dir,{level,project:['user','soul'].includes(level)?'全局':'海图',content:level+'层模拟记录'});
  }
  assert.match(call(dir,'project',{project:'海图'}),/project层模拟记录/);
  for(let i=0;i<2;i++) assert.match(call(dir,'stats',{backup:true}),/active：7/);
  const backups=join(dir,'.langjian-memory','backups');
  assert.equal(readdirSync(backups).length,2);
  for(const file of readdirSync(backups)) {
    const db=new DatabaseSync(join(backups,file),{readOnly:true});
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare('select content from user').get().content,'user层模拟记录');
    db.close();
  }
});

import { search, keywordHitScore } from '../src/bm25.mjs';

test('Chinese questions can find a source-only topic without recalling every salutation',()=>{
  const dir=fixture();
  const common={keywords:['小雨','雨姐'],source:'周末拉钩约定',content:'小雨姐和我拉钩为约，周六去看船。'};
  save(dir,common);
  save(dir,{...common,content:'小雨姐喜欢绿茶。',source:'茶会'});
  save(dir,{...common,content:'另一份私密安排',project:'另一个项目'});
  for (const query of ['约定','我们的约定','小雨姐知道约定吗']) {
    const result=call(dir,'search',{query,project:'港口'});
    assert.match(result,/周六去看船/);
    assert.doesNotMatch(result,/绿茶|私密安排/);
  }
  for (const q of ['我们的约定','小雨姐知道约定吗','你还记得我们之前的约定吗？','咱们的约定是什么？','还记得拉钩吗']) {
    const result=hook(dir,q,q);
    assert.match(result,/周六去看船/);
    assert.doesNotMatch(result,/绿茶|私密安排/);
    assert.equal(hook(dir,q,q),'');
  }
  for (const q of ['小雨姐抱抱','小雨姐，你还记得吗？','小雨姐知道雪山吗','今天来约定一下时间']) {
    assert.equal(hook(dir,q,q),'');
  }
});

test('a source-only term ranks below an equivalent body hit',()=>{
  const doc={id:'body',content:'纸鹤',importance:1,updated_at:Date.now()};
  const other={...doc,id:'note',content:'花园',source_note:'纸鹤'};
  assert.deepEqual(search('纸鹤',[other,doc]).map(h=>h.id),['body','note']);
});

test('365-day treasure keeps its weight in search and keyword recall, other project stays out',()=>{
  const now=Date.now(), updated_at=now-365*86400000;
  const old={level:'fact',id:'old',importance:1,keywords:['风车','大钟'],content:'风车广场的大钟每年初雪日会祈福鸣响三声。',updated_at};
  const anchor={...old,id:'anchor',updated_at:now,title:'风车 大钟',content:'风车 大钟 风车 大钟 风车 大钟'};
  const query='风车和大钟';
  const docs=[old,anchor];
  const weight=()=>search(query,docs,{now,explain:true}).find(h=>h.id==='old').explain.recencyWeight;
  // Repeating a term cannot raise the keyword scorer's distinct-match count.
  // Give the anchor a third term so only the low-ranked sample is eligible to decay.
  const score=()=>keywordHitScore('晚霞 风车 大钟',[old,{...anchor,keywords:['晚霞','风车','大钟'],title:'晚霞'}],{now}).find(h=>h.id==='old').score;
  assert.equal(weight(),0.08);
  const ordinary=score();
  old.treasured=true;
  assert.equal(weight(),1);
  assert.ok(Math.abs(ordinary/score()-0.08) < 1e-8);
  const dir=fixture();
  const base={importance:1,keywords:old.keywords,project:'clockwork-town'};
  const id=save(dir,{...base,content:old.content,treasured:true,source_type:'transcript'});
  save(dir,{...base,content:'风车大钟的秘银钥匙在底座下。',project:'observatory-secret'});
  const db=new DatabaseSync(join(dir,'.langjian-memory','memory.db'));
  db.prepare('update fact set created_at=?,updated_at=? where id=?').run(updated_at,updated_at,id);
  db.close();
  save(dir,{...base,content:anchor.content,title:anchor.title});
  const results=call(dir,'search',{query,explain:true,project:base.project},'test-town');
  assert.match(results,/珍藏.*对话原文[\s\S]*?鸣响三声。\s+explain: bm25=[\d.]+ importance=1 recencyWeight=1 /);
  const text=hook(dir,'test-town',query);
  assert.match(text,/珍藏.*对话原文/);
  assert.match(text,/鸣响三声/);
  assert.doesNotMatch(results+text,/秘银钥匙/);
});

test('source-aware corrections, version previews, undo and redo survive restarts',()=>{
  const dir=fixture(), id=save(dir,{source_type:'agent_inferred',treasured:true});
  const other=save(dir,{content:'另一条独立记录'});
  assert.match(hook(dir,'before','模拟灯塔蓝色帆船'),/AI 推测·未核实/);
  call(dir,'update',{id,content:'模拟灯塔这次看见了白色小艇。',source_type:'user_confirmed',source:'勘误单',treasured:false});
  const changed=call(dir,'read',{id});
  assert.match(changed,/用户确认.*勘误单/);
  assert.doesNotMatch(changed,/珍藏/);
  const rev=Number(changed.match(/版本 #(\d+)/)[1]);
  const preview=call(dir,'read',{id,revision_id:rev});
  assert.match(preview,/珍藏.*AI 推测·未核实/);
  assert.match(preview,/蓝色帆船/);
  call(dir,'update',{id:other,rollback_rev_id:rev},'',true);
  call(dir,'update',{id,rollback_rev_id:rev,status:'stale'},'',true);
  call(dir,'update',{id,rollback_rev_id:rev});
  const restored=call(dir,'read',{id});
  assert.match(restored,/珍藏.*AI 推测·未核实/);
  assert.match(restored,/蓝色帆船/);
  const redo=Number(restored.match(/版本 #(\d+) .*pre_rollback/)[1]);
  call(dir,'update',{id,rollback_rev_id:redo});
  assert.match(call(dir,'read',{id}),/白色小艇/);
});

test('conflict review suggests checks without choosing between sources or crossing project tags',()=>{
  const dir=fixture(), base={title:'渡船颜色',project:'harbor-sim'};
  const id=save(dir,{...base,source_type:'relayed'});
  const outside=save(dir,{...base,content:'另一项目的白船',project:'elsewhere'});
  const result=call(dir,'remember',{...sample,...base,content:'渡船是白色。',source_type:'agent_inferred'});
  assert.ok(result.includes(id) && !result.includes(outside));
  const report=call(dir,'stats',{includeReviewSuggestions:true});
  assert.match(report,/同题异文/);
  assert.match(report,/推测待核实/);
  assert.ok(!report.includes(outside));
  assert.match(report,/合计 active：3/);
  assert.match(call(dir,'read',{id}),/他人转述/);
});

test('a failed multi-record replacement leaves no snapshots or partial archive',()=>{
  const dir=fixture(), id=save(dir);
  const b=save(dir,{content:'另一条记录'});
  const db=new DatabaseSync(join(dir,'.langjian-memory','memory.db'));
  db.exec("CREATE TRIGGER simulate_failure BEFORE UPDATE ON fact WHEN old.content='另一条记录' BEGIN SELECT RAISE(ABORT,'test failure'); END");
  call(dir,'remember',{...sample,content:'不该出现的新记忆',replaces:[id,b]},'',true);
  assert.equal(db.prepare("select count(*) n from fact where status='active'").get().n,2);
  assert.equal(db.prepare('select count(*) n from memory_revisions').get().n,0);
  db.close();
});

test('a legacy database is backed up before changes, repeated startup preserves original fields',()=>{
  const dir=fixture(), id=save(dir);
  const path=join(dir,'.langjian-memory','memory.db');
  const db=new DatabaseSync(path);
  db.exec('PRAGMA user_version=0; DROP TABLE memory_revisions; ALTER TABLE fact DROP COLUMN treasured; ALTER TABLE fact DROP COLUMN source_type;');
  const before={...db.prepare('select * from fact').get()};
  db.close();
  for(let i=0;i<2;i++) assert.match(call(dir,'read',{id}),/旧版未分类.*测试甲/);
  const backups=join(dir,'.langjian-memory','backups');
  const files=readdirSync(backups);
  assert.equal(files.length,1);
  const snapshot=new DatabaseSync(join(backups,files[0]),{readOnly:true});
  assert.deepEqual({...snapshot.prepare('select * from fact').get()},before);
  snapshot.close();
  const upgraded=new DatabaseSync(path,{readOnly:true});
  assert.deepEqual({...upgraded.prepare('select * from fact').get()},{...before,treasured:0,source_type:'legacy'});
  upgraded.close();
});

test('a linked replacement keeps a readable snapshot without silently reviving the older fact',()=>{
  const dir=fixture(), id=save(dir);
  const successor=save(dir,{content:'雾散后确认帆船是灰色。',replaces:[id]});
  const old=call(dir,'read',{id});
  const rev=Number(old.match(/版本 #(\d+) .*replaced/)[1]);
  assert.match(call(dir,'read',{id,revision_id:rev}),/蓝色帆船/);
  call(dir,'update',{id,rollback_rev_id:rev},'',true);
  assert.match(call(dir,'read',{id}),/archived/);
  assert.match(call(dir,'read',{id:successor}),/active/);
});
test('opening context only records IDs that fit the text budget',()=>{
  const dir=fixture();
  const ids=Array.from({length:12},(_,i)=>save(dir,{level:'rules',content:'长规则'+i+'雪'.repeat(400)}));
  const opening=hook(dir,'budget');
  const folder=join(dir,'.langjian-memory','sessions');
  const seen=readdirSync(folder).map(f=>JSON.parse(readFileSync(join(folder,f),'utf8'))).find(s=>s.injected.length);
  assert.ok(seen.injected.length<ids.length && seen.injected.length>0);
  for (const id of ids) assert.equal(seen.injected.includes(id),opening.includes(id));
});
