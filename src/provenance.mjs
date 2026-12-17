// The source is a claim made by the writer, never an inferred verification.
export const sources = {
  user_confirmed: '用户确认',
  transcript: '对话原文',
  agent_summary: 'AI 总结',
  agent_inferred: 'AI 推测·未核实',
  relayed: '他人转述',
};

export function sourceLabel(row) {
  const label = sources[row.source_type] ?? '旧版未分类';
  const note = row.source_note?.replace(/\s+/g,' ').slice(0,100);
  return (row.treasured ? '★珍藏 ' : '') + '[' + label + ']' + (note ? ' ' + note : '');
}

const normalized = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();
function scope(row) {
  const names = normalized(row.project).split(',').map(normalized).filter(Boolean);
  return names.length === 0 || names.some(n=>['全局','global'].includes(n)) ? '全局' : names.sort().join(',');
}

// Detect review candidates only. Similar wording does not establish a contradiction.
export function reviewReason(a,b) {
  if (a.level !== b.level || scope(a) !== scope(b)) return '';
  if (normalized(a.content) === normalized(b.content)) return '正文相同';
  if (normalized(a.title) && normalized(a.title) === normalized(b.title)) return '同题异文';
  const keys = new Set(a.keywords.map(normalized).filter(Boolean));
  if (new Set(b.keywords.map(normalized).filter(k=>keys.has(k))).size >= 2) return '至少两个关键词相同';
  return '';
}

export function reviewList(rows) {
  const lines = [];
  const groups = new Map();
  for (const row of rows) {
    if (row.source_type === 'agent_inferred') lines.push('推测待核实 ' + row.id);
    const indexes = ['c:'+normalized(row.content),...row.keywords.map(k=>'k:'+normalized(k))];
    if (normalized(row.title)) indexes.push('t:'+normalized(row.title));
    const visited = new Set();
    for (const key of new Set(indexes)) {
      const group = groups.get(key) ?? [];
      for (const prior of group) {
        if (visited.has(prior.id)) continue;
        visited.add(prior.id);
        const reason = reviewReason(row,prior);
        if (reason) lines.push(reason + ' ' + prior.id + ' / ' + row.id);
        if (lines.length >= 30) return lines.slice(0,30);
      }
      group.push(row);
      groups.set(key,group);
    }
    if (lines.length >= 30) break;
  }
  return lines;
}
