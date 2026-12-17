/**
 * langjian-memory — 会话可见集去重、长期快照构造、关键词命中与项目全景渲染。
 * 移植自 Phant0Meow/dsh-meow-memory (MIT)。
 */
import { sourceLabel } from './provenance.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { renameSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { recallHits } from './bm25.mjs';
import {
  DEFAULT_DATA_DIR,
  PROJECT_SUBCATEGORIES,
  isGlobalProject,
  isGlobalScope,
  memoryDbPath,
  projectCovers,
  projectLabel,
  projectList,
  relativeTime,
  resolveDataDir,
} from './db.mjs';
import { fillTemplate, keyedValue } from './prompts.mjs';

const DEFAULT_INJECT_OPTS = { hitTopK: 2, titleMax: 40, profileMax: 50, hitStopwords: [] };
const MAX_REINJECT_PROJECTS = 8;
const MAX_REINJECT_WRITTEN = 20;

const lbl = (key, params) => fillTemplate(keyedValue('labels', key), params);
const sectionTitle = (sub) => lbl(`project.section.${sub}`);

export function sessionsFile(workspace, sessionId, dir = DEFAULT_DATA_DIR) {
  if (!sessionId) throw new Error('Missing session id');
  const key = createHash('sha256').update(sessionId).digest('hex');
  return join(workspace, dir, 'sessions', key + '.json');
}

function readSeenFile(workspace, sessionId, dir) {
  try {
    const parsed = JSON.parse(readFileSync(sessionsFile(workspace, sessionId, dir), 'utf8'));
    return {
      injected: Array.isArray(parsed.injected) ? parsed.injected.filter((x) => typeof x === 'string') : [],
      searched: Array.isArray(parsed.searched) ? parsed.searched.filter((x) => typeof x === 'string') : [],
      accessed: Array.isArray(parsed.accessed) ? parsed.accessed.filter((x) => typeof x === 'string') : [],
      written: Array.isArray(parsed.written) ? parsed.written.filter((x) => typeof x === 'string') : [],
      projectsQueried: Array.isArray(parsed.projectsQueried)
        ? parsed.projectsQueried.filter((x) => typeof x === 'string')
        : [],
      currentProject:
        typeof parsed.currentProject === 'string' && parsed.currentProject.length > 0 ? parsed.currentProject : null,
    };
  } catch {
    return {
      injected: [],
      searched: [],
      accessed: [],
      written: [],
      projectsQueried: [],
      currentProject: null,
    };
  }
}

function writeSeenFile(workspace, sessionId, seen, dir) {
  const file = sessionsFile(workspace, sessionId, dir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(seen), 'utf8');
  renameSync(tmp, file);
}

export function markInjected(workspace, sessionId, ids, dir = DEFAULT_DATA_DIR) {
  if (!ids.length) return;
  const seen = readSeenFile(workspace, sessionId, dir);
  seen.injected = [...new Set([...seen.injected, ...ids])];
  writeSeenFile(workspace, sessionId, seen, dir);
}

export function markSearched(workspace, sessionId, ids, dir = DEFAULT_DATA_DIR) {
  if (!ids.length) return;
  const seen = readSeenFile(workspace, sessionId, dir);
  seen.searched = [...new Set([...seen.searched, ...ids])];
  writeSeenFile(workspace, sessionId, seen, dir);
}

export function markAccessed(workspace, sessionId, ids, dir = DEFAULT_DATA_DIR) {
  if (!ids.length) return;
  const seen = readSeenFile(workspace, sessionId, dir);
  seen.accessed = [...new Set([...seen.accessed, ...ids])];
  writeSeenFile(workspace, sessionId, seen, dir);
}

export function markWritten(workspace, sessionId, ids, dir = DEFAULT_DATA_DIR) {
  if (!ids.length) return;
  const seen = readSeenFile(workspace, sessionId, dir);
  const ordered = seen.written.filter((id) => !ids.includes(id));
  ordered.push(...ids);
  seen.written = ordered.slice(-MAX_REINJECT_WRITTEN);
  writeSeenFile(workspace, sessionId, seen, dir);
}

export function markProjectQueried(workspace, sessionId, project, dir = DEFAULT_DATA_DIR) {
  const names = project
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !isGlobalProject(p));
  if (!names.length) return;
  const seen = readSeenFile(workspace, sessionId, dir);
  const ordered = seen.projectsQueried.filter((p) => !names.includes(p));
  ordered.push(...names);
  seen.projectsQueried = ordered.slice(-MAX_REINJECT_PROJECTS);
  writeSeenFile(workspace, sessionId, seen, dir);
}

export function setCurrentProject(workspace, sessionId, project, dir = DEFAULT_DATA_DIR) {
  const seen = readSeenFile(workspace, sessionId, dir);
  seen.currentProject = project;
  writeSeenFile(workspace, sessionId, seen, dir);
}

export function readSeen(workspace, sessionId, dir = DEFAULT_DATA_DIR) {
  const s = readSeenFile(workspace, sessionId, dir);
  return new Set([...s.injected, ...s.searched, ...s.accessed]);
}

export function resetRecall(workspace, sessionId) {
  const seen = readSeenFile(workspace, sessionId, DEFAULT_DATA_DIR);
  seen.injected = [];
  writeSeenFile(workspace, sessionId, seen, DEFAULT_DATA_DIR);
}

function toDocs(rows) {
  return rows.map((r) => ({
    id: r.id,
    level: r.level,
    title: r.title,
    content: r.content,
    source_note: r.source_note,
    keywords: r.keywords,
    treasured: r.treasured,
    importance: r.importance,
    created_at: r.created_at,
    updated_at: r.updated_at,
    last_accessed_at: r.last_accessed_at,
  }));
}

function buildInjectionBody(db, opts) {
  const soulAll = db.list('soul', { status: 'active' });
  const userAll = db.list('user', { status: 'active' });
  let soul = soulAll;
  let user = userAll;

  if (opts.profileMax > 0 && soulAll.length + userAll.length > opts.profileMax) {
    const kept = [...soulAll, ...userAll]
      .sort((a, b) => b.importance - a.importance || b.updated_at - a.updated_at || b.created_at - a.created_at)
      .slice(0, opts.profileMax);
    soul = kept.filter((r) => r.level === 'soul');
    user = kept.filter((r) => r.level === 'user');
  }

  const lines = [lbl('inject.title'), ''];
  const injected = [];

  const pushEntries = (label, rows) => {
    if (rows.length === 0) return;
    lines.push(lbl('inject.sectionFormat', { label }));
    for (const r of rows) {
      const line = `- [${r.id}] ${sourceLabel(r)} ${r.content.slice(0, 300)}`;
      if (lines.join('\n').length + line.length > 3200) break;
      lines.push(line);
      injected.push(r.id);
    }
    lines.push('');
  };

  pushEntries(lbl('inject.aboutYou'), soul);
  pushEntries(lbl('inject.aboutUser'), user);

  const globalRules = db
    .list('rules', { status: 'active' })
    .filter((r) => isGlobalScope(r.project) && r.importance >= 2);
  pushEntries(lbl('inject.rules'), globalRules);

  const projectNames = db.listProjectNames();
  if (projectNames.length > 0) {
    const shown = projectNames.map((n) => (n.length > opts.titleMax ? `${n.slice(0, opts.titleMax)}…` : n));
    lines.push(lbl('inject.sectionFormat', { label: lbl('inject.guide') }));
    lines.push(lbl('inject.guideSearchLine'));
    lines.push(lbl('inject.guideProjectLine'));
    lines.push(lbl('inject.guideProjects', { list: shown.join(' / ') }));
    lines.push('');
  }

  if (lines.length <= 2) return null;
  lines.push(lbl('inject.end'));
  lines.push(lbl('inject.boundary'));
  return { body: lines.join('\n').trimEnd(), injectedIds: injected };
}

export function buildInjection(db, workspace, sessionId, opts = {}) {
  const o = { ...DEFAULT_INJECT_OPTS, ...opts };
  const built = buildInjectionBody(db, o);
  if (built === null) return null;
  const dir = resolveDataDir(workspace);
  if (built.injectedIds.length > 0) markInjected(workspace, sessionId, built.injectedIds, dir);
  return { text: built.body, injectedIds: built.injectedIds };
}

export function buildHitInjection(db, workspace, sessionId, userText, opts = {}) {
  const o = { ...DEFAULT_INJECT_OPTS, ...opts };
  const dir = resolveDataDir(workspace);
  const seenState = readSeenFile(workspace, sessionId, dir);
  const currentProject = seenState.currentProject ?? basename(workspace);

  const hitRows = [
    ...db.list('fact', { status: 'active' }),
    ...db.list('lesson', { status: 'active' }),
    ...db.list('rules', { status: 'active' }),
    ...db.list('topic', { status: 'active' }),
  ].filter(
    (r) =>
      (isGlobalScope(r.project) || (currentProject !== null && projectCovers(r.project, currentProject))) &&
      !seenState.injected.includes(r.id),
  );

  if (hitRows.length === 0) return null;
  const query = String(userText || '').slice(0, 500);
  const hits = recallHits(query, toDocs(hitRows), { k: o.hitTopK, stopwords: o.hitStopwords });
  if (hits.length === 0) return null;

  const byId = new Map(hitRows.map((r) => [r.id, r]));
  const lines = [keyedValue('labels', 'inject.hitHeader')];
  const ids = [];

  for (const h of hits) {
    const row = byId.get(h.id);
    const content = row?.content ?? h.content;
    const proj = projectLabel(row?.project ?? null);
    const ts = row?.updated_at;
    const time = ts ? ` ${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} [${relativeTime(ts)}]` : '';
    const header = `[${proj.slice(0,100)} : ${h.level}] [${h.id}]${time} ${sourceLabel(row)}`;
    if (lines.join('\n').length + header.length + Math.min(content.length,500) > 3300) break;
    lines.push(header);
    lines.push(content.slice(0, 500));
    lines.push('');
    ids.push(h.id);
    db.bumpHit(h.level, h.id);
  }
  lines.push(lbl('inject.boundary'));
  markInjected(workspace, sessionId, ids, dir);
  return { text: lines.join('\n').trimEnd(), injectedIds: ids };
}

function sortByUpdatedAt(list) {
  return [...list].sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0) || a.created_at - b.created_at);
}

function fmtProjectRow(r) {
  const abs = new Date(r.updated_at).toISOString().slice(0, 16).replace('T', ' ');
  return `[${projectLabel(r.project)} : ${r.level}] [${r.id}] ${sourceLabel(r)} ${abs} [${relativeTime(r.updated_at)}]\n${r.content}`;
}

export function buildProjectSectionText(db, workspace, project, preferredDir) {
  const dir = resolveDataDir(workspace, preferredDir);
  const rows = db.list('project').filter((r) => projectList(r.project).includes(project));
  const active = rows.filter((r) => r.status === 'active');
  const done = sortByUpdatedAt(
    rows
      .filter((r) => r.subcategory === 'todo' && r.status === 'stale' && r.updated_at !== null)
      .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
      .slice(0, 5),
  );

  const bySub = new Map();
  for (const r of active) {
    const sub = r.subcategory ?? 'overview';
    const list = bySub.get(sub) ?? [];
    list.push(r);
    bySub.set(sub, list);
  }

  const sections = [];
  const projectRules = sortByUpdatedAt(
    db.list('rules').filter((r) => projectList(r.project).includes(project) && r.status === 'active'),
  );
  if (projectRules.length > 0) {
    sections.push(`${lbl('inject.rules')}\n${projectRules.map(fmtProjectRow).join('\n')}`);
  }

  for (const sub of PROJECT_SUBCATEGORIES) {
    if (sub === 'todo') {
      const todos = sortByUpdatedAt(bySub.get('todo') ?? []);
      if (todos.length === 0 && done.length === 0) continue;
      const lines = [sectionTitle('todo')];
      if (done.length > 0) {
        lines.push(lbl('project.todoDone'));
        for (const r of done) lines.push(fmtProjectRow(r));
      }
      if (todos.length > 0) {
        lines.push(lbl('project.todoOpen'));
        for (const r of todos) lines.push(fmtProjectRow(r));
      }
      sections.push(lines.join('\n'));
    } else {
      const list = sortByUpdatedAt(bySub.get(sub) ?? []);
      if (list.length === 0) continue;
      sections.push(`${sectionTitle(sub)}\n${list.map(fmtProjectRow).join('\n')}`);
    }
  }

  if (sections.length === 0) return null;
  const dbPath = memoryDbPath(workspace, dir);
  return [
    lbl('project.header', { name: project }),
    '',
    sections.join('\n\n'),
    '',
    '——',
    '说明：此处只提供 active（以及最近 5 条已完成 todo）的记忆。',
    `如需查看归档/完结条目或完整元数据，请用 memory_search(status: "all")、memory_read(id) 或查询工作区 SQLite：${dbPath}`,
  ].join('\n');
}
