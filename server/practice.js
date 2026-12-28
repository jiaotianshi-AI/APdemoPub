'use strict';
// 每日练习：家长按周排“每天的练习时段”和“可用的题库”；到时间前 20 分钟，程序按学生的薄弱知识点、时段长度和题目预计用时
// 从剩余题库里选题（AI 在候选里挑选和排序，失败就由程序直接选）；学生提交后逐题评分，AI 写每日总结（并影响后面选题）和每周总结。
const { db } = require('./db');
const bank = require('./bank');
const ai = require('./ai');
const daily = require('./daily');
const grading = require('./bank-grading');

const LEAD_MIN = 20;                 // 提前多少分钟准备好题目
const MCQ_SHARE = 0.45;              // 选择题大约占总时间的比例（程序选题时的默认搭配）
const WEAK_DAYS = 60;                // 薄弱知识点只看最近这么多天
const SEC_MAX = 4 * 3600;

const now = () => new Date().toISOString();
const hmMin = (hm) => { const m = /^(\d{2}):(\d{2})$/.exec(String(hm)); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
const dowOf = (day) => (new Date(day + 'T12:00:00Z').getUTCDay() + 6) % 7;     // 周一 = 0
const weekStartOf = (day) => daily.addDays(day, -dowOf(day));
const parseJson = (s, d) => { try { return JSON.parse(s); } catch (e) { return d; } };

const studentRow = (id) => db.prepare("SELECT * FROM accounts WHERE id = ? AND type = 'student'").get(id);
const planDay = (sid, day) => db.prepare('SELECT * FROM pr_days WHERE student_id = ? AND day = ?').get(sid, day) || null;
const bankIdsOf = (sid, weekStart) => db.prepare('SELECT bank_id FROM pr_banks WHERE student_id = ? AND week_start = ?').all(sid, weekStart).map((r) => r.bank_id);

/* ---------- 做过的题、薄弱知识点 ---------- */
// 做过 = 作答记录里有的（含测试和练习）+ 学生的测试里出现过的题库题
function doneIds(sid) {
  const set = new Set();
  for (const r of db.prepare('SELECT DISTINCT question_id FROM bq_attempts WHERE student_id = ? AND question_id IS NOT NULL').all(sid)) set.add(r.question_id);
  for (const r of db.prepare(`SELECT DISTINCT q.id FROM bq_questions q JOIN assessment_files af ON af.file_id = q.question_file_id AND af.role = 'question'
    JOIN assessments a ON a.id = af.assessment_id WHERE a.student_id = ?`).all(sid)) set.add(r.id);
  for (const r of db.prepare("SELECT i.question_id, i.answer_text FROM pr_items i JOIN pr_sessions s ON s.id = i.session_id WHERE s.student_id = ? AND s.status = 'submitted'").all(sid)) if (/[A-Za-z0-9]/.test(r.answer_text)) set.add(r.question_id);
  return set;
}

// 薄弱知识点权重：最近的练习和测试里 AI 指出的薄弱点（越新权重越大），加上最近每日总结的“重点”
function weakWeights(sid, today) {
  const w = new Map();
  const add = (tag, v) => w.set(tag, (w.get(tag) || 0) + v);
  const since = new Date(Date.now() - WEAK_DAYS * 86400000).toISOString();
  for (const r of db.prepare(`SELECT i.result, s.submitted_at FROM pr_items i JOIN pr_sessions s ON s.id = i.session_id
    WHERE s.student_id = ? AND i.grade_status = 'ok' AND s.submitted_at >= ?`).all(sid, since)) {
    const days = Math.max(0, (Date.now() - Date.parse(r.submitted_at)) / 86400000);
    for (const p of (parseJson(r.result, {}).weakPoints || [])) add(p.tag, 1 / (1 + days / 14));
  }
  for (const r of db.prepare(`SELECT r.result, r.updated_at FROM bq_ai_results r JOIN assessments a ON a.id = r.assessment_id
    WHERE a.student_id = ? AND r.status = 'ok' AND r.updated_at >= ?`).all(sid, since)) {
    const days = Math.max(0, (Date.now() - Date.parse(r.updated_at)) / 86400000);
    for (const p of (parseJson(r.result, {}).weakPoints || [])) add(p.tag, 1 / (1 + days / 14));
  }
  const last = db.prepare("SELECT content FROM pr_summaries WHERE student_id = ? AND kind = 'daily' ORDER BY period DESC LIMIT 2").all(sid);
  for (const r of last) for (const t of (parseJson(r.content, {}).focusTags || [])) add(t, 1.5);
  return w;
}

/* ---------- 选题 ---------- */
function pool(sid, bankIds) {
  if (!bankIds.length) return [];
  const done = doneIds(sid);
  const rows = db.prepare(`SELECT * FROM bq_questions WHERE enabled = 1 AND status = 'done' AND bank_id IN (${bankIds.map(() => '?').join(',')})`).all(...bankIds);
  return rows.filter((q) => !done.has(q.id)).map(bank.questionView).filter((v) => v.type === 'frq' || v.answers.every((a) => a));   // 选择题没有完整答案就没法判分，不出
}
const estOf = (v) => v.estMinutes || (v.type === 'mcq' ? Math.max(1, Math.round(v.partCount * 1.5)) : 15);

function scored(cands, weights) {
  return cands.map((v) => {
    const hit = v.tags.reduce((n, t) => n + (weights.get(t) || 0), 0);
    return { v, hit, score: 1 + 3 * Math.min(hit, 3) + Math.random() };
  }).sort((a, b) => b.score - a.score);
}

// 程序选题：FRQ 大约占 55% 时间，选择题 45%，薄弱知识点优先；至少出一道
function programPick(list, budget) {
  const picked = []; let used = 0;
  const take = (arr, cap) => { for (const c of arr) { const m = estOf(c.v); if (used + m <= cap && !picked.includes(c)) { picked.push(c); used += m; } } };
  const mcq = list.filter((c) => c.v.type === 'mcq'), frq = list.filter((c) => c.v.type === 'frq');
  take(frq, budget * (1 - MCQ_SHARE)); take(mcq, budget); take(frq, budget);
  if (!picked.length && list.length) picked.push(list.slice().sort((a, b) => estOf(a.v) - estOf(b.v))[0]);
  return picked;
}

const PICK_SCHEMA = { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } }, reason: { type: 'string' } }, required: ['ids', 'reason'], additionalProperties: false };
const PICK_SYSTEM = (subject) => `You plan today's ${subject || 'AP'} practice session for one student. You get a time budget in minutes and a shortlist of unused questions: id | type | estimated minutes | tags | weakness match (higher = the student is weaker there).
The budget is the whole time the student has, so USE it: choose a subset whose estimated minutes add up to between 85% and 100% of the budget (never above 100%). Add up the minutes as you go and keep adding questions until you reach at least 85% of the budget; stopping early with a short session is a mistake. The shortlist always holds enough questions to fill the budget unless it says otherwise. Prefer questions with a high weakness match, but keep some variety of topics. Mix multiple-choice and free-response sensibly (roughly 45% of the time on multiple choice, the rest on free response) unless the student's data says otherwise. Put multiple-choice first, then free-response, easier before harder.
Return "ids" (chosen ids in the order to do them, only ids from the shortlist, no repeats) and "reason": 1-2 English sentences saying how the set fits the student's weak points and the time. Reply in JSON.`;

// 前几次提交的练习里完全没作答的题（顺延）：按练习日期从早到晚，只留还在候选池里的
function carryIds(sid, poolIds) {
  const rows = db.prepare(`SELECT i.question_id, i.answer_text FROM pr_items i JOIN pr_sessions s ON s.id = i.session_id
    WHERE s.student_id = ? AND s.status = 'submitted' ORDER BY s.day, i.position`).all(sid);
  const out = [];
  for (const r of rows) if (!/[A-Za-z0-9]/.test(r.answer_text) && poolIds.has(r.question_id) && !out.includes(r.question_id)) out.push(r.question_id);
  return out;
}

async function selectQuestions(stu, bankIds, budget, day, exclude) {
  const weights = weakWeights(stu.id, day);
  const all0 = scored(pool(stu.id, bankIds), weights).filter((c) => !(exclude && exclude.has(c.v.id)));
  // 当天没做完的题自动顺延：先排进这次练习（放得下的），剩下的时间再按薄弱点选新题
  const carryList = carryIds(stu.id, new Set(all0.map((c) => c.v.id)));
  const carried = []; let used = 0;
  for (const id of carryList) { const c = all0.find((x) => x.v.id === id); const m = estOf(c.v); if (used + m <= budget) { carried.push(c); used += m; } }
  const all = all0.filter((c) => !carried.includes(c));
  const rest = await pickRest(all, budget - used);
  const note = carried.length ? ` ${carried.length} unfinished question(s) from earlier sessions were carried over.` : '';
  return { items: carried.map((c) => c.v).concat(rest.items), carriedIds: carried.map((c) => c.v.id), by: rest.by, reason: (rest.reason + note).trim().slice(0, 700) };
}

async function pickRest(all, budget) {
  if (!all.length || budget < 1) return { items: [], by: 'program', reason: 'No new questions were needed.' };
  let items = programPick(all, budget), by = 'program', reason = 'Picked by the program from unused questions, weak points first.';
  const cfg = daily.aiConfig();
  if (cfg) {
    // 候选清单的长度跟着时间预算走（每种题型累计估时至少是预算的 1.5 倍），否则预算大时 AI 根本没有足够的题可选
    const cap = (type, min) => { const arr = all.filter((c) => c.v.type === type); let sum = 0, n = 0; while (n < arr.length && (n < min || sum < budget * 1.5)) { sum += estOf(arr[n].v); n++; } return arr.slice(0, n); };
    const short = cap('mcq', 14).concat(cap('frq', 8));
    try {
      const lines = short.map((c) => `${c.v.id} | ${c.v.type} | ${estOf(c.v)} | ${c.v.tags.join('; ') || '-'} | ${c.hit.toFixed(1)}`).join('\n');
      const bn = db.prepare('SELECT name, subject FROM bq_banks WHERE id = ?').get(short[0].v.bankId) || {};
      const r = await ai.askJson(cfg, { system: PICK_SYSTEM(bn.subject || bn.name), user: `<budget_minutes>${budget}</budget_minutes>\n<shortlist>\n${lines}\n</shortlist>`, schema: PICK_SCHEMA, maxTokens: 1200 });
      const ids = (Array.isArray(r.json && r.json.ids) ? r.json.ids : []).filter((x, i, a) => Number.isInteger(x) && a.indexOf(x) === i);
      const chosen = ids.map((id) => short.find((c) => c.v.id === id)).filter(Boolean);
      const total = chosen.reduce((n, c) => n + estOf(c.v), 0);
      if (chosen.length && total <= budget * 1.1) {
        items = chosen; by = 'ai'; reason = String(r.json.reason || '').slice(0, 600) || 'Picked by AI.';
        // AI 常常选少：不到预算的 85% 时，用程序从剩下的候选里补满（AI 的选择和理由保留）
        if (total < budget * 0.85) {
          const left = all.filter((c) => !chosen.includes(c));
          const more = programPick(left, budget - total).filter((c) => total + estOf(c.v) <= budget * 1.05);
          let add = 0; const extra = [];
          for (const c of more) { if (total + add + estOf(c.v) <= budget * 1.05) { extra.push(c); add += estOf(c.v); } }
          if (extra.length) { items = chosen.concat(extra); by = 'ai'; reason = (reason + ` The program added ${extra.length} more question(s) to fill the available time.`).slice(0, 700); }
        }
      }
    } catch (e) { /* AI 失败：用程序选的 */ }
  }
  return { items: items.map((c) => c.v), by, reason };
}

/* ---------- 一次练习的生成 ---------- */
const generating = new Set();
// 在“开始前 20 分钟 ~ 结束”之间，为学生生成当天的练习（已有就不动）。返回 session 行或 null
async function generate(stu, nowDate, opts) {
  const lp = daily.localParts(stu.timezone, nowDate || new Date());
  const plan = planDay(stu.id, lp.day);
  if (!plan) return null;
  const cur = hmMin(lp.hm);
  if ((cur < hmMin(plan.start_hm) - LEAD_MIN && !(opts && opts.early)) || cur > hmMin(plan.end_hm)) return null;
  const existing = db.prepare('SELECT * FROM pr_sessions WHERE student_id = ? AND day = ?').get(stu.id, lp.day);
  if (existing) return existing;
  const key = stu.id + ':' + lp.day;
  if (generating.has(key)) return null;
  generating.add(key);
  try {
    const budget = Math.max(5, hmMin(plan.end_hm) - hmMin(plan.start_hm));
    const sel = await selectQuestions(stu, bankIdsOf(stu.id, weekStartOf(lp.day)), budget, lp.day);
    if (!sel.items.length) return null;                                    // 题库用完 / 没选题库：不生成，页面会提示
    return require('./db').transaction(() => {
      const again = db.prepare('SELECT * FROM pr_sessions WHERE student_id = ? AND day = ?').get(stu.id, lp.day);
      if (again) return again;
      const id = Number(db.prepare('INSERT INTO pr_sessions (student_id, day, start_hm, end_hm, budget_minutes, picked_by, pick_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(stu.id, lp.day, plan.start_hm, plan.end_hm, budget, sel.by, sel.reason, now()).lastInsertRowid);
      sel.items.forEach((v, i) => db.prepare('INSERT INTO pr_items (session_id, question_id, position, carried) VALUES (?, ?, ?, ?)').run(id, v.id, i + 1, sel.carriedIds.includes(v.id) ? 1 : 0));
      return db.prepare('SELECT * FROM pr_sessions WHERE id = ?').get(id);
    });
  } finally { generating.delete(key); }
}

// 题库是否用完（有排期有题库，但剩余题不够出一道）
function exhausted(stu, day) {
  const ids = bankIdsOf(stu.id, weekStartOf(day));
  return ids.length > 0 && pool(stu.id, ids).length === 0;
}

// 预估题数（还没生成时给学生看的“约 N 题”）：按程序选题
function previewCount(stu, day, budget) {
  const picked = programPick(scored(pool(stu.id, bankIdsOf(stu.id, weekStartOf(day))), new Map()), budget);
  return picked.length;
}

/* ---------- 学生看到的状态 ---------- */
// 返回 { state, day, start, end, count?, approx?, session? }
//   no_plan（今天没有安排）| waiting（还没到开始时间）| preparing（正在选题）| ready（可以做）| submitted | missed（没来做且时段已过）| no_bank | exhausted
function stateFor(stu, nowDate) {
  const lp = daily.localParts(stu.timezone, nowDate || new Date());
  const plan = planDay(stu.id, lp.day);
  const sess = db.prepare('SELECT * FROM pr_sessions WHERE student_id = ? AND day = ?').get(stu.id, lp.day);
  const cur = hmMin(lp.hm);
  if (sess) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM pr_items WHERE session_id = ?').get(sess.id).n;
    const base = { day: lp.day, start: sess.start_hm, end: sess.end_hm, count: n, session: sess };
    if (sess.status === 'submitted') return Object.assign(base, { state: 'submitted' });
    if (cur < hmMin(sess.start_hm) && !sess.started_at) return Object.assign(base, { state: 'waiting' });   // 学生提前开始过（started_at 有值）就可以做
    if (cur > hmMin(sess.end_hm) && !sess.started_at) return Object.assign(base, { state: 'missed' });
    return Object.assign(base, { state: 'ready' });
  }
  if (!plan) return { state: 'no_plan', day: lp.day, next: nextPlan(stu, lp) };
  const budget = Math.max(5, hmMin(plan.end_hm) - hmMin(plan.start_hm));
  const info = { day: lp.day, start: plan.start_hm, end: plan.end_hm };
  if (cur > hmMin(plan.end_hm)) return Object.assign(info, { state: 'missed', next: nextPlan(stu, lp) });
  if (!bankIdsOf(stu.id, weekStartOf(lp.day)).length) return Object.assign(info, { state: 'no_bank' });
  if (exhausted(stu, lp.day)) return Object.assign(info, { state: 'exhausted' });
  if (cur >= hmMin(plan.start_hm) - LEAD_MIN) { generate(stu).catch((e) => console.error('[error] practice generate', e && e.message)); return Object.assign(info, { state: 'preparing' }); }
  return Object.assign(info, { state: 'waiting', count: previewCount(stu, lp.day, budget), approx: true });
}
// 下一次练习（今天还没开始，或之后的日子）
function nextPlan(stu, lp) {
  const rows = db.prepare('SELECT * FROM pr_days WHERE student_id = ? AND day >= ? ORDER BY day LIMIT 10').all(stu.id, lp.day);
  for (const r of rows) {
    if (r.day === lp.day && hmMin(lp.hm) > hmMin(r.end_hm)) continue;
    const budget = Math.max(5, hmMin(r.end_hm) - hmMin(r.start_hm));
    return { day: r.day, start: r.start_hm, end: r.end_hm, count: bankIdsOf(stu.id, weekStartOf(r.day)).length ? previewCount(stu, r.day, budget) : null, approx: true };
  }
  return null;
}

/* ---------- 加练：当天做完后，家长可再加 30 / 60 / 120 分钟 ---------- */
const EXTRA_MINUTES = [30, 60, 120];
// 返回 { ok, added, reason } 或抛 { code, message }
async function addExtra(stu, minutes) {
  if (!EXTRA_MINUTES.includes(minutes)) throw Object.assign(new Error('加练时长只能是 30、60 或 120 分钟。'), { code: 'INVALID_MINUTES', status: 422 });
  const lp = daily.localParts(stu.timezone, new Date());
  const sess = db.prepare('SELECT * FROM pr_sessions WHERE student_id = ? AND day = ?').get(stu.id, lp.day);
  if (!sess) throw Object.assign(new Error('今天还没有练习，不能加练。'), { code: 'NO_SESSION', status: 409 });
  if (sess.status !== 'submitted') throw Object.assign(new Error('学生今天的练习还没做完（或上一次加练还没交），做完后才能再加练。'), { code: 'NOT_DONE', status: 409 });
  const key = 'x' + sess.id;
  if (generating.has(key)) throw Object.assign(new Error('正在为加练选题，请稍等几秒。'), { code: 'BUSY', status: 409 });
  generating.add(key);
  try {
    const have = new Set(db.prepare('SELECT question_id FROM pr_items WHERE session_id = ?').all(sess.id).map((r) => r.question_id));
    const sel = await selectQuestions(stu, bankIdsOf(stu.id, weekStartOf(lp.day)), minutes, lp.day, have);
    if (!sel.items.length) throw Object.assign(new Error('选定的题库里没有可加练的新题了。可以给学生再选一个题库。'), { code: 'NO_QUESTIONS', status: 409 });
    const pos0 = db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM pr_items WHERE session_id = ?').get(sess.id).p;
    require('./db').transaction(() => {
      sel.items.forEach((v, i) => db.prepare('INSERT INTO pr_items (session_id, question_id, position, carried, extra) VALUES (?, ?, ?, ?, 1)').run(sess.id, v.id, pos0 + i + 1, sel.carriedIds.includes(v.id) ? 1 : 0));
      db.prepare("UPDATE pr_sessions SET status = 'open', submitted_at = NULL, budget_minutes = budget_minutes + ?, extra_minutes = extra_minutes + ?, cur_pos = 0, started_at = COALESCE(started_at, ?), pick_reason = substr(pick_reason || ?, 1, 900) WHERE id = ?")
        .run(minutes, minutes, now(), ` Extra practice (+${minutes} min): ${sel.reason}`, sess.id);
    });
    return { added: sel.items.length, minutes };
  } finally { generating.delete(key); }
}

/* ---------- 提交和评分 ---------- */
const queue = []; let running = false;
const saveItem = (id, status, result, error) => db.prepare('UPDATE pr_items SET grade_status = ?, result = ?, error = ? WHERE id = ?').run(status, result ? JSON.stringify(result) : '', error || '', id);

function submit(sessionId) {
  const s = db.prepare('SELECT * FROM pr_sessions WHERE id = ?').get(sessionId);
  if (!s || s.status !== 'open') return false;
  db.prepare("UPDATE pr_sessions SET status = 'submitted', submitted_at = ? WHERE id = ? AND status = 'open'").run(now(), sessionId);
  for (const it of db.prepare("SELECT id FROM pr_items WHERE session_id = ? AND grade_status != 'ok'").all(sessionId)) { db.prepare("UPDATE pr_items SET grade_status = 'pending' WHERE id = ?").run(it.id); enqueue(it.id); }   // 加练后再交卷：之前已评好的题不重评
  return true;
}
function enqueue(itemId) { if (!queue.includes(itemId)) queue.push(itemId); pump(); }
async function pump() {
  if (running) return; running = true;
  try { while (queue.length) { const id = queue.shift(); try { await gradeItem(id); } catch (e) { console.error('practice grade:', e && e.message); } } } finally { running = false; }
}

// 选择题答案：每个小问一个字母，没答的位置用 "-"，例如 "C,-,D"
const lettersOf = (text, n) => { const a = String(text || '').toUpperCase().split(',').map((x) => (/^[A-E]$/.test(x.trim()) ? x.trim() : '')); while (a.length < n) a.push(''); return a.slice(0, n); };

function localMcq(v, letters) {
  const parts = v.answers.map((k, i) => ({ part: i + 1, correct: k, given: letters[i] || '-', right: k === letters[i] }));
  const right = parts.filter((p) => p.right).length;
  return { kind: 'mcq', score: right, maxScore: parts.length, official: true, parts, criteria: [], feedback: right === parts.length ? 'All answers are correct.' : 'Some answers were wrong or left blank.', weakPoints: right === parts.length ? [] : v.tags.slice(0, 2).map((tag) => ({ tag, reason: 'Missed question on this topic.' })), recommendations: [] };
}

async function gradeItem(itemId) {
  const it = db.prepare('SELECT * FROM pr_items WHERE id = ?').get(itemId);
  if (!it || !['pending', 'running'].includes(it.grade_status)) return;
  saveItem(itemId, 'running', null, '');
  const q = db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(it.question_id);
  const sess = db.prepare('SELECT * FROM pr_sessions WHERE id = ?').get(it.session_id);
  if (!q) { saveItem(itemId, 'error', null, 'The question no longer exists.'); return afterGrade(sess); }
  const v = bank.questionView(q);
  let result;
  try {
    if (v.type === 'mcq') {
      const letters = lettersOf(it.answer_text, v.partCount);
      if (!letters.some((x) => x)) result = Object.assign(localMcq(v, letters), { noAnswer: true, weakPoints: [] });
      else if (letters.every((x) => x) && daily.aiConfig()) result = await grading.grade({ question: q, bankRow: db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(q.bank_id), answerText: letters.join(','), answerPdf: null });
      else result = localMcq(v, letters);
    } else if (!it.answer_text.trim()) {
      result = { kind: 'frq', score: 0, maxScore: v.maxScore || null, official: true, parts: [], criteria: [], feedback: 'No answer was submitted for this question.', weakPoints: [], recommendations: [], noAnswer: true };
    } else {
      result = await grading.grade({ question: q, bankRow: db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(q.bank_id), answerText: it.answer_text, answerPdf: null });
    }
  } catch (e) {
    const msg = e instanceof ai.AiError || (e && e.status && e.code) ? e.message : 'AI grading failed. Please try again later.';
    saveItem(itemId, 'error', null, String(msg).slice(0, 500));
    return afterGrade(sess);
  }
  saveItem(itemId, 'ok', result, '');
  const stu = studentRow(sess.student_id);
  // 完全没作答的题不写作答记录，也不算“做过”：会顺延到下一次练习
  if (!result.noAnswer && !db.prepare("SELECT 1 FROM bq_attempts WHERE source = 'practice' AND source_id = ? AND question_id = ?").get(sess.id, q.id)) {
    db.prepare('INSERT INTO bq_attempts (question_id, bank_id, student_id, student_name, source, source_id, answer_text, answer_option, score, max_score, ai_feedback, seconds, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(q.id, q.bank_id, sess.student_id, stu ? stu.username : '', 'practice', sess.id, v.type === 'frq' ? it.answer_text : '', v.type === 'mcq' ? it.answer_text : '', result.score, result.maxScore || null, String(result.feedback || '').slice(0, 1500), it.seconds, sess.submitted_at || now());
  }
  return afterGrade(sess);
}

function afterGrade(sess) {
  const open = db.prepare("SELECT COUNT(*) AS n FROM pr_items WHERE session_id = ? AND grade_status IN ('pending','running')").get(sess.id).n;
  if (!open && daily.aiConfig()) summarizeDay(sess.id).catch((e) => console.error('practice daily summary:', e && e.message));
}

function retryItem(itemId) {
  const r = db.prepare("UPDATE pr_items SET grade_status = 'pending', error = '' WHERE id = ? AND grade_status = 'error'").run(itemId);
  if (r.changes) enqueue(itemId);
  return r.changes > 0;
}

function resume() {
  for (const it of db.prepare("SELECT id FROM pr_items WHERE grade_status IN ('pending','running')").all()) { db.prepare("UPDATE pr_items SET grade_status = 'pending' WHERE id = ?").run(it.id); enqueue(it.id); }
}

/* ---------- 每日 / 每周总结（AI，英文） ---------- */
const DAILY_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    strengths: { type: 'array', items: { type: 'string' } },
    weaknesses: { type: 'array', items: { type: 'object', properties: { tag: { type: 'string' }, reason: { type: 'string' } }, required: ['tag', 'reason'], additionalProperties: false } },
    focus_tags: { type: 'array', items: { type: 'string' } },
    next_steps: { type: 'string' }
  },
  required: ['summary', 'strengths', 'weaknesses', 'focus_tags', 'next_steps'],
  additionalProperties: false
};
const DAILY_SYSTEM = `You summarise one student's practice session of the day for their parent and use it to steer the next sessions.
You get each question (type, knowledge-point tags, score, the grader's feedback and weak points) and the student's recent weak-point history.
- "summary": 2-4 sentences about today's performance (accuracy on multiple choice, free-response scores, time used if given). Base everything on the data; do not invent facts.
- "strengths": at most 3 short items. "weaknesses": at most 4 items; "tag" must be copied exactly from the tags that appear in the data; "reason" is grounded in the grader's feedback.
- "focus_tags": 1 to 4 tags (copied exactly from the data) that the next practice sessions should emphasise, weakest first.
- "next_steps": 1-2 sentences about how the coming sessions will be adjusted.
Write ALL text in English. Reply in JSON.`;

function itemRows(sessionId) {
  return db.prepare('SELECT i.*, q.qtype, q.tags, q.year, q.number FROM pr_items i JOIN bq_questions q ON q.id = i.question_id WHERE i.session_id = ? ORDER BY i.position').all(sessionId);
}
const tagsOf = (s) => parseJson(s, []);

function cleanTags(list, allowed, n) {
  const ok = new Map(allowed.map((t) => [t.toLowerCase(), t]));
  const out = [];
  for (const t of Array.isArray(list) ? list : []) { const hit = ok.get(String(t || '').trim().toLowerCase()); if (hit && !out.includes(hit)) out.push(hit); if (out.length >= n) break; }
  return out;
}
const sumBusy = new Set();
async function summarizeDay(sessionId) {
  const s = db.prepare('SELECT * FROM pr_sessions WHERE id = ?').get(sessionId);
  if (!s || s.status !== 'submitted' || sumBusy.has('d' + sessionId)) return null;
  const cfg = daily.aiConfig(); if (!cfg) return null;
  sumBusy.add('d' + sessionId);
  try {
    const rows = itemRows(sessionId);
    const lines = [], allowed = new Set();
    for (const r of rows) {
      const res = parseJson(r.result, null); const tags = tagsOf(r.tags); tags.forEach((t) => allowed.add(t));
      lines.push(`- ${r.qtype} | tags: ${tags.join('; ') || '-'} | ${res ? `score ${res.score}/${res.maxScore || '?'}${res.noAnswer ? ' (no answer)' : ''}` : 'not graded'} | seconds ${r.seconds} | feedback: ${String(res && res.feedback || '').replace(/\s+/g, ' ').slice(0, 300)} | weak: ${(res && res.weakPoints || []).map((p) => p.tag).join('; ') || '-'}`);
    }
    const hist = [...weakWeights(s.student_id, s.day)].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t, w]) => `${t} (${w.toFixed(1)})`);
    const r = await ai.askJson(cfg, { system: DAILY_SYSTEM, user: `<session day="${s.day}" budget_minutes="${s.budget_minutes}">\n${lines.join('\n')}\n</session>\n<recent_weak_points>\n${hist.join('\n') || '(none)'}\n</recent_weak_points>`, schema: DAILY_SCHEMA, maxTokens: 2500 });
    const j = r.json || {};
    if (typeof j.summary !== 'string' || !j.summary.trim()) return null;
    const known = [...allowed, ...weakWeights(s.student_id, s.day).keys()];
    const strs = (a, n) => (Array.isArray(a) ? a : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 300)).slice(0, n);
    const content = {
      summary: j.summary.trim().slice(0, 1200), strengths: strs(j.strengths, 3),
      weaknesses: (Array.isArray(j.weaknesses) ? j.weaknesses : []).map((w) => ({ tag: cleanTags([w && w.tag], known, 1)[0], reason: String(w && w.reason || '').slice(0, 400) })).filter((w) => w.tag).slice(0, 4),
      focusTags: cleanTags(j.focus_tags, known, 4), nextSteps: String(j.next_steps || '').trim().slice(0, 500)
    };
    db.prepare(`INSERT INTO pr_summaries (student_id, kind, period, content, model, created_at) VALUES (?, 'daily', ?, ?, ?, ?)
      ON CONFLICT(student_id, kind, period) DO UPDATE SET content = excluded.content, model = excluded.model, created_at = excluded.created_at`).run(s.student_id, s.day, JSON.stringify(content), r.model || '', now());
    return content;
  } finally { sumBusy.delete('d' + sessionId); }
}

const WEEKLY_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    progress: { type: 'string' },
    highlights: { type: 'array', items: { type: 'string' } },
    weaknesses: { type: 'array', items: { type: 'object', properties: { tag: { type: 'string' }, reason: { type: 'string' } }, required: ['tag', 'reason'], additionalProperties: false } },
    plan_next_week: { type: 'string' }
  },
  required: ['summary', 'progress', 'highlights', 'weaknesses', 'plan_next_week'],
  additionalProperties: false
};
const WEEKLY_SYSTEM = `You write the weekly practice report for a student's parent. You get the week's per-day statistics, the daily AI summaries and the weak-point history.
- "summary": 3-5 sentences: how much practice was done (sessions planned vs completed), accuracy and trends. Base everything on the data; do not invent facts.
- "progress": 1-3 sentences comparing the days of the week (improving, steady, declining) or saying the data is too thin.
- "highlights": at most 4 short items. "weaknesses": at most 5; "tag" copied exactly from the tags in the data; "reason" grounded in the data.
- "plan_next_week": 2-3 sentences for the parent on what the next week's practice will focus on and any suggestion (for example more time, or more questions in a bank).
Write ALL text in English. Reply in JSON.`;

function weekStats(sid, weekStart) {
  const days = []; for (let i = 0; i < 7; i++) days.push(daily.addDays(weekStart, i));
  const planned = db.prepare('SELECT COUNT(*) AS n FROM pr_days WHERE student_id = ? AND day BETWEEN ? AND ?').get(sid, days[0], days[6]).n;
  const sessions = db.prepare("SELECT * FROM pr_sessions WHERE student_id = ? AND day BETWEEN ? AND ? ORDER BY day").all(sid, days[0], days[6]);
  const per = sessions.map((s) => {
    const items = itemRows(s.id); let mcqR = 0, mcqN = 0, frqS = 0, frqM = 0, sec = 0, answered = 0;
    for (const it of items) {
      const r = parseJson(it.result, null); sec += it.seconds; if (it.answer_text) answered++;
      if (!r) continue;
      if (it.qtype === 'mcq') { mcqR += r.score; mcqN += r.maxScore || 0; } else if (r.maxScore) { frqS += r.score; frqM += r.maxScore; }
    }
    return { day: s.day, status: s.status, questions: items.length, answered, mcq: mcqN ? `${mcqR}/${mcqN}` : '-', frq: frqM ? `${Math.round(frqS * 10) / 10}/${frqM}` : '-', minutes: Math.round(sec / 60), budget: s.budget_minutes };
  });
  return { planned, sessions: per, completed: sessions.filter((s) => s.status === 'submitted').length };
}

async function summarizeWeek(sid, weekStart) {
  const cfg = daily.aiConfig();
  if (!cfg) throw new ai.AiError('AI_NOT_CONFIGURED', 'AI 还没有配置，请管理员在“AI 评分设置”里填写。', 409);
  const st = weekStats(sid, weekStart);
  if (!st.sessions.length) { const e = new Error('TOO_FEW'); e.code = 'TOO_FEW'; throw e; }
  const dailies = db.prepare("SELECT period, content FROM pr_summaries WHERE student_id = ? AND kind = 'daily' AND period BETWEEN ? AND ? ORDER BY period").all(sid, weekStart, daily.addDays(weekStart, 6));
  const allowed = new Set(); const weights = weakWeights(sid, weekStart); weights.forEach((v, t) => allowed.add(t));
  for (const d of dailies) for (const w of (parseJson(d.content, {}).weaknesses || [])) allowed.add(w.tag);
  const user = `<week start="${weekStart}" planned_days="${st.planned}" completed_sessions="${st.completed}">\n${st.sessions.map((x) => `- ${x.day} | ${x.status} | questions ${x.questions}, answered ${x.answered} | mcq ${x.mcq} | frq ${x.frq} | minutes ${x.minutes} of ${x.budget}`).join('\n')}\n</week>\n<daily_summaries>\n${dailies.map((d) => `${d.period}: ${parseJson(d.content, {}).summary || ''}`).join('\n') || '(none)'}\n</daily_summaries>\n<weak_points>\n${[...weights].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([t, w]) => `${t} (${w.toFixed(1)})`).join('\n') || '(none)'}\n</weak_points>`;
  const r = await ai.askJson(cfg, { system: WEEKLY_SYSTEM, user, schema: WEEKLY_SCHEMA, maxTokens: 3000 });
  const j = r.json || {};
  if (typeof j.summary !== 'string' || !j.summary.trim()) throw new ai.AiError('AI_BAD_RESPONSE', 'AI 没有给出总结，请重试。');
  const strs = (a, n) => (Array.isArray(a) ? a : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 300)).slice(0, n);
  const content = {
    summary: j.summary.trim().slice(0, 1500), progress: String(j.progress || '').trim().slice(0, 600), highlights: strs(j.highlights, 4),
    weaknesses: (Array.isArray(j.weaknesses) ? j.weaknesses : []).map((w) => ({ tag: cleanTags([w && w.tag], [...allowed], 1)[0], reason: String(w && w.reason || '').slice(0, 400) })).filter((w) => w.tag).slice(0, 5),
    planNextWeek: String(j.plan_next_week || '').trim().slice(0, 700), stats: st
  };
  db.prepare(`INSERT INTO pr_summaries (student_id, kind, period, content, model, created_at) VALUES (?, 'weekly', ?, ?, ?, ?)
    ON CONFLICT(student_id, kind, period) DO UPDATE SET content = excluded.content, model = excluded.model, created_at = excluded.created_at`).run(sid, weekStart, JSON.stringify(content), r.model || '', now());
  return content;
}

/* ---------- 后台定时（每分钟） ---------- */
async function tick(nowDate) {
  const t = nowDate || new Date();
  const students = db.prepare("SELECT * FROM accounts WHERE type = 'student' AND disabled = 0 AND id IN (SELECT DISTINCT student_id FROM pr_days)").all();
  for (const stu of students) {
    const lp = daily.localParts(stu.timezone, t);
    // 前一天（或更早）没提交的练习：自动提交已写的答案
    for (const s of db.prepare("SELECT id FROM pr_sessions WHERE student_id = ? AND status = 'open' AND day < ?").all(stu.id, lp.day)) submit(s.id);
    try { await generate(stu, t); } catch (e) { console.error('[error] practice tick generate', e && e.message); }
    // 周日 18:00 以后：生成本周的每周总结
    if (lp.dow === 6 && hmMin(lp.hm) >= 18 * 60) {
      const ws = weekStartOf(lp.day);
      if (!db.prepare("SELECT 1 FROM pr_summaries WHERE student_id = ? AND kind = 'weekly' AND period = ?").get(stu.id, ws) && daily.aiConfig()) {
        try { await summarizeWeek(stu.id, ws); } catch (e) { if (e.code !== 'TOO_FEW') console.error('[error] practice weekly', e && e.message); }
      }
    }
  }
}

// 提前开始：现在就生成（需要今天有安排、时段没过）并标记为已开始
async function startEarly(stu) {
  const st = stateFor(stu);
  if (st.state === 'ready' || st.state === 'submitted') return st;
  if (!['waiting', 'preparing'].includes(st.state)) return st;
  const sess = st.session || await generate(stu, new Date(), { early: true });
  if (sess) db.prepare('UPDATE pr_sessions SET started_at = COALESCE(started_at, ?) WHERE id = ?').run(now(), sess.id);
  return stateFor(stu);
}

module.exports = { addExtra, EXTRA_MINUTES, startEarly, LEAD_MIN, hmMin, dowOf, weekStartOf, planDay, bankIdsOf, doneIds, weakWeights, pool, estOf, programPick, scored, selectQuestions, generate, stateFor, nextPlan, submit, retryItem, resume, summarizeDay, summarizeWeek, weekStats, itemRows, lettersOf, tick, exhausted };
