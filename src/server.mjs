import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { closeAllDbs } from './db.mjs';
import { getToolDefinitions, runTool } from './tools.mjs';
import { workspacePath } from './workspace.mjs';
import { existsSync } from 'node:fs';
import { memoryDbPath } from './db.mjs';

// Use explicit workspace binding. Tool calls cannot switch to another database.
const context = {
  workspace: workspacePath(process.argv[2]),
  sessionId: process.env.CODEX_THREAD_ID?.trim() || 'mcp-' + randomUUID(),
};
if (process.argv[3] && (workspacePath(process.cwd()) !== workspacePath(process.argv[3])
    || !existsSync(memoryDbPath(context.workspace)))) {
  throw Error('共享项目路径不匹配或共享记忆库不存在');
}
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const tools = getToolDefinitions();

function validate(name, args) {
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('未知工具或无效参数');
  }
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(args, key)) throw new Error('缺少 ' + key);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error('不支持参数 ' + key);
    const field = schema.properties[key];
    const ok = field.type === 'array' ? Array.isArray(value) && value.every(v => typeof v === 'string')
      : field.type === 'integer' ? Number.isSafeInteger(value) && !(value < field.minimum || value > field.maximum)
      : typeof value === field.type;
    if (!ok || (field.enum && !field.enum.includes(value))) throw new Error('参数格式错误 ' + key);
  }
}

async function dispatch({ method, params = {} }) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'langjian-memory', version: '0.3.1' }
      };
    case 'ping': return {};
    case 'tools/list': return { tools };
    case 'tools/call': {
      const args = params.arguments ?? {};
      try {
        validate(params.name, args);
        const result = await runTool(params.name, args, context);
        return { content: [{type:'text', text:result.text}], isError: Boolean(result.isError) };
      } catch (error) {
        return { content: [{type:'text', text:error.message}], isError:true };
      }
    }
    default: throw { code:-32601, message:'Method not found' };
  }
}

const lines = createInterface({input:process.stdin, crlfDelay:Infinity});
try {
  for await (const line of lines) {
    if (!line.trim()) continue;
    const reply = {jsonrpc:'2.0', id:null};
    try {
      const message = JSON.parse(line);
      if (message.id === undefined) continue;
      reply.id = message.id;
      reply.result = await dispatch(message);
    } catch (e) {
      reply.error = {code:e.code ?? -32700, message:e.message};
    }
    process.stdout.write(JSON.stringify(reply) + '\n');
  }
} finally {
  closeAllDbs();
}
