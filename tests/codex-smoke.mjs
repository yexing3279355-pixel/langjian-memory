// An isolated Codex app-server process. No account, model turn, or real transcript.
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { config } from '../src/config.mjs';
import { getDb, closeAllDbs } from '../src/db.mjs';

const root = mkdtempSync(join(tmpdir(),'langjian-codex-'));
const home = join(root,'home'), cwd = join(root,'模拟项目');
mkdirSync(home); mkdirSync(cwd);
const store = join(root,'模拟共享库');
mkdirSync(store);
getDb(store);
closeAllDbs();
writeFileSync(join(home,'config.toml'), [
  'model_provider = "offline"', 'model = "offline-test"',
  '[model_providers.offline]', 'name = "offline"', 'wire_api = "responses"',
  'base_url = "http://127.0.0.1:1/v1"', '[analytics]', 'enabled = false', config(cwd,store)
].join('\n'));
const proc = spawn('codex',['app-server'],{cwd, windowsHide:true,
  env:{...process.env,CODEX_HOME:home,OPENAI_API_KEY:'',CODEX_API_KEY:'',CODEX_THREAD_ID:''}});
const wait = once(proc,'close');
const reader = createInterface({input:proc.stdout});
const pending = new Map();
let seq = 0;
proc.stderr.on('data',chunk=>{if (process.env.TEST_DEBUG) process.stderr.write(chunk)});
reader.on('line',line=>{
  const msg = JSON.parse(line);
  if (pending.has(msg.id)) {
    const {resolve,reject} = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
});
proc.once('close',()=>{for (const p of pending.values()) p.reject(Error('app-server closed'))});
function request(method,params) {
  return new Promise((resolve,reject)=>{
    const id = ++seq;
    pending.set(id,{resolve,reject});
    proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  });
}
const timer = setTimeout(()=>proc.kill(),25000);
try {
  await request('initialize',{clientInfo:{name:'langjian_test',version:'0.1.0'},capabilities:{experimentalApi:true}});
  proc.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
  const {data} = await request('mcpServerStatus/list',{cwd});
  const server = data.find(s=>s.name==='langjian');
  assert.ok(server, 'missing MCP server');
  console.log('Codex tool discovery:', Object.keys(server.tools));
  assert.equal(Object.keys(server.tools).length,7);
  const hooks = await request('hooks/list',{cwds:[cwd]});
  const project = hooks.data.find(item=>item.cwd===cwd);
  assert.deepEqual(project.errors,[]);
  const discovered = project.hooks.filter(h=>h.command?.includes('hook.mjs'));
  assert.deepEqual(discovered.map(h=>h.eventName).sort(),['sessionStart','userPromptSubmit']);
  console.log('Codex hook discovery:',discovered.map(h=>[h.eventName,h.trustStatus]));
} finally {
  proc.stdin.end();
  const endTimer = setTimeout(()=>proc.kill(),2000);
  await wait;
  clearTimeout(endTimer);
  clearTimeout(timer);
}
