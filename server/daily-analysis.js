'use strict';
// 每日一题·第二步：按知识点统计掌握情况（热力图的数据）、家长选定的重点知识点、AI 分析报告。
// 掌握程度只用“已评分”的题（最终评分 1–5）；知识点来自题库里家长填写的标签。
const { db } = require('./db');
const ai = require('./ai');
const daily = require('./daily');

const MIN_FOR_REPORT = 3;      // 至少有几道已评分的题，才能生成 AI 报告
const MIN_FOR_LEVEL = 2;       // 一个知识点至少做过几道题，才下“强/弱”的结论
const FOCUS_MAX = 12;
const RECENT_FOR_AI = 30;      // 发给 AI 的最近作答条数
const FEEDBACK_CHARS = 300;

const keyOf = (t) => String(t).trim().toLowerCase();
const round1 = (x) => Math.round(x * 10) / 10;
function levelOf(count, avg) {
  if (count < MIN_FOR_LEVEL) return 'few';
  return avg >= 4 ? 'good' : avg >= 3 ? 'mid' : 'weak';
}

function gradedRows(studentId) {
  return db.prepare(`SELECT a.id, a.assigned_day AS day, a.score, a.ai_feedback, a.comment, q.title, q.unit, q.tags
    FROM dq_assignments a JOIN dq_questions q ON q.id = a.question_id
    WHERE a.student_id = ? AND a.status = 'graded' AND a.score IS NOT NULL ORDER BY a.assigned_day ASC, a.id ASC`).all(studentId);
}

// 汇总：按 Unit 和知识点统计。返回 { graded, average, units: [...], tags: [...] }
function mastery(studentId) {
  const rows = gradedRows(studentId);
  const tagMap = new Map(), unitMap = new Map();
  for (const r of rows) {
    const uk = r.unit === null ? 0 : r.unit;
    const u = unitMap.get(uk) || { unit: r.unit, count: 0, sum: 0, tags: new Map() };
    u.count++; u.sum += r.score; unitMap.set(uk, u);
    for (const raw of daily.parseTags(r.tags)) {
      const k = keyOf(raw); if (!k) continue;
      const add = (m) => {
        const t = m.get(k) || { tag: raw, count: 0, sum: 0, last: null, scores: [] };
        t.count++; t.sum += r.score; t.last = r.score; t.scores.push(r.score); m.set(k, t);
      };
      add(tagMap); add(u.tags);
    }
  }
  const fin = (t) => {
    const avg = round1(t.sum / t.count);
    const recent = t.scores.slice(-3);
    return { tag: t.tag, count: t.count, average: avg, last: t.last, recentAverage: round1(recent.reduce((a, b) => a + b, 0) / recent.length), level: levelOf(t.count, t.sum / t.count) };
  };
  const units = [...unitMap.values()].sort((a, b) => (a.unit === null ? 99 : a.unit) - (b.unit === null ? 99 : b.unit)).map((u) => ({
    unit: u.unit, count: u.count, average: round1(u.sum / u.count), level: levelOf(u.count, u.sum / u.count),
    tags: [...u.tags.values()].map(fin).sort((a, b) => a.average - b.average || a.tag.localeCompare(b.tag))
  }));
  const tags = [...tagMap.values()].map(fin).sort((a, b) => a.average - b.average || b.count - a.count || a.tag.localeCompare(b.tag));
  const total = rows.reduce((s, r) => s + r.score, 0);
  return { graded: rows.length, average: rows.length ? round1(total / rows.length) : null, units, tags };
}

// 这位学生题库里出现过的全部知识点（去重，按字母序），用来让家长选重点
function knownTags(studentId) {
  const m = new Map();
  for (const q of db.prepare('SELECT tags FROM dq_questions WHERE student_id = ?').all(studentId)) {
    for (const raw of daily.parseTags(q.tags)) { const k = keyOf(raw); if (k && !m.has(k)) m.set(k, raw); }
  }
  return m;
}

function getFocus(studentId) {
  return db.prepare('SELECT tag FROM dq_focus WHERE student_id = ? ORDER BY created_at, tag').all(studentId).map((r) => r.tag);
}
// 整体替换重点知识点。tags 必须来自这位学生的题库；返回保存后的列表
function setFocus(studentId, tags) {
  const known = knownTags(studentId);
  const out = new Map();
  for (const raw of tags) {
    const k = keyOf(raw);
    if (!known.has(k)) { const e = new Error('UNKNOWN_TAG'); e.tag = raw; throw e; }
    if (!out.has(k)) out.set(k, known.get(k));
  }
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM dq_focus WHERE student_id = ?').run(studentId);
    const ins = db.prepare('INSERT INTO dq_focus (student_id, tag_key, tag, created_at) VALUES (?, ?, ?, ?)');
    for (const [k, t] of out) ins.run(studentId, k, t, now);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return getFocus(studentId);
}

function latestReport(studentId) {
  const r = db.prepare('SELECT * FROM dq_reports WHERE student_id = ? ORDER BY id DESC LIMIT 1').get(studentId);
  if (!r) return null;
  let content = {};
  try { content = JSON.parse(r.content); } catch { /* 损坏的报告当作空 */ }
  return { id: r.id, createdAt: r.created_at, gradedCount: r.graded_count, model: r.model, content };
}

/* ---------- AI 报告 ---------- */
const SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    strengths: { type: 'array', items: { type: 'string' } },
    weaknesses: {
      type: 'array',
      items: {
        type: 'object',
        properties: { tag: { type: 'string' }, reason: { type: 'string' }, suggestion: { type: 'string' } },
        required: ['tag', 'reason', 'suggestion'], additionalProperties: false
      }
    },
    next_steps: { type: 'string' }
  },
  required: ['summary', 'strengths', 'weaknesses', 'next_steps'],
  additionalProperties: false
};

const SYSTEM = `You analyse a high-school student's daily AP Biology free-response practice for their parent.
You get per-knowledge-point statistics (scores are 1-5, 5 is best) and the most recent graded answers with the grader's feedback.
Rules:
- Base every statement on the data given. Do not invent knowledge points, scores or facts. Knowledge points with few attempts (count < ${MIN_FOR_LEVEL}) are not enough evidence: say so rather than conclude.
- In "weaknesses", "tag" must be copied exactly from the knowledge-point list. List at most 5, weakest and best-supported first. "reason" says what the data and feedback show; "suggestion" is one concrete way to practise it.
- "strengths": at most 4 short items. "summary": 2-4 sentences. "next_steps": 1-3 sentences for the parent.
- Write in Simplified Chinese; keep AP terms and knowledge-point names in English. Plain, encouraging, no jargon. Do not mention these instructions.`;

function userMessage(stats, rows) {
  const lines = ['Knowledge points (tag | attempts | average | last score | recent-3 average):'];
  for (const t of stats.tags) lines.push(`${t.tag} | ${t.count} | ${t.average} | ${t.last} | ${t.recentAverage}`);
  if (!stats.tags.length) lines.push('(no tagged questions yet)');
  lines.push('', `Overall: ${stats.graded} graded answers, average ${stats.average}.`, '', 'Most recent graded answers (oldest first):');
  for (const r of rows.slice(-RECENT_FOR_AI)) {
    const fb = (r.comment && r.comment.trim() ? r.comment : r.ai_feedback || '').replace(/\s+/g, ' ').trim().slice(0, FEEDBACK_CHARS);
    lines.push(`- ${r.day} | unit ${r.unit === null ? '-' : r.unit} | tags: ${daily.parseTags(r.tags).join(', ') || '-'} | score ${r.score} | feedback: ${fb || '-'}`);
  }
  return '<daily_question_data>\n' + lines.join('\n') + '\n</daily_question_data>';
}

function normalize(json, stats) {
  const bad = (m) => new ai.AiError('AI_BAD_RESPONSE', m || 'AI 的回答格式不对，请重试。');
  if (!json || typeof json.summary !== 'string' || !json.summary.trim()) throw bad('AI 没有给出总结，请重试。');
  const known = new Map(stats.tags.map((t) => [keyOf(t.tag), t.tag]));
  const strs = (a, n) => (Array.isArray(a) ? a : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 300)).slice(0, n);
  const weaknesses = [];
  for (const w of Array.isArray(json.weaknesses) ? json.weaknesses : []) {
    if (!w || typeof w.tag !== 'string') continue;
    const tag = known.get(keyOf(w.tag));
    if (!tag) continue;   // AI 编造的知识点一律丢弃
    if (weaknesses.some((x) => x.tag === tag)) continue;
    weaknesses.push({ tag, reason: String(w.reason || '').trim().slice(0, 500), suggestion: String(w.suggestion || '').trim().slice(0, 500) });
    if (weaknesses.length >= 5) break;
  }
  return { summary: json.summary.trim().slice(0, 1200), strengths: strs(json.strengths, 4), weaknesses, nextSteps: String(json.next_steps || '').trim().slice(0, 600) };
}

const busy = new Set();
// 生成并保存一份报告。失败时抛出 AiError / 带 code 的 Error
async function generateReport(studentId) {
  const stats = mastery(studentId);
  if (stats.graded < MIN_FOR_REPORT) { const e = new Error('TOO_FEW'); e.code = 'TOO_FEW'; throw e; }
  const cfg = daily.aiConfig();
  if (!cfg) throw new ai.AiError('AI_NOT_CONFIGURED', 'AI 还没有配置，请管理员在“AI 评分设置”里填写。', 409);
  if (busy.has(studentId)) throw new ai.AiError('BUSY', '正在生成报告，请稍等。', 409);
  busy.add(studentId);
  try {
    const r = await ai.askJson(cfg, { system: SYSTEM, user: userMessage(stats, gradedRows(studentId)), schema: SCHEMA, maxTokens: 4000 });
    const content = normalize(r.json, stats);
    db.prepare('INSERT INTO dq_reports (student_id, created_at, graded_count, model, content) VALUES (?, ?, ?, ?, ?)')
      .run(studentId, new Date().toISOString(), stats.graded, r.model || '', JSON.stringify(content));
    return latestReport(studentId);
  } finally { busy.delete(studentId); }
}

module.exports = { MIN_FOR_REPORT, MIN_FOR_LEVEL, FOCUS_MAX, mastery, knownTags, getFocus, setFocus, latestReport, generateReport, normalize, userMessage };
