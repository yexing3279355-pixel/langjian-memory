import { fileURLToPath, pathToFileURL } from 'node:url';
import { workspacePath } from './workspace.mjs';

export function config(dir, library = dir) {
  const path = p => p.replaceAll('\\','/');
  const workspace = path(workspacePath(dir));
  const store = path(workspacePath(library));
  const shared = store !== workspace;
  const node = path(process.execPath);
  const script = file => path(fileURLToPath(new URL(file,import.meta.url)));
  const hook = [script('hook.mjs'), workspace, ...(shared ? [store] : [])];
  if (hook.some(p => /['"$`%\r\n]/.test(p))) throw Error('请使用不含引号或变量的普通目录');
  const command = 'node ' + hook.map(p => '"' + p + '"').join(' ');
  return [
    '[mcp_servers.langjian]',
    'command = ' + JSON.stringify(node),
    ...(shared ? ['cwd = ' + JSON.stringify(workspace)] : []),
    'args = ' + JSON.stringify([script('server.mjs'),store, ...(shared ? [workspace] : [])]),
    ...['SessionStart','UserPromptSubmit'].flatMap(name => [
      '', '[[hooks.'+name+']]', '[[hooks.'+name+'.hooks]]',
      'type = "command"', "command = '" + command + "'", 'timeout = 5'
    ]), ''
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(config(process.argv[2] || process.cwd(), process.argv[3]));
}
