/**
 * langjian-memory — BM25 + 艾宾浩斯衰减检索与中文 bigram 命中引擎。
 * 移植自 Phant0Meow/dsh-meow-memory (MIT)。
 */
import { getPromptLang } from './prompts.mjs';

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3005\u30fc]/u;
const WORD = /[\p{L}\p{N}]/u;

function classify(cp) {
  if (CJK.test(cp)) return 'cjk';
  if (WORD.test(cp)) return 'word';
  return 'skip';
}

const EN_STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but', 'by',
  'can', 'cannot', 'could', 'd', 'did', 'do', 'does', 'doing', 'don', 'down', 'during',
  'each', 'few', 'for', 'from', 'further', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers',
  'herself', 'him', 'himself', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself',
  'just', 'll', 'm', 'me', 'more', 'most', 'my', 'myself', 'no', 'nor', 'not', 'now',
  'of', 'off', 'on', 'once', 'only', 'or', 'other', 'ought', 'our', 'ours', 'ourselves', 'out', 'over', 'own',
  're', 's', 'same', 'she', 'should', 'so', 'some', 'such', 't', 'than', 'that', 'the', 'their', 'theirs',
  'them', 'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
  'under', 'until', 'up', 've', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while',
  'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your', 'yours', 'yourself', 'yourselves',
]);

const ZH_HIT_STOPWORDS = new Set([
  '自己', '什么', '有点', '不是', '还是', '还有', '已经', '这个', '那个', '现在',
  '然后', '所以', '但是', '如果', '可以', '需要', '怎么', '继续', '时候', '地方',
  '没有', '就是', '只是', '只有', '关于', '因为', '应该', '可能', '一下', '一点',
  '直接', '开始', '最后', '接着', '其他', '其它', '当前', '以及', '并且', '或者',
  '两个', '我们', '你们', '他们', '她们', '它们',
]);

const PORTER_STEP2 = {
  ational: 'ate', tional: 'tion', enci: 'ence', anci: 'ance', izer: 'ize', bli: 'ble',
  alli: 'al', entli: 'ent', eli: 'e', ousli: 'ous', ization: 'ize', ation: 'ate',
  ator: 'ate', alism: 'al', iveness: 'ive', fulness: 'ful', ousness: 'ous', aliti: 'al',
  iviti: 'ive', biliti: 'ble', logi: 'log',
};
const PORTER_STEP3 = {
  icate: 'ic', ative: '', alize: 'al', iciti: 'ic', ical: 'ic', ful: '', ness: '',
};

const CONS = '[^aeiou]';
const VOW = '[aeiouy]';
const CONS_SEQ = `${CONS}[^aeiouy]*`;
const VOW_SEQ = `${VOW}[aeiou]*`;
const MGR0 = new RegExp(`^(${CONS_SEQ})?${VOW_SEQ}${CONS_SEQ}`);
const MEQ1 = new RegExp(`^(${CONS_SEQ})?${VOW_SEQ}${CONS_SEQ}(${VOW_SEQ})?$`);
const MGR1 = new RegExp(`^(${CONS_SEQ})?${VOW_SEQ}${CONS_SEQ}${VOW_SEQ}${CONS_SEQ}`);
const HAS_VOWEL = new RegExp(`^(${CONS_SEQ})?${VOW}`);

export function stemEn(word) {
  let w = word;
  if (w.length <= 2) return w;

  if (/(ss|i)es$/.test(w)) w = w.replace(/(ss|i)es$/, '$1');
  else if (/([^s])s$/.test(w)) w = w.replace(/([^s])s$/, '$1');

  if (/eed$/.test(w)) {
    const stem = w.slice(0, -3);
    if (MGR0.test(stem)) w = w.slice(0, -1);
  } else if (/(ed|ing)$/.test(w)) {
    const stem = w.replace(/(ed|ing)$/, '');
    if (HAS_VOWEL.test(stem)) {
      w = stem;
      if (/(at|bl|iz)$/.test(w)) w += 'e';
      else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      else if (new RegExp(`^${CONS_SEQ}${VOW}[^aeiouwxy]$`).test(w)) w += 'e';
    }
  }

  if (/y$/.test(w)) {
    const stem = w.slice(0, -1);
    if (HAS_VOWEL.test(stem)) w = `${stem}i`;
  }

  for (const [suffix, repl] of Object.entries(PORTER_STEP2)) {
    if (w.endsWith(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (MGR0.test(stem)) w = stem + repl;
      break;
    }
  }
  for (const [suffix, repl] of Object.entries(PORTER_STEP3)) {
    if (w.endsWith(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (MGR0.test(stem)) w = stem + repl;
      break;
    }
  }

  const step4 = /(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/;
  if (step4.test(w)) {
    const stem = w.replace(step4, '');
    if (MGR1.test(stem)) w = stem;
  } else if (/(s|t)(ion)$/.test(w)) {
    const stem = w.replace(/(s|t)(ion)$/, '$1');
    if (MGR1.test(stem)) w = stem;
  }

  if (/e$/.test(w)) {
    const stem = w.slice(0, -1);
    if (MGR1.test(stem) || (MEQ1.test(stem) && !new RegExp(`^${CONS_SEQ}${VOW}[^aeiouwxy]$`).test(stem))) {
      w = stem;
    }
  }
  if (/ll$/.test(w) && MGR1.test(w)) w = w.slice(0, -1);

  return w;
}

function normalizeEn(tokens) {
  const out = [];
  for (const t of tokens) {
    if (EN_STOPWORDS.has(t)) continue;
    out.push(/^[a-z]+$/.test(t) ? stemEn(t) : t);
  }
  return out;
}

export function tokenize(text) {
  const lang = getPromptLang().toLowerCase().split(/[-_]/)[0];
  const cps = Array.from(String(text || '').normalize('NFKC'));
  const out = [];
  let i = 0;
  while (i < cps.length) {
    const cls = classify(cps[i]);
    if (cls === 'skip') {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < cps.length && classify(cps[j]) === cls) j++;
    const run = cps.slice(i, j);
    if (cls === 'cjk') {
      if (run.length >= 2) {
        for (let k = 0; k + 1 < run.length; k++) out.push(run[k] + run[k + 1]);
      }
    } else {
      out.push(run.join('').toLowerCase());
    }
    i = j;
  }
  return lang === 'en' ? normalizeEn(out) : out;
}

function makeHitKeep(stopwords) {
  const expanded = new Set(stopwords);
  for (const w of stopwords) {
    for (const t of tokenize(w)) expanded.add(t);
  }
  return (ts) => ts.filter((t) => t.length >= 2 && !/^\d{1,2}$/.test(t) && !ZH_HIT_STOPWORDS.has(t) && !expanded.has(t));
}

function identifierInQuery(keyword, query) {
  const k = keyword.trim().toLowerCase();
  if (k.length < 2 || !/[a-z0-9]/.test(k) || /^\d{1,2}$/.test(k)) return false;
  const hay = query.toLowerCase();
  let from = 0;
  while (from <= hay.length - k.length) {
    const i = hay.indexOf(k, from);
    if (i < 0) return false;
    const before = i === 0 ? '' : hay[i - 1];
    const after = i + k.length >= hay.length ? '' : hay[i + k.length];
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = i + 1;
  }
  return false;
}

function docText(d) {
  return [d.title ?? '', d.content, ...(d.keywords ?? [])].join(' ');
}

// Only use a short topic in a direct question or a phrase like “我们的旅行”.
function recallTopic(query) {
  const text = query.normalize('NFKC').trim().replace(/[!。~]+$/u, '').trim();
  if (!/(?:[吗嘛呢吧?]$|是什么$|是啥$|^(?:我们|咱们)的)/u.test(text)) return '';
  const stem = text.replace(/\?+$/u, '').replace(/[吗嘛呢吧]$/u, '').replace(/(?:是什么|是啥)$/u, '');
  const match = stem.match(/(?:记不记得|记得|还记着|知道|想得起|想起来|^(?:我们|咱们)的)([\p{Script=Han}]{2,26})$/u);
  if (!match) return '';
  const topic = match[1].replace(/^(?:我们|咱们)?(?:之前|以前|当时|那次)?的?/u, '');
  if (topic.length < 2 || topic.length > 20) return '';
  if (ZH_HIT_STOPWORDS.has(topic) || /^(?:什么事|这件事|那件事|用户|对话|记录|内容|事情|东西|今天|昨天|之前|以前)$/.test(topic)) return '';
  return topic;
}

export function recencyWeight(ageMs) {
  const days = Math.max(0, ageMs) / 86_400_000;
  if (days < 1) return 1.0;
  if (days < 2) return 0.9;
  if (days < 4) return 0.8;
  if (days < 7) return 0.65;
  if (days < 15) return 0.5;
  if (days < 30) return 0.35;
  if (days < 60) return 0.25;
  if (days < 180) return 0.15;
  return 0.08;
}

export const ACCESS_WEIGHT = 0.25;

export function decayWeight(now, updatedAt, accessedAt) {
  const wContent = recencyWeight(now - updatedAt);
  const wAccess = recencyWeight(now - (accessedAt ?? updatedAt));
  return (1 - ACCESS_WEIGHT) * wContent + ACCESS_WEIGHT * wAccess;
}

export function search(query, docs, opts = {}) {
  return rank(recallTopic(query) || query, docs, opts);
}

function rank(query, docs, opts) {
  const k = opts.k ?? 5;
  const now = opts.now === undefined ? Date.now() : opts.now;
  const q = tokenize(query);
  if (q.length === 0 || docs.length === 0) return [];

  const n = docs.length;
  const docToks = docs.map((d) => tokenize(docText(d)));
  const avgdl = docToks.reduce((s, t) => s + t.length, 0) / n || 1;

  const df = new Map();
  const tf = [];
  for (const [index, toks] of docToks.entries()) {
    const m = new Map();
    const seen = new Set();
    for (const t of toks) {
      m.set(t, (m.get(t) ?? 0) + 1);
      if (!seen.has(t)) {
        seen.add(t);
        df.set(t, (df.get(t) ?? 0) + 1);
      }
    }
    // Count source-only terms once, at reduced weight, without diluting the body.
    for (const t of tokenize(docs[index].source_note)) {
      if (m.has(t)) continue;
      m.set(t, 0.25);
      df.set(t, (df.get(t) ?? 0) + 1);
    }
    tf.push(m);
  }

  const k1 = 1.5;
  const b = 0.75;
  const raw = docs.map((_, di) => {
    let s = 0;
    const len = docToks[di].length;
    for (const term of q) {
      const f = tf[di].get(term);
      if (!f) continue;
      const dfVal = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - dfVal + 0.5) / (dfVal + 0.5));
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / avgdl)));
    }
    return s;
  });

  const maxRaw = Math.max(...raw);
  const hits = [];
  for (let di = 0; di < docs.length; di++) {
    if (raw[di] <= 0) continue;
    let w = 1;
    if (now !== null && !docs[di].treasured && docs[di].importance < 3 && !(raw[di] >= 0.85 * maxRaw)) {
      w = decayWeight(now, docs[di].updated_at, docs[di].last_accessed_at);
    }
    hits.push({
      id: docs[di].id,
      level: docs[di].level,
      title: docs[di].title,
      content: docs[di].content,
      importance: docs[di].importance,
      updated_at: docs[di].updated_at,
      score: raw[di] * w,
      ...(opts.explain === true
        ? {
            explain: {
              bm25: Math.round(raw[di] * 1000) / 1000,
              importance: docs[di].importance,
              recencyWeight: Math.round(w * 1000) / 1000,
              score: Math.round(raw[di] * w * 1000) / 1000,
            },
          }
        : {}),
    });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, k);
}

export function recallHits(query, docs, opts = {}) {
  // Don't count overlapping bigrams from a form of address as independent cues.
  const prompt = query.trim().replace(/^[\p{Script=Han}]{1,4}(?:姐|哥)[，,\s]*(?=你|还记|知道|抱抱|早安|晚安|早上好|晚上好|我们|咱们|$)/u, '');
  const topic = recallTopic(prompt);
  if (topic) {
    const matches = docs.filter(d => docText(d).includes(topic) || d.source_note?.includes(topic));
    if (matches.length) return rank(topic, matches, {...opts, k: opts.k ?? 2});
  }
  return keywordHitScore(topic || prompt, docs.map(d => ({
    ...d, content: d.keywords?.length ? d.keywords.join(' ') : d.content.slice(0, 100),
  })), opts);
}

export function keywordHitScore(query, docs, opts = {}) {
  const k = opts.k ?? 2;
  const now = opts.now === undefined ? Date.now() : opts.now;
  const hitKeep = makeHitKeep(new Set(opts.stopwords ?? []));
  const q = hitKeep(tokenize(query));
  if (q.length === 0 || docs.length === 0) return [];

  const kwTokCache = new Map();
  const kwTokensOf = (kw) => {
    let ts = kwTokCache.get(kw);
    if (ts === undefined) {
      ts = hitKeep(tokenize(kw));
      kwTokCache.set(kw, ts);
    }
    return ts;
  };

  const qTf = new Map();
  for (const t of q) qTf.set(t, (qTf.get(t) ?? 0) + 1);

  const n = docs.length;
  const docToks = docs.map((d) => hitKeep(tokenize([d.content, d.title ?? ''].join(' '))));
  const df = new Map();
  const tf = [];
  for (const toks of docToks) {
    const m = new Map();
    const seen = new Set();
    for (const t of toks) {
      m.set(t, (m.get(t) ?? 0) + 1);
      if (!seen.has(t)) {
        seen.add(t);
        df.set(t, (df.get(t) ?? 0) + 1);
      }
    }
    tf.push(m);
  }
  const idf = (t) => Math.log(1 + (n - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));

  const raw = docs.map((_, di) => {
    let s = 0;
    for (const [t, f] of qTf) {
      if (tf[di].has(t)) s += idf(t) * f;
    }
    return s;
  });
  const maxRaw = Math.max(...raw);
  const out = [];
  const qLen = q.length;

  for (let di = 0; di < docs.length; di++) {
    if (raw[di] <= 0) continue;
    let overlap = 0;
    let anyLong = false;
    for (const t of qTf.keys()) {
      if (tf[di].has(t)) {
        overlap++;
        if (t.length >= 3) anyLong = true;
      }
    }
    const kws = docs[di].keywords ?? [];
    let pass;
    if (kws.length > 0) {
      let kwHit = 0;
      let idKw = false;
      for (const kw of kws) {
        const ts = kwTokensOf(kw);
        if (ts.length > 0 && ts.some((t) => qTf.has(t))) kwHit++;
        if (!idKw && identifierInQuery(kw, query)) idKw = true;
      }
      pass = kwHit >= 2 || anyLong || idKw;
    } else {
      pass = overlap >= 2 || anyLong;
    }
    if (!pass) continue;

    const len = docToks[di].length;
    const coverage = len > 0 ? overlap / Math.min(len, qLen) : 0;
    let w = 1;
    if (now !== null && !docs[di].treasured && docs[di].importance < 3 && !(raw[di] >= 0.85 * maxRaw)) {
      w = decayWeight(now, docs[di].updated_at, docs[di].last_accessed_at);
    }
    const impW = 1 + (docs[di].importance - 1) * 0.25;
    const titleHit = tokenize(docs[di].title ?? '').some((t) => qTf.has(t));
    out.push({
      id: docs[di].id,
      level: docs[di].level,
      title: docs[di].title,
      content: docs[di].content,
      importance: docs[di].importance,
      updated_at: docs[di].updated_at,
      score: raw[di] * coverage * w * impW * (titleHit ? 1.2 : 1),
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, k);
}

function tfVector(toks) {
  const m = new Map();
  for (const t of toks) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  if (na === 0 || nb === 0) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small) {
    const w = big.get(k);
    if (w) dot += v * w;
  }
  return dot / Math.sqrt(na * nb);
}

export function findSimilar(target, docs, k = 5) {
  const targetVec = tfVector(tokenize(target));
  if (targetVec.size === 0) return [];
  const scored = [];
  for (const d of docs) {
    const v = tfVector(tokenize(docText(d)));
    const s = cosine(targetVec, v);
    if (s <= 0) continue;
    scored.push({
      id: d.id,
      level: d.level,
      title: d.title,
      content: d.content,
      similarity: Math.round(s * 1000) / 1000,
    });
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, k);
}
