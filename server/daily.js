'use strict';
// 每日一题（AP 板块）的核心逻辑：出题日程、选题、AI 判分。学生接口和督导者接口共用。
const { db, audit } = require('./db');
const { httpError } = require('./http');
const settings = require('./settings');
const ai = require('./ai');

const MAX_AI_TRIES = 10;        // 一道作答最多请求 AI 评分的次数（成功、失败都算）
const DOWS = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const aiBusy = new Set();

// 学生所在时区的 日期 / 时间 / 星期（周一 = 0）
function localParts(tz, date) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(date);
  const g = (t) => parts.find((p) => p.type === t).value;
  return { day: `${g('year')}-${g('month')}-${g('day')}`, hm: `${g('hour')}:${g('minute')}`, dow: DOWS[g('weekday')] };
}
function addDays(day, n) { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

function parseTags(s) { try { const v = JSON.parse(s); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch (e) { return []; } }
function parseUnits(s) { return String(s || '').split(',').map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 8); }

function settingsOf(studentId) { return db.prepare('SELECT * FROM dq_settings WHERE student_id = ?').get(studentId) || null; }

// 候选题：这个学生题库里已启用、还没推过的，并且在出题范围内
function candidates(studentId, sett) {
  const units = parseUnits(sett.units);
  const rows = db.prepare(`SELECT * FROM dq_questions q WHERE q.student_id = ? AND q.enabled = 1
    AND NOT EXISTS (SELECT 1 FROM dq_assignments a WHERE a.question_id = q.id)`).all(studentId);
  return units.length ? rows.filter((q) => q.unit !== null && units.includes(q.unit)) : rows;
}
// 第一阶段：在范围内随机选一道
function pick(list) { return list[Math.floor(Math.random() * list.length)]; }

// 确保学生“今天”有该有的题。返回 { state, assignment }
//   state: no_schedule | paused | not_day | not_started | later | no_questions | exhausted | open | done_today
// 规则：没做完的题一直保留（同一时间最多一道未完成）；每天最多推一道；到了日程时间才推。
function ensure(stu, now) {
  const lp = localParts(stu.timezone, now || new Date());
  const open = db.prepare("SELECT * FROM dq_assignments WHERE student_id = ? AND status = 'open' ORDER BY id LIMIT 1").get(stu.id);
  if (open) return { state: 'open', assignment: open, day: lp.day };
  const todays = db.prepare('SELECT * FROM dq_assignments WHERE student_id = ? AND assigned_day = ?').get(stu.id, lp.day);
  if (todays) return { state: 'done_today', assignment: todays, day: lp.day };
  const sett = settingsOf(stu.id);
  if (!sett) return { state: 'no_schedule', assignment: null, day: lp.day };
  if (sett.paused) return { state: 'paused', assignment: null, day: lp.day };
  if (lp.day < sett.start_date) return { state: 'not_started', assignment: null, day: lp.day, startDate: sett.start_date };
  if (!(sett.days & (1 << lp.dow))) return { state: 'not_day', assignment: null, day: lp.day };
  if (lp.hm < sett.time_of_day) return { state: 'later', assignment: null, day: lp.day, time: sett.time_of_day };
  const list = candidates(stu.id, sett);
  if (!list.length) {
    const any = db.prepare('SELECT 1 FROM dq_questions WHERE student_id = ? AND enabled = 1').get(stu.id);
    return { state: any ? 'exhausted' : 'no_questions', assignment: null, day: lp.day };
  }
  const q = pick(list);
  try {
    const id = Number(db.prepare('INSERT INTO dq_assignments (student_id, question_id, assigned_day, assigned_at) VALUES (?, ?, ?, ?)').run(stu.id, q.id, lp.day, new Date().toISOString()).lastInsertRowid);
    return { state: 'open', assignment: db.prepare('SELECT * FROM dq_assignments WHERE id = ?').get(id), day: lp.day };
  } catch (e) { // 同时来了两个请求：另一个已经推过了
    const again = db.prepare("SELECT * FROM dq_assignments WHERE student_id = ? AND assigned_day = ?").get(stu.id, lp.day);
    if (again) return { state: again.status === 'open' ? 'open' : 'done_today', assignment: again, day: lp.day };
    throw e;
  }
}

/* ---------- AI 判分 ---------- */
function aiConfig() {
  const provider = settings.activeProvider();
  const pc = settings.getProvider(provider);
  const def = ai.PROVIDERS[provider];
  const cfg = { provider, model: pc.model || def.defaultModel, apiKey: pc.apiKey, baseUrl: pc.baseUrl, pdfNative: pc.pdfNative, systemPrompt: settings.getPrompt().systemPrompt };
  if (!cfg.apiKey || !cfg.model || (provider === 'custom' && !cfg.baseUrl)) return null;
  return cfg;
}

// 对一条已提交的作答请求 AI 评分。成功写入 ai_score / ai_feedback，并在督导者还没给分时把它作为最终评分。
// 失败时把原因记在 ai_error，状态保持“已提交”，由督导者重试或手动评分。返回 { ok, message? }
async function aiGrade(id) {
  const a = db.prepare('SELECT * FROM dq_assignments WHERE id = ?').get(id);
  if (!a || a.status === 'open') return { ok: false, message: '还没有提交。' };
  if (a.ai_tries >= MAX_AI_TRIES) return { ok: false, message: '这道题请求 AI 评分的次数已经用完，请手动评分。' };
  if (aiBusy.has(id)) return { ok: false, message: '正在评分中，请稍等。' };
  aiBusy.add(id);
  try {
    const q = db.prepare('SELECT * FROM dq_questions WHERE id = ?').get(a.question_id);
    const cfg = aiConfig();
    const fail = (code, message) => { db.prepare('UPDATE dq_assignments SET ai_error = ?, ai_tries = ai_tries + 1 WHERE id = ?').run(message, id); return { ok: false, code, message }; };
    if (!cfg) return fail('AI_NOT_CONFIGURED', 'AI 评分还没有配置，请管理员在“AI 评分设置”里填写。');
    const input = { questionFile: db.prepare('SELECT * FROM files WHERE id = ?').get(q.question_file_id), rubricFile: db.prepare('SELECT * FROM files WHERE id = ?').get(q.rubric_file_id) };
    if (a.answer_text.trim()) input.answerText = a.answer_text;
    else if (a.answer_file_id) input.answerFile = db.prepare('SELECT * FROM files WHERE id = ?').get(a.answer_file_id);
    else return fail('NO_ANSWER', '没有作答内容。');
    let result;
    try { result = await ai.grade(cfg, input); } catch (e) {
      return fail(e && e.code ? e.code : 'AI_ERROR', (e instanceof ai.AiError ? e.message : 'AI 评分出错了，请稍后再试。').slice(0, 500));
    }
    const now = new Date().toISOString();
    db.prepare('UPDATE dq_assignments SET ai_score = ?, ai_feedback = ?, ai_model = ?, ai_error = ?, ai_tries = ai_tries + 1 WHERE id = ?').run(result.score, result.feedback, result.model, '', id);
    // 督导者已经给过分的，不覆盖
    db.prepare("UPDATE dq_assignments SET score = ?, score_by = 'ai', status = 'graded', graded_at = ? WHERE id = ? AND score_by != 'supervisor'").run(result.score, now, id);
    audit('system', 'daily_ai_score', String(id), '→ ' + result.score);
    return { ok: true };
  } finally { aiBusy.delete(id); }
}

module.exports = { MAX_AI_TRIES, localParts, addDays, parseTags, parseUnits, settingsOf, candidates, ensure, aiGrade, aiConfig };
