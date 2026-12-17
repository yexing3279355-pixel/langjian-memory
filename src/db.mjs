/**
 * langjian-memory — 七层 SQLite 存储层（基于 Node 内置 node:sqlite）。
 * 移植并兼容 Phant0Meow/dsh-meow-memory (MIT) Schema。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fillTemplate, getPromptLang, keyedValue } from './prompts.mjs';

export const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules'];
export const SEARCHABLE_LEVELS = ['fact', 'lesson', 'topic', 'rules'];
export const PROJECT_SUBCATEGORIES = ['overview', 'structure', 'decisions', 'quotes', 'ops', 'todo'];

export const GLOBAL_PROJECT_CANON = '全局';
export const GLOBAL_PROJECT_CANON_EN = 'global';
export const DEFAULT_DATA_DIR = '.langjian-memory';

const lbl = (key, params) => fillTemplate(keyedValue('labels', key), params);

export function relativeTime(ms) {
  if (!ms) return lbl('time.none');
  const diff = Date.now() - ms;
  if (diff < 60_000) return lbl('time.justNow');
  if (diff < 3600_000) return lbl('time.minutes', { n: String(Math.floor(diff / 60_000)) });
  if (diff < 86_400_000) return lbl('time.hours', { n: String(Math.floor(diff / 3600_000)) });
  if (diff < 30 * 86_400_000) return lbl('time.days', { n: String(Math.floor(diff / 86_400_000)) });
  return new Date(ms).toISOString().slice(0, 10);
}

let markerCache = null;

export function globalProjectMarker() {
  const lang = getPromptLang();
  if (markerCache !== null && markerCache.lang === lang) return markerCache.marker;
  let marker;
  try {
    marker = lbl('project.global');
  } catch {
    marker = GLOBAL_PROJECT_CANON;
  }
  markerCache = { lang, marker };
  return marker;
}

export function isGlobalProject(field) {
  if (field === null || field === undefined) return false;
  const trimmed = String(field).trim();
  if (trimmed === GLOBAL_PROJECT_CANON) return true;
  if (trimmed.toLowerCase() === GLOBAL_PROJECT_CANON_EN) return true;
  return trimmed.toLowerCase() === globalProjectMarker().toLowerCase();
}

export function isGlobalScope(field) {
  if (field === null || field === undefined) return true;
  const trimmed = String(field).trim();
  return trimmed === '' || isGlobalProject(trimmed);
}

export function projectList(field) {
  if (!field || isGlobalProject(field)) return [];
  return String(field).split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

export function projectCovers(field, name) {
  if (field === null || field === undefined || isGlobalProject(field)) return true;
  return projectList(field).includes(name);
}

export function projectLabel(field) {
  if (isGlobalProject(field)) return globalProjectMarker();
  if (field === null || field === undefined || field === '') return lbl('project.unlabeled');
  return projectList(field).join('/');
}

export function newId(now = Date.now()) {
  const t = now.toString(36).padStart(9, '0');
  return t + '-' + randomUUID().replace(/-/g, '').slice(0, 26);
}

// Never fall back to an existing DSH or Antigravity database.
export function resolveDataDir() { return DEFAULT_DATA_DIR; }

export function memoryDbPath(workspace, dir = DEFAULT_DATA_DIR) {
  return join(workspace, dir, 'memory.db');
}

const COMMON_COLS = `
  id TEXT PRIMARY KEY,
  title TEXT,
  content TEXT NOT NULL,
  importance INTEGER NOT NULL DEFAULT 1,
  keywords TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  source_session TEXT,
  source_note TEXT,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_verified_at INTEGER,
  last_accessed_at INTEGER,
  refuted_by TEXT,
  editHistory_infoFrom TEXT
`;

const SCHEMAS = {
  soul: `CREATE TABLE IF NOT EXISTS soul (${COMMON_COLS})`,
  user: `CREATE TABLE IF NOT EXISTS user (${COMMON_COLS})`,
  project: `CREATE TABLE IF NOT EXISTS project (${COMMON_COLS}, project TEXT NOT NULL, subcategory TEXT)`,
  fact: `CREATE TABLE IF NOT EXISTS fact (${COMMON_COLS}, project TEXT)`,
  lesson: `CREATE TABLE IF NOT EXISTS lesson (${COMMON_COLS}, corrected INTEGER NOT NULL DEFAULT 0, project TEXT)`,
  topic: `CREATE TABLE IF NOT EXISTS topic (${COMMON_COLS}, goal TEXT, project TEXT)`,
  rules: `CREATE TABLE IF NOT EXISTS rules (${COMMON_COLS}, project TEXT)`,
};

export class MemoryDb {
  constructor(path) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version > 2) throw new Error('数据库来自更高版本，停止打开');
      if (version < 2 && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) {
        this.snapshot('before-v02');
      }
      this.db.exec('PRAGMA journal_mode = WAL');
      if (version < 2) this.transaction(() => this.initialize());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  initialize() {
    for (const level of LEVELS) this.db.exec(SCHEMAS[level]);
    this.db.exec(`CREATE TABLE IF NOT EXISTS dream_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_at INTEGER NOT NULL,
      summary TEXT,
      changes TEXT,
      note TEXT
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS windows (
      session_id TEXT PRIMARY KEY,
      workspace TEXT,
      last_event_time INTEGER,
      last_dream_time INTEGER,
      dream_owner TEXT,
      dream_started_at INTEGER,
      dream_progress_at INTEGER,
      dream_group_idx INTEGER,
      dream_T INTEGER
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS dream_meta (
      key TEXT PRIMARY KEY,
      value INTEGER
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS dream_skip (
      session_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      skip_dream INTEGER NOT NULL DEFAULT 1,
      skip_inject INTEGER NOT NULL DEFAULT 0,
      skip_write INTEGER NOT NULL DEFAULT 0
    )`);
    this.upgrade();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_revisions(
        rev_id INTEGER PRIMARY KEY,
        level TEXT NOT NULL, memory_id TEXT NOT NULL, saved_at INTEGER NOT NULL,
        reason TEXT NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_history ON memory_revisions(level,memory_id,rev_id);
      PRAGMA user_version = 2;
    `);
  }

  snapshot(label = 'manual') {
    const folder = join(dirname(this.path), 'backups');
    mkdirSync(folder, {recursive:true});
    const dest = join(folder, label + '-' + Date.now() + '-' + randomUUID() + '.db');
    const temp = dest + '.tmp';
    this.vacuumInto(temp);
    const check = new DatabaseSync(temp, { readOnly:true });
    try {
      if (check.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
        throw new Error('备份校验失败，未继续操作');
      }
    } finally { check.close(); }
    renameSync(temp, dest);
    return dest;
  }

  p(sql) {
    const exec = (m, args) => {
      try {
        return this.db.prepare(sql)[m](...args);
      } catch (e) {
        if (this.db.isTransaction) throw e;
        const msg = String(e?.message ?? e);
        if (!/disk I\/O|database is locked|not open/i.test(msg)) throw e;
        try { this.db.close(); } catch {}
        this.db = new DatabaseSync(this.path);
        this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec('PRAGMA busy_timeout = 5000');
        return this.db.prepare(sql)[m](...args);
      }
    };
    return {
      run: (...args) => exec('run', args),
      get: (...args) => exec('get', args),
      all: (...args) => exec('all', args),
    };
  }

  addColumn(table, col, ddl) {
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      return true;
    } catch (e) {
      if (/duplicate column name/i.test(String(e?.message ?? e))) return false;
      throw e;
    }
  }

  upgrade() {
    for (const level of LEVELS) {
      const cols = new Set(this.p(`PRAGMA table_info(${level})`).all().map((c) => c.name));
      if (!cols.has('treasured')) this.db.exec(`ALTER TABLE ${level} ADD COLUMN treasured INTEGER NOT NULL DEFAULT 0 CHECK(treasured IN (0,1))`);
      if (!cols.has('source_type')) this.db.exec(`ALTER TABLE ${level} ADD COLUMN source_type TEXT NOT NULL DEFAULT 'legacy'`);
      if (!cols.has('source_note')) this.addColumn(level, 'source_note', 'TEXT');
      if (cols.has('dream_at')) {
        this.db.exec(`UPDATE ${level} SET updated_at = MAX(COALESCE(updated_at, 0), COALESCE(dream_at, 0)) WHERE dream_at IS NOT NULL`);
        this.db.exec(`ALTER TABLE ${level} DROP COLUMN dream_at`);
      }
      if (level === 'project' && !cols.has('subcategory')) this.addColumn(level, 'subcategory', 'TEXT');
      if (level === 'topic' && !cols.has('project')) this.addColumn(level, 'project', 'TEXT');
      if (!cols.has('editHistory_infoFrom')) this.addColumn(level, 'editHistory_infoFrom', 'TEXT');
      if (!cols.has('last_verified_at')) this.addColumn(level, 'last_verified_at', 'INTEGER');
      if (!cols.has('refuted_by')) this.addColumn(level, 'refuted_by', 'TEXT');
    }
  }

  vacuumInto(target) {
    this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  insert(row) {
    const now = Date.now();
    const full = {
      id: row.id ?? newId(now),
      level: row.level,
      title: row.title ?? null,
      content: row.content,
      importance: row.importance ?? 1,
      keywords: row.keywords ?? [],
      status: row.status ?? 'active',
      corrected: row.corrected ?? 0,
      project: row.project ?? null,
      subcategory: row.subcategory ?? null,
      goal: row.goal ?? null,
      treasured: Boolean(row.treasured),
      source_type: row.source_type ?? 'agent_summary',
      source_note: row.source_note ?? null,
      source_session: row.source_session ?? null,
      hit_count: row.hit_count ?? 0,
      created_at: row.created_at ?? now,
      updated_at: row.updated_at ?? now,
      last_verified_at: row.last_verified_at ?? null,
      last_accessed_at: row.last_accessed_at ?? null,
      refuted_by: row.refuted_by ?? null,
      editHistory_infoFrom: row.editHistory_infoFrom ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO ${full.level} (id, title, content, importance, keywords, status, source_session, source_note, source_type, treasured, hit_count, created_at, updated_at, last_verified_at, last_accessed_at, refuted_by, editHistory_infoFrom
          ${full.level === 'project' ? ', project, subcategory' : ''}
          ${full.level === 'fact' || full.level === 'lesson' || full.level === 'rules' ? ', project' : ''}
          ${full.level === 'lesson' ? ', corrected' : ''}
          ${full.level === 'topic' ? ', goal, project' : ''}
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          ${full.level === 'project' ? ', ?, ?' : ''}
          ${full.level === 'fact' || full.level === 'lesson' || full.level === 'rules' ? ', ?' : ''}
          ${full.level === 'lesson' ? ', ?' : ''}
          ${full.level === 'topic' ? ', ?, ?' : ''}
        )`,
      )
      .run(
        full.id,
        full.title,
        full.content,
        full.importance,
        JSON.stringify(full.keywords),
        full.status,
        full.source_session,
        full.source_note,
        full.source_type,
        Number(full.treasured),
        full.hit_count,
        full.created_at,
        full.updated_at,
        full.last_verified_at,
        full.last_accessed_at,
        full.refuted_by,
        full.editHistory_infoFrom,
        ...(full.level === 'project' ? [full.project ?? '', full.subcategory] : []),
        ...(full.level === 'fact' || full.level === 'lesson' || full.level === 'rules' ? [full.project] : []),
        ...(full.level === 'lesson' ? [full.corrected] : []),
        ...(full.level === 'topic' ? [full.goal, full.project] : []),
      );
    return full;
  }

  findById(id) {
    const prefix = id.length < 36;
    for (const level of LEVELS) {
      const sql = prefix ? `SELECT * FROM ${level} WHERE id LIKE ?` : `SELECT * FROM ${level} WHERE id = ?`;
      const r = this.p(sql).get(prefix ? `${id}%` : id);
      if (r) return { row: this.fromRow(level, r), level };
    }
    return undefined;
  }

  findByIdAll(id) {
    if (!/^[a-z0-9-]{1,36}$/i.test(id)) return [];
    const prefix = id.length < 36;
    const out = [];
    for (const level of LEVELS) {
      const sql = prefix ? `SELECT * FROM ${level} WHERE id LIKE ?` : `SELECT * FROM ${level} WHERE id = ?`;
      const rows = this.p(sql).all(prefix ? `${id}%` : id);
      for (const r of rows) out.push({ row: this.fromRow(level, r), level });
    }
    return out;
  }

  activeSearchableCount() {
    let n = 0;
    for (const level of SEARCHABLE_LEVELS) {
      n += this.p(`SELECT COUNT(*) AS c FROM ${level} WHERE status = 'active'`).get()?.c ?? 0;
    }
    return n;
  }

  keywordDf(term) {
    const like = `%"${String(term).replace(/"/g, '')}"%`;
    let n = 0;
    for (const level of SEARCHABLE_LEVELS) {
      n += this.p(`SELECT COUNT(*) AS c FROM ${level} WHERE status = 'active' AND keywords LIKE ?`).get(like)?.c ?? 0;
    }
    return n;
  }

  history(level, id, limit=10) {
    return this.p('SELECT rev_id, saved_at, reason FROM memory_revisions WHERE level=? AND memory_id=? ORDER BY rev_id DESC LIMIT ?')
      .all(level, id, limit);
  }

  revision(level, id, revId) {
    const rev = this.p('SELECT snapshot FROM memory_revisions WHERE rev_id=? AND level=? AND memory_id=?')
      .get(revId, level, id);
    if (!rev) throw new Error('该版本不存在或属于其他记忆');
    return JSON.parse(rev.snapshot);
  }

  restore(level, id, revId) {
    return this.transaction(() => {
      const old = this.revision(level, id, revId);
      const current = this.findByIdAll(id)[0]?.row;
      if (!current || old.id !== id || current.level !== level) throw new Error('版本与当前记录不匹配');
      if (current.refuted_by !== old.refuted_by) {
        throw new Error('这次更正涉及其他记录。请用 memory_read 查看替代关系，再显式更正，避免同时启用冲突版本。');
      }
      // Restore the saved fields, but keep original identity, access counters and audit trail.
      const ok = this.update(level,id,{
        ...old, editHistory:[current.editHistory_infoFrom, 'restore-' + revId].filter(Boolean).join('; ')
      }, 'pre_rollback');
      if (!ok) throw new Error('回滚未生效');
    });
  }

  update(level, id, patch, reason = 'update') {
    if (!this.db.isTransaction) return this.transaction(() => this.update(level,id,patch,reason));
    const sets = [];
    const args = [];
    let contentChanged = false;
    const push = (col, val, content = false) => {
      sets.push(`${col} = ?`);
      args.push(val);
      if (content) contentChanged = true;
    };
    if (patch.treasured !== undefined) push('treasured',Number(patch.treasured));
    for (const key of ['source_type','source_note','source_session','last_verified_at']) {
      if (patch[key] !== undefined) push(key,patch[key]);
    }
    if (patch.content !== undefined) push('content', patch.content, true);
    if (patch.title !== undefined) push('title', patch.title, true);
    if (patch.importance !== undefined) push('importance', patch.importance);
    if (patch.keywords !== undefined) push('keywords', JSON.stringify(patch.keywords));
    if (patch.status !== undefined) push('status', patch.status, true);
    if (patch.corrected !== undefined && level === 'lesson') push('corrected', patch.corrected);
    if (patch.project !== undefined && (level === 'project' || level === 'fact' || level === 'lesson' || level === 'rules' || level === 'topic')) {
      push('project', patch.project);
    }
    if (patch.subcategory !== undefined && level === 'project') push('subcategory', patch.subcategory);
    if (patch.goal !== undefined && level === 'topic') push('goal', patch.goal, true);
    if (patch.editHistory !== undefined) push('editHistory_infoFrom', patch.editHistory);
    if (patch.refuted_by !== undefined) push('refuted_by', patch.refuted_by);
    if (sets.length === 0) return false;
    if (contentChanged) push('updated_at', Date.now());

    let targetId = id;
    if (id.length < 36) {
      const matches = this.p(`SELECT id FROM ${level} WHERE id LIKE ?`).all(`${id}%`);
      if (matches.length !== 1) return false;
      targetId = matches[0].id;
    }
    const before = this.p(`SELECT * FROM ${level} WHERE id=?`).get(targetId);
    if (!before) return false;
    this.p('INSERT INTO memory_revisions(level,memory_id,saved_at,reason,snapshot) VALUES(?,?,?,?,?)')
      .run(level,targetId,Date.now(),reason,JSON.stringify(this.fromRow(level,before)));
    const res = this.p(`UPDATE ${level} SET ${sets.join(', ')} WHERE id = ?`).run(...args, targetId);
    return res.changes > 0;
  }

  list(level, opts = {}) {
    const where = [];
    const args = [];
    if (opts.status) {
      where.push('status = ?');
      args.push(opts.status);
    }
    if (opts.project !== undefined && (level === 'project' || level === 'fact' || level === 'lesson' || level === 'rules')) {
      where.push('project = ?');
      args.push(opts.project);
    }
    const sql = `SELECT * FROM ${level}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC`;
    return this.p(sql).all(...args).map((r) => this.fromRow(level, r));
  }

  listSearchable(level) {
    const active = this.list(level, { status: 'active' });
    if (level !== 'project') return active;
    const todoDone = this.p(`SELECT * FROM project WHERE status = 'stale' AND subcategory = 'todo'`)
      .all()
      .map((r) => this.fromRow('project', r));
    return [...active, ...todoDone];
  }

  bumpHit(level, id) {
    this.p(`UPDATE ${level} SET hit_count = hit_count + 1, last_accessed_at = ? WHERE id = ?`).run(Date.now(), id);
  }

  count(level, status) {
    if (status) {
      return this.p(`SELECT COUNT(*) AS n FROM ${level} WHERE status = ?`).get(status).n;
    }
    return this.p(`SELECT COUNT(*) AS n FROM ${level}`).get().n;
  }

  listProjectNames() {
    const names = new Set();
    for (const level of ['project', 'fact', 'lesson', 'topic', 'rules']) {
      const rows = this.p(`SELECT project FROM ${level} WHERE project IS NOT NULL AND project != ''`).all();
      for (const r of rows) {
        for (const n of projectList(r.project)) names.add(n);
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  idsBySession(sessionId) {
    const out = [];
    for (const level of LEVELS) {
      const rows = this.p(`SELECT id FROM ${level} WHERE source_session = ?`).all(sessionId);
      for (const r of rows) out.push({ level, id: r.id });
    }
    return out;
  }

  stampVerified(targets, time = Date.now()) {
    let n = 0;
    for (const { level, id } of targets) {
      n += this.p(`UPDATE ${level} SET last_verified_at = MAX(COALESCE(last_verified_at, 0), ?) WHERE id = ?`).run(time, id).changes;
    }
    return n;
  }

  logDream(summary, changes, note = '') {
    this.p('INSERT INTO dream_log (run_at, summary, changes, note) VALUES (?, ?, ?, ?)').run(
      Date.now(),
      summary,
      JSON.stringify(changes),
      note,
    );
  }

  lastDreamLog() {
    return this.p('SELECT * FROM dream_log ORDER BY run_at DESC LIMIT 1').get() || null;
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }

  fromRow(level, r) {
    let keywords = [];
    try {
      keywords = JSON.parse(String(r.keywords ?? '[]'));
    } catch {
      keywords = [];
    }
    return {
      id: String(r.id),
      level,
      title: r.title == null ? null : String(r.title),
      content: String(r.content),
      importance: Number(r.importance ?? 1),
      keywords,
      status: String(r.status),
      corrected: Number(r.corrected ?? 0),
      project: r.project == null ? null : String(r.project),
      subcategory: r.subcategory == null ? null : String(r.subcategory),
      goal: r.goal == null ? null : String(r.goal),
      treasured: Boolean(r.treasured),
      source_type: r.source_type,
      source_note: r.source_note ?? null,
      source_session: r.source_session == null ? null : String(r.source_session),
      hit_count: Number(r.hit_count ?? 0),
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
      last_verified_at: r.last_verified_at == null ? null : Number(r.last_verified_at),
      last_accessed_at: r.last_accessed_at == null ? null : Number(r.last_accessed_at),
      refuted_by: r.refuted_by == null ? null : String(r.refuted_by),
      editHistory_infoFrom: r.editHistory_infoFrom == null ? null : String(r.editHistory_infoFrom),
    };
  }
}

const dbCache = new Map();

export function getDb(workspace, preferredDir) {
  const dir = resolveDataDir(workspace, preferredDir);
  const key = `${workspace}\u0000${dir}`;
  const hit = dbCache.get(key);
  if (hit !== undefined) {
    hit.lastUsed = Date.now();
    return hit.db;
  }
  const db = new MemoryDb(memoryDbPath(workspace, dir));
  dbCache.set(key, { db, lastUsed: Date.now() });
  return db;
}

export function closeAllDbs() {
  for (const { db } of dbCache.values()) db.close();
  dbCache.clear();
}

export function backupMemoryDb(workspace, preferredDir) {
  try {
    const dir = resolveDataDir(workspace, preferredDir);
    const dbPath = memoryDbPath(workspace, dir);
    if (!existsSync(dbPath)) return { ok: false, path: dbPath };
    const bakPath = getDb(workspace, dir).snapshot();
    return { ok: true, skipped: false, path: bakPath };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
