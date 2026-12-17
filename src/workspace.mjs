import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export function workspacePath(path) {
  if (!path || !isAbsolute(path) || !statSync(path).isDirectory()) {
    throw new Error('需要为琅笺拾忆指定已有工作目录的绝对路径');
  }
  return realpathSync.native(path);
}
