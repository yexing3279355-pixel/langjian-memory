/**
 * langjian-memory — Prompt 文案加载器。
 * 改编自 Phant0Meow/dsh-meow-memory (MIT)。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROMPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'prompts');

export const DEFAULT_LANG = 'zh';

export function getPromptLang() {
  return DEFAULT_LANG;
}

function readSlotFile(slot, lang) {
  const read = (p) =>
    readFileSync(p, 'utf8')
      .replace(/\s+$/, '')
      .replace(/\\_/g, '_');

  return read(join(PROMPTS_DIR, DEFAULT_LANG, `${slot}.md`));
}

export function fillTemplate(text, params = {}) {
  let out = text;
  for (const [k, v] of Object.entries(params)) {
    out = out.replaceAll(`{${k}}`, () => String(v));
  }
  return out;
}

export function parseKeyValueText(text) {
  const map = new Map();
  let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (line.startsWith('- ')) {
      const sep = line.indexOf(': ');
      if (sep > 2) {
        cur = line.slice(2, sep);
        map.set(cur, line.slice(sep + 2));
        continue;
      }
    }
    if (cur !== null && line.startsWith('  ') && line.trim().length > 0) {
      map.set(cur, `${map.get(cur)}\n${line.trimStart()}`);
    }
  }
  return map;
}

export function resolveKeyedText(slot, lang = getPromptLang()) {
  return parseKeyValueText(readSlotFile(slot, lang));
}

export function keyedValue(slot, key, lang = getPromptLang()) {
  const v = resolveKeyedText(slot, lang).get(key);
  if (v === undefined) {
    throw new Error(`[langjian-memory] prompt 文案缺失: ${slot}.md 的 "${key}"`);
  }
  return v;
}

export function resolveSlotText(slot, params = {}, lang = getPromptLang()) {
  return fillTemplate(readSlotFile(slot, lang), params);
}
