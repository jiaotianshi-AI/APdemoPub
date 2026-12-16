'use strict';
// 题库知识点分析：只用程序统计（不调用 AI），数字可核对。页面和导出的文本报告都用这里的结果。
const { db } = require('./db');
const bank = require('./bank');

const unitOf = (tag) => { const m = /^\s*(\d+)(?:\.\d+){0,2}(?=\s|$)/.exec(tag); return m ? m[1] : null; };
const UNIT_NAME = { 0: '科学实践', 1: '第 1 单元', 2: '第 2 单元', 3: '第 3 单元', 4: '第 4 单元', 5: '第 5 单元', 6: '第 6 单元', 7: '第 7 单元', 8: '第 8 单元' };
const pct = (n, d) => (d ? Math.round((n * 1000) / d) / 10 : 0);

function compute(b) {
  const vocab = bank.parseArr(b.tags);
  const rows = db.prepare('SELECT * FROM bq_questions WHERE bank_id = ? ORDER BY year, CAST(number AS INTEGER), number, id').all(b.id);
  const views = rows.map((r) => bank.questionView(r));
  const live = views.filter((q) => q.enabled && q.status === 'done');      // 参与统计：已分析完成且启用的题
  const tagMap = new Map(vocab.map((t) => [t, { tag: t, unit: unitOf(t), total: 0, mcq: 0, frq: 0, years: new Set(), ids: [] }]));
  const unknown = new Map();
  const pairs = new Map();
  for (const q of live) {
    const tags = q.tags;
    for (const t of tags) {
      const e = tagMap.get(t);
      if (!e) { unknown.set(t, (unknown.get(t) || 0) + 1); continue; }
      e.total++; e[q.type]++; if (q.year) e.years.add(q.year); e.ids.push(q.id);
    }
    for (let i = 0; i < tags.length; i++) for (let j = i + 1; j < tags.length; j++) {
      const k = [tags[i], tags[j]].sort().join('\u0000');
      pairs.set(k, (pairs.get(k) || 0) + 1);
    }
  }
  const tagList = vocab.map((t) => { const e = tagMap.get(t); return { tag: t, unit: e.unit, total: e.total, mcq: e.mcq, frq: e.frq, years: Array.from(e.years).sort() }; });
  const tagged = live.filter((q) => q.tags.length);
  const tagUses = tagList.reduce((n, t) => n + t.total, 0);
  // 单元汇总：词表里该单元有多少个知识点、多少个有题、涉及多少道不同的题
  const unitMap = new Map();
  for (const t of tagList) {
    const u = t.unit === null ? '其他' : t.unit;
    if (!unitMap.has(u)) unitMap.set(u, { unit: u, name: UNIT_NAME[u] || (u === '其他' ? '没有编号的知识点' : '第 ' + u + ' 单元'), tags: 0, covered: 0, uses: 0, qids: new Set() });
    const e = unitMap.get(u); e.tags++; if (t.total) e.covered++; e.uses += t.total;
  }
  for (const q of live) for (const t of q.tags) { const e = tagMap.get(t); if (e) unitMap.get(e.unit === null ? '其他' : e.unit).qids.add(q.id); }
  const units = Array.from(unitMap.values()).sort((x, y) => (x.unit === '其他') - (y.unit === '其他') || Number(x.unit) - Number(y.unit))
    .map((u) => ({ unit: u.unit, name: u.name, tags: u.tags, covered: u.covered, uses: u.uses, questions: u.qids.size, share: pct(u.uses, tagUses) }));
  // 年度分布
  const yearMap = new Map();
  for (const q of live) {
    const y = q.year || 0;
    if (!yearMap.has(y)) yearMap.set(y, { year: y, questions: 0, mcq: 0, frq: 0, tags: new Set() });
    const e = yearMap.get(y); e.questions++; e[q.type]++; q.tags.forEach((t) => e.tags.add(t));
  }
  const years = Array.from(yearMap.values()).sort((a, c) => c.year - a.year).map((y) => ({ year: y.year, questions: y.questions, mcq: y.mcq, frq: y.frq, tags: y.tags.size }));
  const top = tagList.filter((t) => t.total).sort((a, c) => c.total - a.total || a.tag.localeCompare(c.tag)).slice(0, 10).map((t) => ({ tag: t.tag, total: t.total, share: pct(t.total, tagUses) }));
  const topPairs = Array.from(pairs.entries()).filter(([, n]) => n >= 2).sort((a, c) => c[1] - a[1]).slice(0, 10).map(([k, n]) => ({ tags: k.split('\u0000'), count: n }));
  // 需要核对的题：知识点数量用满、一道题跨 3 个以上单元、没有知识点
  const suspicious = [];
  for (const q of live) {
    const us = new Set(q.tags.map(unitOf).filter((x) => x !== null));
    const why = [];
    if (!q.tags.length) why.push('没有知识点');
    if (q.tags.length >= 4) why.push('知识点用满了 4 个');
    if (us.size >= 3) why.push('跨 ' + us.size + ' 个单元');
    if (why.length) suspicious.push({ id: q.id, year: q.year, number: q.number, type: q.type, tags: q.tags, why });
  }
  const count = (f) => views.filter(f).length;
  return {
    bank: { id: b.id, name: b.name, subject: b.subject, vocab: vocab.length },
    totals: {
      all: views.length, counted: live.length, mcq: live.filter((q) => q.type === 'mcq').length, frq: live.filter((q) => q.type === 'frq').length,
      groups: live.filter((q) => q.partCount > 1).length, parts: live.reduce((n, q) => n + q.partCount, 0),
      tagged: tagged.length, tagUses, avgTags: tagged.length ? Math.round((tagUses * 10) / tagged.length) / 10 : 0
    },
    check: {
      disabled: count((q) => !q.enabled), pending: count((q) => q.status === 'pending' || q.status === 'analyzing'), error: count((q) => q.status === 'error'),
      noTags: count((q) => q.flags.includes('no_tags')), answerByAi: count((q) => q.flags.includes('answer_by_ai')), noAnswer: count((q) => q.flags.includes('no_answer')),
      groupCheck: count((q) => q.flags.includes('group_check')), noRubric: count((q) => q.flags.includes('no_rubric')), noMax: count((q) => q.flags.includes('no_max_score'))
    },
    coveredTags: tagList.filter((t) => t.total).length,
    units, tags: tagList, uncovered: tagList.filter((t) => !t.total).map((t) => t.tag), top, topPairs, years, unknownTags: Array.from(unknown, ([tag, n]) => ({ tag, count: n })), suspicious,
    questions: views
  };
}

function report(s) {
  const L = [];
  const P = (x) => L.push(x === undefined ? '' : x);
  const t = s.totals;
  P('# 题库知识点分析报告');
  P(`- 生成时间：${new Date().toISOString()}`);
  P(`- 题库：#${s.bank.id} ${s.bank.name}（科目：${s.bank.subject || '未填'}，词表 ${s.bank.vocab} 条）`);
  P(`- 说明：只统计“已分析完成且启用”的题；一道题可以有多个知识点，所以“知识点出现次数”大于题数。数字由程序统计，没有经过 AI。`);
  P();
  P('## 总览');
  P(`- 题目 ${t.all} 道，其中参与统计 ${t.counted} 道（选择题 ${t.mcq}，FRQ ${t.frq}），题组 ${t.groups} 道，共 ${t.parts} 个小问`);
  P(`- 有知识点的题 ${t.tagged} 道，平均每题 ${t.avgTags} 个知识点，知识点出现 ${t.tagUses} 次`);
  P(`- 词表 ${s.bank.vocab} 个知识点，有题的 ${s.coveredTags} 个（${pct(s.coveredTags, s.bank.vocab)}%），没有题的 ${s.uncovered.length} 个`);
  const c = s.check;
  P(`- 待核对：没有知识点 ${c.noTags}，答案是 AI 判断的 ${c.answerByAi}，缺答案 ${c.noAnswer}，题组待核对 ${c.groupCheck}，没有评分标准 ${c.noRubric}，缺满分 ${c.noMax}，分析失败 ${c.error}，分析中 ${c.pending}，已停用 ${c.disabled}`);
  P();
  P('## 按单元');
  P('| 单元 | 知识点数 | 有题的知识点 | 题数 | 知识点出现次数 | 占比 |');
  P('|---|---|---|---|---|---|');
  for (const u of s.units) P(`| ${u.name} | ${u.tags} | ${u.covered} | ${u.questions} | ${u.uses} | ${u.share}% |`);
  P();
  P('## 出现最多的知识点（前 10）');
  s.top.forEach((x, i) => P(`${i + 1}. ${x.tag} — ${x.total} 次（${x.share}%）`));
  if (!s.top.length) P('（还没有）');
  P();
  P('## 经常一起出现的知识点（至少 2 道题同时有）');
  s.topPairs.forEach((x) => P(`- ${x.tags.join('  +  ')} — ${x.count} 道题`));
  if (!s.topPairs.length) P('（没有）');
  P();
  P('## 按年度');
  P('| 年度 | 题数 | 选择题 | FRQ | 涉及知识点数 |');
  P('|---|---|---|---|---|');
  for (const y of s.years) P(`| ${y.year || '年度未知'} | ${y.questions} | ${y.mcq} | ${y.frq} | ${y.tags} |`);
  P();
  P(`## 没有题的知识点（${s.uncovered.length} 个，需要追加题目）`);
  s.uncovered.forEach((x) => P(`- ${x}`));
  if (!s.uncovered.length) P('（没有，词表全部有题）');
  P();
  P('## 每个知识点的题数');
  P('| 知识点 | 题数 | 选择题 | FRQ | 年度 |');
  P('|---|---|---|---|---|');
  for (const x of s.tags) P(`| ${x.tag} | ${x.total} | ${x.mcq} | ${x.frq} | ${x.years.join(',') || '—'} |`);
  P();
  if (s.unknownTags.length) {
    P('## 题目上有、但不在词表里的知识点（词表被改过）');
    s.unknownTags.forEach((x) => P(`- ${x.tag} — ${x.count} 道题`));
    P();
  }
  P(`## 可能需要核对标签的题（${s.suspicious.length} 道）`);
  for (const q of s.suspicious.slice(0, 200)) P(`- #${q.id} ${q.year || '?'} 第 ${q.number || '?'} 题 ${q.type === 'mcq' ? '选择题' : 'FRQ'}：${q.why.join('、')}；${q.tags.join(' / ') || '无知识点'}`);
  if (s.suspicious.length > 200) P(`（其余 ${s.suspicious.length - 200} 道省略）`);
  P();
  P(`## 全部题目（${s.questions.length} 道）`);
  P('编号 | 年度 | 题号 | 类型 | 小问 | 状态 | 标记 | 知识点');
  for (const q of s.questions.slice(0, 3000)) P([`#${q.id}`, q.year || '?', q.number || '?', q.type === 'mcq' ? '选择题' : 'FRQ', q.partCount, q.enabled ? q.status : '已停用', q.flags.join(',') || '-', q.tags.join(' / ') || '-'].join(' | '));
  if (s.questions.length > 3000) P(`（其余 ${s.questions.length - 3000} 道省略）`);
  return L.join('\n') + '\n';
}

module.exports = { compute, report };
