/**
 * langjian-memory — 7 个 MCP 工具定义与核心逻辑执行器。
 * 改编自 Phant0Meow/dsh-meow-memory (MIT)。
 */
import { sources, sourceLabel, reviewReason, reviewList } from './provenance.mjs';
import { findSimilar, search, tokenize } from './bm25.mjs';
import {
  LEVELS,
  PROJECT_SUBCATEGORIES,
  backupMemoryDb,
  getDb,
  globalProjectMarker,
  isGlobalProject,
  memoryDbPath,
  projectCovers,
  projectLabel,
  relativeTime,
  resolveDataDir,
} from './db.mjs';
import { fillTemplate, keyedValue } from './prompts.mjs';
import {
  buildProjectSectionText,
  markAccessed,
  markProjectQueried,
  markSearched,
  markWritten,
  readSeen,
  setCurrentProject,
} from './session.mjs';

const T = (key) => keyedValue('tools', key);
const L = (key, params) => fillTemplate(keyedValue('labels', key), params);
const DEDUP_THRESHOLD = 0.8;

function privacyLine() {
  try {
    return `\n${T('privacy.line')}`;
  } catch {
    return '';
  }
}

export function normalizeKeywords(raw) {
  const out = [];
  const push = (v) => {
    const t = v.trim();
    if (t.length > 0) out.push(t);
  };
  const walk = (v) => {
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (typeof v !== 'string') return;
    const text = v.trim();
    if (!text) return;
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          walk(parsed);
          return;
        }
      } catch {}
      walk(text.replace(/^\[+|\]+$/g, ''));
      return;
    }
    if (/[,，、;；\n]/.test(text)) {
      for (const part of text.split(/[,，、;；\n]+/)) push(part);
      return;
    }
    push(text);
  };
  walk(raw);
  return out;
}

export function coerceNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return undefined;
    const n = Number(t);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function coerceBoolean(raw) {
  if (raw === true) return true;
  if (typeof raw === 'number') return raw === 1;
  if (typeof raw === 'string') return ['true', '1', 'yes', 'y'].includes(raw.trim().toLowerCase());
  return false;
}

export function extractKeywords(content, n = 10) {
  const freq = new Map();
  for (const t of tokenize(content)) {
    if (/^[0-9]+$/.test(t)) continue;
    freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([t]) => t);
}

export function similarity(a, b) {
  const sa = new Set(tokenize(a));
  const sb = new Set(tokenize(b));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function appendRefuted(prev, id) {
  const list = (prev ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.includes(id)) list.push(id);
  return list.slice(-20).join(',');
}

function filterSearchable(rows, opts) {
  return rows.filter((r) => {
    if (opts.project && opts.project.length > 0 && !opts.project.some((p) => projectCovers(r.project, p))) {
      return false;
    }
    const statuses = opts.status?.filter((s) => s !== 'all') ?? [];
    if (statuses.length > 0 && !statuses.includes(r.status)) return false;
    if (opts.days && Date.now() - r.created_at > opts.days * 86_400_000) return false;
    return true;
  });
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

function resolveCtx(args, context) {
  const {workspace, sessionId} = context;
  if (!workspace || !sessionId || 'cwd' in args) throw new Error('工作区与会话由宿主指定');
  const dir = resolveDataDir(workspace);
  return { workspace, sessionId, dir, db: getDb(workspace, dir) };
}

const provenanceFields = {
  source_type: { type:'string', enum:Object.keys(sources), description:'来源类型，未指定时按 AI 总结处理。仅用户明确确认时选 user_confirmed。' },
  treasured: { type:'boolean', description:'是否珍藏。免时间衰减，不改变重要度。' },
};

export function getToolDefinitions() {
  return [
    {
      name: 'memory_remember',
      description: T('memory_remember.description') + privacyLine(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['content', 'project', 'importance', 'source'],
        properties: {
          ...provenanceFields,
          source: {type:'string', description:'可核对的来源说明，例如日期和消息摘要或文件位置。不会自动查证。'},
          content: { type: 'string', description: T('memory_remember.param.content') },
          level: { type: 'string', enum: [...LEVELS], description: T('memory_remember.param.level') },
          project: { type: 'string', description: T('memory_remember.param.project') },
          subcategory: { type: 'string', enum: [...PROJECT_SUBCATEGORIES], description: T('memory_remember.param.subcategory') },
          title: { type: 'string', description: '可选标题（level=topic 时建议填"对象+动作"标题）。' },
          goal: { type: 'string', description: T('memory_remember.param.goal') },
          importance: { type: 'integer', minimum: 1, maximum: 4, description: T('memory_remember.param.importance') },
          corrected: { type: 'boolean', description: T('memory_remember.param.corrected') },
          keywords: { type: 'array', items: { type: 'string' }, description: T('memory_remember.param.keywords') },
          replaces: { type: 'array', items: { type: 'string' }, description: T('memory_remember.param.replaces') },
        },
      },
    },
    {
      name: 'memory_search',
      description: T('memory_search.description'),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: T('memory_search.param.query') },
          level: { type: 'string', description: T('memory_search.param.level') },
          project: { type: 'string', description: T('memory_search.param.project') },
          status: { type: 'string', description: T('memory_search.param.status') },
          days: { type: 'integer', minimum: 1, maximum: 3650, description: T('memory_search.param.days') },
          k: { type: 'integer', minimum: 1, maximum: 50, description: T('memory_search.param.k') },
          content_max: { type: 'integer', minimum: 0, maximum: 5000, description: T('memory_search.param.content_max') },
          explain: { type: 'boolean', description: T('memory_search.param.explain') },
        },
      },
    },
    {
      name: 'memory_find_similar',
      description: T('memory_find_similar.description'),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: T('memory_find_similar.param.id') },
          k: { type: 'integer', minimum: 1, maximum: 20, description: T('memory_find_similar.param.k') },
          content_max: { type: 'integer', minimum: 0, maximum: 5000, description: T('memory_find_similar.param.content_max') },
        },
      },
    },
    {
      name: 'memory_read',
      description: T('memory_read.description'),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: T('memory_read.param.id') },
          revision_id: {type:'integer',minimum:1,description:'查看该记录的历史快照，省略时查看当前版本。'},
          history_limit: {type:'integer',minimum:1,maximum:200,description:'最近版本列表长度，默认 10。'},
        },
      },
    },
    {
      name: 'memory_update',
      description: T('memory_update.description') + privacyLine(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: T('memory_update.param.id') },
          ...provenanceFields,
          source: {type:'string',description:'修改正文或来源类型时必填，注明新出处。'},
          content: {type:'string',description:'更正同一记录的正文，需要 source，原文会保存快照。'},
          rollback_rev_id: {type:'integer',minimum:1,description:'与 id 单独传入，恢复本条指定快照并保存当前版本。'},
          title: { type: 'string', description: '可选：更新标题。' },
          status: { type: 'string', enum: ['active', 'archived', 'stale'], description: T('memory_update.param.status') },
          importance: { type: 'integer', minimum: 1, maximum: 4, description: T('memory_update.param.importance') },
          goal: { type: 'string', description: T('memory_update.param.goal') },
          project: { type: 'string', description: T('memory_update.param.project') },
          keywords: { type: 'array', items: { type: 'string' }, description: T('memory_update.param.keywords') },
          refuted_by: { type: 'string', description: T('memory_update.param.refuted_by') },
        },
      },
    },
    {
      name: 'memory_project',
      description: T('memory_project.description'),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['project'],
        properties: {
          project: { type: 'string', description: T('memory_project.param.project') },
        },
      },
    },
    {
      name: 'memory_stats',
      description: '查看当前工作区记忆库健康状况与统计（各层条数、未复查条目、项目列表），支持备份 独立的 SQLite 快照 或在定期体检/Dream整理时批量标记已确认条目（last_verified_at）。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          backup: { type: 'boolean', description: '传 true 先执行 VACUUM INTO 生成 独立的 SQLite 快照。' },
          includeReviewSuggestions: {type:'boolean',description:'列出同层同项目疑似冲突、重复与未核实推测，最多 30 条提示。'},
          includeUnverified: { type: 'boolean', description: '传 true 列出待复查条目（最多 30 条）供体检核对。' },
          verifyIds: { type: 'array', items: { type: 'string' }, description: '体检确认仍然准确无误的记忆 id 列表，将刷新 last_verified_at 而不误改 updated_at。' },
          dreamSummary: { type: 'string', description: '可选：记录一条本次体检/整理的摘要到 dream_log。' },
        },
      },
    },
  ];
}

export async function runTool(name, args = {}, context = {}) {
  if (args.source_type !== undefined && !Object.hasOwn(sources,args.source_type)) throw Error('来源类型无效');
  if (args.treasured !== undefined && typeof args.treasured !== 'boolean') throw Error('珍藏标记需要布尔值');
  switch (name) {
    case 'memory_remember':
      return runRemember(args, context);
    case 'memory_search':
      return runSearch(args, context);
    case 'memory_find_similar':
      return runFindSimilar(args, context);
    case 'memory_read':
      return runRead(args, context);
    case 'memory_update':
      return runUpdate(args, context);
    case 'memory_project':
      return runProject(args, context);
    case 'memory_stats':
      return runStats(args, context);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function runRemember(args, context) {
  if (typeof args.source !== 'string' || !args.source.trim()) throw new Error('需要填写记忆来源 source');
  if (!Number.isInteger(args.importance) || args.importance < 1 || args.importance > 4) throw new Error('importance 取值 1 到 4');
  if (args.level !== undefined && !LEVELS.includes(args.level)) throw new Error('无效记忆层');

  const content = typeof args.content === 'string' ? args.content.trim() : '';
  if (!content) throw new Error(L('remember.error.content'));
  const project = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : null;
  if (project === null) throw new Error(L('remember.error.project', { global: globalProjectMarker() }));

  let keywords = normalizeKeywords(args.keywords);
  if (keywords.length === 0) {
    const missing =
      args.keywords === undefined ||
      args.keywords === null ||
      (typeof args.keywords === 'string' && args.keywords.trim() === '') ||
      (Array.isArray(args.keywords) && args.keywords.length === 0);
    if (missing) {
      const auto = extractKeywords(content);
      if (auto.length === 0) throw new Error(L('remember.error.keywords'));
      keywords = auto;
    } else {
      throw new Error(L('remember.error.keywordsEmpty', { received: String(args.keywords) }));
    }
  }

  const importanceRaw = coerceNumber(args.importance);
  if (importanceRaw === undefined) throw new Error(L('remember.error.importance'));
  const importance = Math.round(importanceRaw);
  const level = typeof args.level === 'string' && LEVELS.includes(args.level) ? args.level : 'fact';
  const subcategory =
    level === 'project' && typeof args.subcategory === 'string' && PROJECT_SUBCATEGORIES.includes(args.subcategory)
      ? args.subcategory
      : null;
  const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null;
  const goal = typeof args.goal === 'string' && args.goal.trim() ? args.goal.trim() : null;
  const corrected = coerceBoolean(args.corrected) ? 1 : 0;

  const { workspace, sessionId, dir, db } = resolveCtx(args, context);
  if (project && !isGlobalProject(project) && !project.includes(',')) {
    setCurrentProject(workspace, sessionId, project, dir);
  }

  let dfHint = '';
  try {
    const total = db.activeSearchableCount();
    if (total >= 50) {
      const hot = keywords
        .map((k) => ({ k, df: db.keywordDf(k) }))
        .filter((x) => x.df / total >= 0.03)
        .sort((a, b) => b.df - a.df);
      if (hot.length > 0) {
        dfHint = ` ⚠️ 关键词「${hot.slice(0, 3).map((x) => `${x.k}（${Math.round((x.df / total) * 100)}%）`).join('、')}」过于通用，建议改用更具体词汇。`;
      }
    }
  } catch {}

  const replacesRaw = normalizeKeywords(args.replaces);
  // Even near-identical memories can refer to different events.
  const row = db.transaction(() => {
    const active = db.list(level, {status:'active'});
    const targets = [...new Set(replacesRaw)].map(token => {
      const matches = db.findByIdAll(token);
      if (matches.length !== 1) throw new Error('找不到唯一的待更正记录，未写入：' + token);
      return matches[0];
    });
    const candidate = {level,title,content,keywords,project:['user','soul'].includes(level) ? null : project};
    const kept = active.filter(r=>!targets.some(t=>t.row.id===r.id));
    const similar = kept.find(r => (r.project ?? '') === (candidate.project ?? '')
      && similarity(r.content,content) >= DEDUP_THRESHOLD);
    if (similar) dfHint += ' 相似记录 ' + similar.id + ' 已独立保留。';
    const possible = kept.filter(r=>reviewReason(r,candidate));
    for (const other of possible.slice(0,3)) {
      dfHint += ' 待核对（' + reviewReason(other,candidate) + '）：' + other.id + '。';
    }
    const row = db.insert({
      treasured: args.treasured,
      source_type: args.source_type,
      level,
      title,
      content,
      project,
      subcategory,
      goal,
      importance,
      corrected,
      keywords,
      source_session: sessionId,
      source_note: args.source.trim(),
      editHistory_infoFrom: `jot-remember-${sessionId.slice(0, 8)}`,
    });
    for (const target of targets) {
      const ok = db.update(target.level, target.row.id, {
        status: 'archived',
        refuted_by: appendRefuted(target.row.refuted_by, row.id),
        editHistory: [target.row.editHistory_infoFrom, 'archive-' + sessionId].filter(Boolean).join('; '),
      }, 'replaced');
      if (!ok) throw new Error('无法归档，撤销本次更正');
    }
    return row;
  });
  markWritten(workspace, sessionId, [row.id], dir);
  return {
    text: `✅ 记忆已写入（${level}，id=${row.id}）。项目：${row.project ?? project}。关键词：${row.keywords.join(' / ')}。${dfHint}${replacesRaw.length ? ' 已归档旧记录：' + replacesRaw.join(', ') : ''}`,
  };
}

function runSearch(args, context) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) throw new Error('memory_search: query 必填且不能为空；浏览项目全景请使用 memory_project');

  const { workspace, sessionId, dir, db } = resolveCtx(args, context);
  const seen = readSeen(workspace, sessionId, dir);
  const explain = args.explain === true;

  const projList =
    typeof args.project === 'string' && args.project.trim()
      ? args.project.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  if (projList.length === 1 && !isGlobalProject(projList[0])) {
    setCurrentProject(workspace, sessionId, projList[0], dir);
  }
  const statusList =
    typeof args.status === 'string' && args.status.trim()
      ? args.status.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

  const daysRaw = coerceNumber(args.days);
  const days = daysRaw !== undefined && daysRaw > 0 ? daysRaw : null;
  const kRaw = coerceNumber(args.k);
  const k = kRaw !== undefined ? Math.max(1, Math.min(50, Math.round(kRaw))) : 10;
  const cmRaw = coerceNumber(args.content_max);
  const contentMax = cmRaw !== undefined ? Math.max(0, Math.min(5000, Math.round(cmRaw))) : 300;

  const explicitLevels = typeof args.level === 'string' && args.level.trim().length > 0;
  const levels = explicitLevels
    ? args.level.split(',').map((s) => s.trim()).filter((s) => LEVELS.includes(s))
    : ['fact', 'lesson', 'topic', 'rules'];

  const rows = levels.flatMap((lv) => {
    if (statusList.includes('all')) return db.list(lv);
    if (statusList.length === 1 && statusList[0] !== 'active') return db.list(lv, { status: statusList[0] });
    if (statusList.length > 1) return db.list(lv);
    return db.listSearchable(lv);
  });

  const filtered = filterSearchable(rows, {
    project: projList.length > 0 ? projList : null,
    status: statusList.length > 0 ? statusList : null,
    days,
  });
  const byId = new Map(filtered.map((r) => [r.id, r]));
  const ranked = search(query, toDocs(filtered), { k: filtered.length, explain });

  const blindCount = Math.min(5, k);
  const blind = ranked.slice(0, blindCount);
  const fresh = [];
  for (const h of ranked.slice(blindCount)) {
    if (fresh.length >= k - blindCount) break;
    if (!seen.has(h.id)) fresh.push(h);
  }
  const hits = [...blind, ...fresh];
  for (const h of hits) db.bumpHit(h.level, h.id);
  markSearched(workspace, sessionId, hits.map((h) => h.id), dir);

  const reordered = [...hits].sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0));
  const lines = [
    '提示：若两条冲突，请判断哪条过时（时间仅供参考）；需要完整原文或元数据时对 id 调用 memory_read。',
  ];
  if (reordered.length === 0) {
    lines.push(
      explicitLevels
        ? '未命中任何匹配记忆。'
        : '本次零命中（默认范围是 fact/lesson/topic/rules；要查人设与用户画像请传 level: "soul,user"；查旧账请传 status: "all"）。',
    );
  } else {
    for (const h of reordered) {
      const row = byId.get(h.id);
      const proj = `${projectLabel(row?.project ?? null)} : ${h.level}`;
      const rel = relativeTime(h.updated_at);
      const about = row?.keywords?.length ? row.keywords.join(', ') : (contentMax > 0 ? h.content.slice(0, contentMax) : h.content);
      const ref = row?.refuted_by ? `（已被 ${row.refuted_by} 取代）` : '';
      const preview = contentMax > 0 && h.content.length > contentMax ? `${h.content.slice(0, contentMax)}…` : h.content;
      lines.push(`[${proj}] [${h.id}] [${rel}] 关键词：${about}${ref}`);
      lines.push(`  ${sourceLabel(row)}\n  内容：${preview}`);
      if (explain && h.explain) {
        lines.push(
          `  explain: bm25=${h.explain.bm25} importance=${row?.importance ?? 1} recencyWeight=${h.explain.recencyWeight} status=${row?.status ?? 'active'} score=${Math.round(h.score * 100) / 100}`,
        );
      }
    }
  }
  return { text: lines.join('\n') };
}

function runFindSimilar(args, context) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('memory_find_similar: id 不能为空');

  const { workspace, sessionId, dir, db } = resolveCtx(args, context);
  const matches = db.findByIdAll(id);
  if (matches.length === 0) throw new Error(`memory_find_similar: 未找到记忆 ${id.slice(0, 12)}`);
  if (matches.length > 1) {
    throw new Error(
      `memory_find_similar: 短 id "${id}" 命中 ${matches.length} 条（${matches.map((m) => `${m.level}:${m.row.id}`).join('；')}），请改用完整 id`,
    );
  }
  const found = matches[0];
  const seen = readSeen(workspace, sessionId, dir);
  const kRaw = coerceNumber(args.k);
  const k = kRaw !== undefined ? Math.max(1, Math.min(20, Math.round(kRaw))) : 5;
  const cmRaw = coerceNumber(args.content_max);
  const contentMax = cmRaw !== undefined ? Math.max(0, Math.min(5000, Math.round(cmRaw))) : 200;

  const rows = LEVELS.flatMap((lv) => (lv === 'soul' || lv === 'user' ? [] : db.listSearchable(lv)));
  const candidates = rows.filter((r) => r.id !== found.row.id && !seen.has(r.id));
  const byId = new Map(candidates.map(r=>[r.id,r]));
  const hits = findSimilar(found.row.content, toDocs(candidates), k);
  markSearched(workspace, sessionId, hits.map((h) => h.id), dir);

  if (hits.length === 0) return { text: '未发现相似记忆条目。' };
  const lines = hits.map(
    (h) =>
      `[${h.level} ${h.id}] ${sourceLabel(byId.get(h.id))} 相似度 ${h.similarity.toFixed(3)} ${h.title ? `${h.title} ` : ''}${contentMax > 0 ? h.content.slice(0, contentMax) : h.content}`,
  );
  return { text: lines.join('\n') };
}

function runRead(args, context) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('memory_read: id 不能为空');

  const { workspace, sessionId, dir, db } = resolveCtx(args, context);
  const matches = db.findByIdAll(id);
  if (matches.length === 0) return { text: `未找到记忆 ${id}。` };
  if (matches.length > 1) {
    return {
      text: `短 id 命中 ${matches.length} 条记忆（前缀碰撞），请改用完整 id 重读：${matches.map((m) => `[${m.level}:${m.row.id}]`).join('、')}`,
    };
  }
  const current = matches[0].row;
  const row = args.revision_id ? db.revision(current.level,current.id,args.revision_id) : current;
  markAccessed(workspace, sessionId, [row.id], dir);
  const lines = [
    `[${row.level}] ${row.title || '(无标题)'}（状态：${row.status}，重要度：${row.importance}）`,
    `ID：${row.id}`,
    `来源：${sourceLabel(row)}（${row.source_session}）`,
    `出处全文：${row.source_note ?? '无'}`,
    `项目：${projectLabel(row.project)}${row.subcategory ? ` / ${row.subcategory}` : ''}`,
    `关键词：${row.keywords.join(', ') || '无'}`,
    `时间：创建=${new Date(row.created_at).toISOString()} | 更新=${new Date(row.updated_at).toISOString()}${row.last_verified_at ? ` | 上次确认=${new Date(row.last_verified_at).toISOString()}` : ''}`,
  ];
  if (args.revision_id) lines.unshift('历史快照 #' + args.revision_id + '，仅供核对');
  const revisions = db.history(current.level,current.id,args.history_limit);
  for (const r of revisions) lines.push('版本 #' + r.rev_id + ' ' + new Date(r.saved_at).toISOString() + ' ' + r.reason);
  if (row.goal) lines.push(`目标：${row.goal}`);
  if (row.refuted_by) lines.push(`已被取代：${row.refuted_by}`);
  if (row.editHistory_infoFrom) lines.push(`编辑史：${row.editHistory_infoFrom}`);
  lines.push(`内容：\n${row.content}`);
  return { text: lines.join('\n') };
}

function runUpdate(args, context) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) throw new Error('memory_update: id 不能为空');

  const { workspace, sessionId, dir, db } = resolveCtx(args, context);
  const matches = db.findByIdAll(id);
  if (matches.length > 1) {
    const list = matches.map((m) => `${m.level}:${m.row.id} ${m.row.title || m.row.content.slice(0, 30)}`).join('；');
    throw new Error(`memory_update: 短 id "${id}" 命中 ${matches.length} 条（${list}），请改用完整 id`);
  }
  const found = matches[0];
  if (!found) return { text: `更新失败：未找到记忆 ${id}。`, isError: true };

  const patch = {};
  if ('rollback_rev_id' in args) {
    if (Object.keys(args).length !== 2) throw Error('回滚只能传 id 和 rollback_rev_id');
    db.restore(found.level,found.row.id,args.rollback_rev_id);
    markWritten(workspace,sessionId,[found.row.id],dir);
    return {text:'已恢复版本 #' + args.rollback_rev_id + '，回滚前的状态另有快照。'};
  }
  if (args.status === 'active' && found.row.refuted_by && args.refuted_by !== '') {
    throw Error('该条已有替代记录，先核对替代关系再恢复。');
  }
  if ('treasured' in args) patch.treasured = args.treasured;
  if ('content' in args || 'source_type' in args || 'source' in args) {
    if (!args.source?.trim()) throw Error('更正正文或变更来源需要填写新出处 source');
    if ('content' in args) {
      if (!args.content?.trim()) throw Error('正文不能为空');
      patch.content = args.content.trim();
      if (!normalizeKeywords(args.keywords).length) patch.keywords = extractKeywords(patch.content);
    }
    patch.source_note = args.source.trim();
    patch.source_session = sessionId;
    patch.source_type = args.source_type ?? 'agent_summary';
    patch.last_verified_at = null;
  }
  if (typeof args.title === 'string' && args.title.trim()) patch.title = args.title.trim();
  if (typeof args.status === 'string' && ['active', 'archived', 'stale'].includes(args.status)) {
    patch.status = args.status;
  }
  const imp = coerceNumber(args.importance);
  if (imp !== undefined) patch.importance = Math.round(imp);
  if (typeof args.goal === 'string' && args.goal.trim() && found.level === 'topic') patch.goal = args.goal.trim();
  if (typeof args.project === 'string' && ['project', 'fact', 'lesson', 'rules', 'topic'].includes(found.level)) {
    const cleared = args.project.trim() === '';
    patch.project = cleared ? (found.level === 'project' ? '全局' : null) : args.project.trim();
    if (!cleared && !isGlobalProject(patch.project) && !patch.project.includes(',')) {
      setCurrentProject(workspace, sessionId, patch.project, dir);
    }
  }
  const kw = normalizeKeywords(args.keywords);
  if (kw.length > 0) patch.keywords = kw;

  if (typeof args.refuted_by === 'string') {
    const raw = args.refuted_by.trim();
    if (raw === '') {
      patch.refuted_by = null;
    } else {
      const target = db.findByIdAll(raw);
      if (target.length !== 1) {
        throw new Error(`memory_update: refuted_by "${raw}" 匹配到 ${target.length} 条，请传唯一或完整 id`);
      }
      if (target[0].row.id === found.row.id) throw new Error('memory_update: refuted_by 不能指向自己');
      patch.refuted_by = target[0].row.id;
    }
  }

  if (Object.keys(patch).length > 0) {
    const action = patch.status === 'archived' ? 'archive' : patch.status === 'stale' ? 'stale' : 'update';
    patch.editHistory = `${found.row.editHistory_infoFrom ? `${found.row.editHistory_infoFrom}; ` : ''}jot-${action}-${sessionId.slice(0, 8)}`;
  }

  const ok = Object.keys(patch).length > 0 ? db.update(found.level, found.row.id, patch) : true;
  if (ok && Object.keys(patch).length > 0) markWritten(workspace, sessionId, [found.row.id], dir);
  if (!ok) return {text:'更新失败：未应用修改。',isError:true};
  const changed = db.findByIdAll(found.row.id)[0].row;
  const suggestions = changed.status !== 'active' ? [] : db.list(found.level,{status:'active'})
    .filter(r=>r.id!==changed.id && reviewReason(changed,r)).slice(0,3)
    .map(r=>'待核对（' + reviewReason(changed,r) + '）：' + r.id);
  return {text:[`✅ 已更新（${changed.level} ${changed.id}）。`,...suggestions].join('\n')};
}

function runProject(args, context) {
  const project = typeof args.project === 'string' ? args.project.trim() : '';
  if (!project) throw new Error('memory_project: project 参数不能为空');

  const { workspace, sessionId, dir, db } = resolveCtx(args, context);
  if (!isGlobalProject(project) && !project.includes(',')) {
    setCurrentProject(workspace, sessionId, project, dir);
  }
  markProjectQueried(workspace, sessionId, project, dir);
  const text = buildProjectSectionText(db, workspace, project, dir);
  return { text: text ?? L('project.empty', { name: project }) };
}

function runStats(args, context) {
  const { workspace, dir, db } = resolveCtx(args, context);
  const lines = [`=== langjian-memory 记忆库体检报告 ===`, `工作区：${workspace}`, `数据库：${memoryDbPath(workspace, dir)}`];

  let backupNote = '';
  if (coerceBoolean(args.backup)) {
    const res = backupMemoryDb(workspace, dir);
    backupNote = res.ok
      ? res.skipped
        ? `备份已最新（跳过重复）：${res.path}`
        : `已生成一致性备份：${res.path}`
      : `备份失败：${res.error || '未知错误'}`;
    lines.push(backupNote);
  }

  const verifyIds = normalizeKeywords(args.verifyIds);
  if (verifyIds.length > 0) {
    const targets = [];
    for (const id of verifyIds) {
      const m = db.findByIdAll(id);
      if (m.length === 1) targets.push({ level: m[0].level, id: m[0].row.id });
    }
    const count = db.stampVerified(targets, Date.now());
    lines.push(`已刷新 ${count} 条记忆的确认时间（last_verified_at）。`);
  }

  if (typeof args.dreamSummary === 'string' && args.dreamSummary.trim()) {
    db.logDream(args.dreamSummary.trim(), { verifyCount: verifyIds.length }, 'manual-checkup');
    lines.push(`已记入 dream_log：${args.dreamSummary.trim()}`);
  }

  lines.push('');
  lines.push('【各层数量分布】');
  let totalActive = 0;
  for (const lv of LEVELS) {
    const a = db.count(lv, 'active');
    const s = db.count(lv, 'stale');
    const ar = db.count(lv, 'archived');
    totalActive += a;
    lines.push(`- ${lv}: active=${a}, stale=${s}, archived=${ar}`);
  }
  lines.push(`合计 active：${totalActive}`);

  const projects = db.listProjectNames();
  lines.push(`已记录项目（${projects.length}）：${projects.join(' / ') || '暂无'}`);

  const lastDream = db.lastDreamLog();
  if (lastDream) {
    lines.push(`上次整理记录：${new Date(lastDream.run_at).toISOString().slice(0, 16).replace('T', ' ')} — ${lastDream.summary}`);
  }

  if (args.includeReviewSuggestions) {
    const rows = LEVELS.flatMap(level=>db.list(level,{status:'active'}));
    const review = reviewList(rows);
    lines.push('待核对（只作提示，不合并或覆盖）：',...(review.length ? review : ['暂无候选']));
  }
  if (coerceBoolean(args.includeUnverified)) {
    lines.push('');
    lines.push('【待复查 active 条目预览（最多 30 条）】');
    const unverified = [];
    for (const lv of LEVELS) {
      for (const r of db.list(lv, { status: 'active' })) {
        if (!r.last_verified_at || Date.now() - r.last_verified_at > 15 * 86_400_000) {
          unverified.push(r);
        }
      }
    }
    if (unverified.length === 0) {
      lines.push('全部 active 条目均在 15 天内复查过！');
    } else {
      for (const r of unverified.slice(0, 30)) {
        lines.push(`- [${r.level}] [${r.id}] (${relativeTime(r.updated_at)}) ${sourceLabel(r)} ${r.content.slice(0, 80)}`);
      }
      if (unverified.length > 30) lines.push(`... 还有 ${unverified.length - 30} 条未列出`);
    }
  }

  return { text: lines.join('\n') };
}
