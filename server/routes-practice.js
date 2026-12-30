'use strict';
// 每日练习的接口：学生（/api/student/practice*）和家长（/api/supervisor/practice/*）。
const { db, audit } = require('./db');
const { httpError, readJson, sendJson } = require('./http');
const files = require('./files');
const subjects = require('./subjects');
const tzs = require('./timezones');
const daily = require('./daily');
const bank = require('./bank');
const practice = require('./practice');

const ANSWER_MAX = 20000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const parseJson = (s, d) => { try { return JSON.parse(s); } catch (e) { return d; } };
const MIN_WINDOW = 10, MAX_WINDOW = 240;

function bankName(id) { const b = db.prepare('SELECT name FROM bq_banks WHERE id = ?').get(id); return b ? b.name : ''; }

// 一道题给学生看的样子。题目没提交前不显示知识点；提交后显示分数、反馈和薄弱点（不显示评分标准和正确答案）
function itemView(it, v, sessionDone) {
  const res = parseJson(it.result, null);
  const out = {
    id: it.id, position: it.position, type: v.type, partCount: v.partCount, estMinutes: v.estMinutes, maxScore: v.type === 'frq' ? v.maxScore : null,
    year: v.year, number: v.number, files: [v.questionFileId, ...v.extraQuestionFileIds].map((f) => `/api/student/practice/files/${f}`),
    answer: it.answer_text, seconds: it.seconds, status: it.grade_status, carried: !!it.carried, extra: !!it.extra
  };
  if (sessionDone) {
    out.tags = v.tags;
    out.result = res ? { score: res.score, maxScore: res.maxScore, feedback: res.feedback || '', weakPoints: (res.weakPoints || []).map((p) => ({ tag: p.tag, reason: p.reason })), noAnswer: !!res.noAnswer,
      parts: Array.isArray(res.parts) ? res.parts.map((x) => ({ part: x.part, given: x.given, correct: x.correct, right: !!x.right })) : [],
      criteria: (res.criteria || []).map((c) => ({ point: c.point, earned: c.earned, max: c.max, comment: c.comment })) } : null;
    out.error = it.error;
  }
  return out;
}

function payload(stu) {
  const st = practice.stateFor(stu);
  const out = { state: st.state, day: st.day, start: st.start || null, end: st.end || null, count: st.count === undefined ? null : st.count, approx: !!st.approx, next: st.next || null, timezone: stu.timezone, tzLabel: tzs.label(stu.timezone), serverNow: new Date().toISOString(), session: null, summary: null, history: [], upcoming: [] };
  const sess = st.session;
  if (sess && ['ready', 'submitted'].includes(st.state)) {
    const done = sess.status === 'submitted';
    out.session = {
      id: sess.id, status: sess.status, budgetMinutes: sess.budget_minutes, pos: sess.cur_pos || 0, pickedBy: sess.picked_by, reason: sess.pick_reason, startedAt: sess.started_at, submittedAt: sess.submitted_at,
      items: practice.itemRows(sess.id).filter((r) => done || !sess.extra_minutes || r.extra).map((r) => itemView(r, bank.questionView(db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(r.question_id)), done)),
      grading: done ? db.prepare("SELECT COUNT(*) AS n FROM pr_items WHERE session_id = ? AND grade_status IN ('pending','running')").get(sess.id).n : 0
    };
    if (done) { const s = db.prepare("SELECT content FROM pr_summaries WHERE student_id = ? AND kind = 'daily' AND period = ?").get(stu.id, sess.day); out.summary = s ? parseJson(s.content, null) : null; }
  } else if (sess) out.session = { id: sess.id, status: sess.status, items: [] };
  out.history = db.prepare("SELECT * FROM pr_sessions WHERE student_id = ? AND status = 'submitted' ORDER BY day DESC LIMIT 14").all(stu.id).map((s) => {
    const rows = practice.itemRows(s.id); let got = 0, max = 0;
    for (const r of rows) { const x = parseJson(r.result, null); if (x && x.maxScore) { got += x.score; max += x.maxScore; } }
    return { id: s.id, day: s.day, questions: rows.length, score: max ? Math.round((got / max) * 100) : null };
  });
  out.upcoming = db.prepare('SELECT day, start_hm, end_hm FROM pr_days WHERE student_id = ? AND day >= ? ORDER BY day LIMIT 14').all(stu.id, st.day).filter((d) => !db.prepare('SELECT 1 FROM pr_sessions WHERE student_id = ? AND day = ?').get(stu.id, d.day)).map((d) => ({ day: d.day, start: d.start_hm, end: d.end_hm }));
  return out;
}

const me = (ctx) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(ctx.account.id);
function ownItem(ctx, idText) {
  const id = Number(idText);
  const it = Number.isInteger(id) ? db.prepare('SELECT i.* FROM pr_items i JOIN pr_sessions s ON s.id = i.session_id WHERE i.id = ? AND s.student_id = ?').get(id, ctx.account.id) : null;
  if (!it) throw httpError(404, 'NOT_FOUND', '没有找到这道题。');
  return it;
}
function requireReady(stu, sessionId) {
  const st = practice.stateFor(stu);
  if (!st.session || st.session.id !== sessionId) throw httpError(409, 'NOT_ACTIVE', '今天的练习不在进行中。');
  if (st.state === 'submitted') throw httpError(409, 'ALREADY_SUBMITTED', '今天的练习已经提交了。');
  if (st.state !== 'ready') throw httpError(409, 'NOT_ACTIVE', st.state === 'waiting' ? '还没到练习时间。' : '练习时段已经过了。');
  return st;
}

function normalizeAnswer(v, text) {
  const t = String(text || '').replace(/\u0000/g, '');
  if (v.type === 'mcq') return practice.lettersOf(t, v.partCount).join(',');
  if ([...t].length > ANSWER_MAX) throw httpError(422, 'ANSWER_TOO_LONG', `答案不能超过 ${ANSWER_MAX} 个字符。`);
  return t;
}

async function savePosition(req, res, ctx) {
  const stu = me(ctx);
  const st = practice.stateFor(stu);
  if (st.state !== 'ready') return sendJson(res, 200, { ok: false });
  const body = await readJson(req);
  const n = db.prepare('SELECT COUNT(*) AS n FROM pr_items WHERE session_id = ?').get(st.session.id).n;
  if (!Number.isInteger(body.index) || body.index < 0 || body.index >= n) throw httpError(422, 'INVALID_POSITION', '题号不正确。');
  db.prepare('UPDATE pr_sessions SET cur_pos = ? WHERE id = ?').run(body.index, st.session.id);
  sendJson(res, 200, { ok: true });
}

async function saveAnswer(req, res, ctx, idText) {
  const it = ownItem(ctx, idText);
  const stu = me(ctx);
  const stx = requireReady(stu, it.session_id);
  if (stx.session.extra_minutes && !it.extra) throw httpError(409, 'LOCKED', '这道题已经交过了，不能再改。');
  const body = await readJson(req);
  const v = bank.questionView(db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(it.question_id));
  const patch = {};
  if (body.answer !== undefined) { if (typeof body.answer !== 'string') throw httpError(422, 'INVALID_ANSWER', '答案必须是文字。'); patch.answer_text = normalizeAnswer(v, body.answer); }
  if (body.seconds !== undefined) { if (!Number.isInteger(body.seconds) || body.seconds < 0) throw httpError(422, 'INVALID_SECONDS', '用时不正确。'); patch.seconds = Math.min(body.seconds, 4 * 3600); }
  if (patch.answer_text !== undefined) db.prepare('UPDATE pr_items SET answer_text = ? WHERE id = ?').run(patch.answer_text, it.id);
  if (patch.seconds !== undefined && patch.seconds > it.seconds) db.prepare('UPDATE pr_items SET seconds = ? WHERE id = ?').run(patch.seconds, it.id);
  db.prepare('UPDATE pr_sessions SET started_at = COALESCE(started_at, ?) WHERE id = ?').run(new Date().toISOString(), it.session_id);
  sendJson(res, 200, { ok: true, savedAt: new Date().toISOString() });
}

async function startEarly(res, ctx) {
  const stu = me(ctx);
  await practice.startEarly(stu);
  sendJson(res, 200, payload(stu));
}

function sessionDetailForStudent(res, ctx, idText) {
  const s = db.prepare("SELECT * FROM pr_sessions WHERE id = ? AND student_id = ? AND status = 'submitted'").get(Number(idText), ctx.account.id);
  if (!s) throw httpError(404, 'NOT_FOUND', '没有找到这次练习。');
  const sum = db.prepare("SELECT content FROM pr_summaries WHERE student_id = ? AND kind = 'daily' AND period = ?").get(s.student_id, s.day);
  sendJson(res, 200, { day: s.day, items: practice.itemRows(s.id).map((r) => itemView(r, bank.questionView(db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(r.question_id)), true)), summary: sum ? parseJson(sum.content, null) : null });
}

function start(res, ctx) {
  const stu = me(ctx);
  const st = practice.stateFor(stu);
  if (st.state === 'ready') db.prepare('UPDATE pr_sessions SET started_at = COALESCE(started_at, ?) WHERE id = ?').run(new Date().toISOString(), st.session.id);
  sendJson(res, 200, payload(stu));
}

function submit(res, ctx) {
  const stu = me(ctx);
  const st = practice.stateFor(stu);
  if (st.state === 'submitted') return sendJson(res, 200, payload(stu));
  if (st.state !== 'ready') throw httpError(409, 'NOT_ACTIVE', '今天没有可以提交的练习。');
  practice.submit(st.session.id);
  audit(ctx.account.username, 'practice_submit', ctx.account.username, st.day);
  sendJson(res, 200, payload(stu));
}

function downloadFile(req, res, ctx, idText) {
  const id = Number(idText);
  const f = Number.isInteger(id) ? db.prepare('SELECT * FROM files WHERE id = ?').get(id) : null;
  let ok = false;
  if (f) {
    const st = practice.stateFor(me(ctx));
    if (st.session && ['ready', 'submitted'].includes(st.state)) {
      for (const it of practice.itemRows(st.session.id)) {
        const v = bank.questionView(db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(it.question_id));
        if (v.questionFileId === f.id || v.extraQuestionFileIds.includes(f.id)) { ok = true; break; }   // 只能看题目；评分标准永远不给学生
      }
    }
  }
  if (!ok) throw httpError(404, 'NOT_FOUND', '没有找到这个文件。');
  files.sendPdf(req, res, f);
}

async function student(req, res, pathname, ctx) {
  let m;
  if (pathname === '/api/student/practice' && req.method === 'GET') return sendJson(res, 200, payload(me(ctx)));
  if (pathname === '/api/student/practice/start' && req.method === 'POST') return start(res, ctx);
  if (pathname === '/api/student/practice/position' && req.method === 'PUT') return savePosition(req, res, ctx);
  if (pathname === '/api/student/practice/start-early' && req.method === 'POST') return startEarly(res, ctx);
  if ((m = /^\/api\/student\/practice\/sessions\/([^/]+)$/.exec(pathname)) && req.method === 'GET') return sessionDetailForStudent(res, ctx, m[1]);
  if (pathname === '/api/student/practice/submit' && req.method === 'POST') return submit(res, ctx);
  if ((m = /^\/api\/student\/practice\/items\/([^/]+)$/.exec(pathname)) && req.method === 'PUT') return saveAnswer(req, res, ctx, m[1]);
  if ((m = /^\/api\/student\/practice\/files\/([^/]+)$/.exec(pathname)) && ['GET', 'HEAD'].includes(req.method)) return downloadFile(req, res, ctx, m[1]);
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
}

/* ---------- 家长 ---------- */
function requireStudent(ctx, idText) {
  const id = Number(idText);
  const stu = Number.isInteger(id) ? db.prepare("SELECT * FROM accounts WHERE id = ? AND type = 'student'").get(id) : null;
  if (!stu || !db.prepare('SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?').get(ctx.account.id, stu.id)) throw httpError(404, 'NOT_FOUND', '没有找到这个学生。');
  if (subjects.directionOf(stu) !== 'apdemo') throw httpError(422, 'NOT_AP', '这位学生不属于 AP 自学板块。');
  return stu;
}

function weekView(stu, ws) {
  const days = [];
  for (let i = 0; i < 7; i++) {
    const day = daily.addDays(ws, i);
    const p = practice.planDay(stu.id, day);
    const s = db.prepare('SELECT * FROM pr_sessions WHERE student_id = ? AND day = ?').get(stu.id, day);
    days.push({ day, dow: i, start: p ? p.start_hm : '', end: p ? p.end_hm : '', session: s ? { id: s.id, status: s.status, extra: s.extra_minutes || 0 } : null });
  }
  return { start: ws, days, bankIds: practice.bankIdsOf(stu.id, ws) };
}

function overview(res, stu) {
  const today = daily.localParts(stu.timezone, new Date()).day;
  const ws = practice.weekStartOf(today);
  const done = practice.doneIds(stu.id);
  const banks = db.prepare('SELECT * FROM bq_banks WHERE experiment = 0 ORDER BY name').all().map((b) => {
    const rows = db.prepare("SELECT id, qtype FROM bq_questions WHERE bank_id = ? AND enabled = 1 AND status = 'done'").all(b.id);
    return { id: b.id, name: b.name, subject: b.subject || '', total: rows.length, remaining: rows.filter((r) => !done.has(r.id)).length };
  });
  const sessions = db.prepare('SELECT * FROM pr_sessions WHERE student_id = ? ORDER BY day DESC LIMIT 30').all(stu.id).map((s) => {
    const rows = practice.itemRows(s.id);
    return { id: s.id, day: s.day, status: s.status, questions: rows.length, answered: rows.filter((r) => r.answer_text).length, pending: rows.filter((r) => ['pending', 'running'].includes(r.grade_status)).length, errors: rows.filter((r) => r.grade_status === 'error').length, pickedBy: s.picked_by };
  });
  const weekly = db.prepare("SELECT period, content, created_at FROM pr_summaries WHERE student_id = ? AND kind = 'weekly' ORDER BY period DESC LIMIT 4").all(stu.id).map((r) => ({ week: r.period, createdAt: r.created_at, content: parseJson(r.content, null) }));
  sendJson(res, 200, {
    student: { id: stu.id, username: stu.username, timezone: stu.timezone, tzLabel: tzs.label(stu.timezone) },
    today, thisWeek: weekView(stu, ws), nextWeek: weekView(stu, daily.addDays(ws, 7)),
    banks, sessions, weekly, aiConfigured: !!daily.aiConfig(), lead: practice.LEAD_MIN
  });
}

async function saveWeek(req, res, ctx, idText, ws) {
  const stu = requireStudent(ctx, idText);
  if (!DAY_RE.test(ws) || practice.weekStartOf(ws) !== ws) throw httpError(422, 'INVALID_WEEK', '周的起始日必须是周一。');
  const today = daily.localParts(stu.timezone, new Date()).day;
  const cur = practice.weekStartOf(today);
  if (ws < cur || ws > daily.addDays(cur, 14)) throw httpError(422, 'WEEK_OUT_OF_RANGE', '只能设置本周以及之后两周内的安排。');
  const body = await readJson(req);
  if (!Array.isArray(body.days) || body.days.length > 7) throw httpError(422, 'INVALID_DAYS', '每天的时段格式不对。');
  if (!Array.isArray(body.bankIds) || !body.bankIds.every((n) => Number.isInteger(n))) throw httpError(422, 'INVALID_BANKS', '题库格式不对。');
  const seen = new Set(); const rows = [];
  for (const d of body.days) {
    if (!d || typeof d.day !== 'string' || !DAY_RE.test(d.day) || practice.weekStartOf(d.day) !== ws || seen.has(d.day)) throw httpError(422, 'INVALID_DAYS', '日期不在这一周内。');
    seen.add(d.day);
    if (!d.start && !d.end) continue;   // 两个都空 = 这天不练
    if (!TIME_RE.test(d.start || '') || !TIME_RE.test(d.end || '')) throw httpError(422, 'INVALID_TIME', '请填写开始和结束时间（例如 19:00 和 20:00）。');
    const len = practice.hmMin(d.end) - practice.hmMin(d.start);
    if (len < MIN_WINDOW || len > MAX_WINDOW) throw httpError(422, 'INVALID_WINDOW', `每天的练习时段要在 ${MIN_WINDOW} 到 ${MAX_WINDOW} 分钟之间。`);
    if (d.day < today) continue;        // 过去的日子不改
    rows.push(d);
  }
  const ids = [...new Set(body.bankIds)];
  for (const id of ids) if (!db.prepare('SELECT 1 FROM bq_banks WHERE id = ?').get(id)) throw httpError(422, 'INVALID_BANKS', '有题库不存在。');
  require('./db').transaction(() => {
    for (let i = 0; i < 7; i++) {
      const day = daily.addDays(ws, i);
      if (day < today) continue;
      const used = db.prepare('SELECT 1 FROM pr_sessions WHERE student_id = ? AND day = ?').get(stu.id, day);
      const want = rows.find((r) => r.day === day);
      if (used) continue;               // 当天的练习已经生成，不再改时段
      if (want) db.prepare('INSERT INTO pr_days (student_id, day, start_hm, end_hm) VALUES (?, ?, ?, ?) ON CONFLICT(student_id, day) DO UPDATE SET start_hm = excluded.start_hm, end_hm = excluded.end_hm').run(stu.id, day, want.start, want.end);
      else db.prepare('DELETE FROM pr_days WHERE student_id = ? AND day = ?').run(stu.id, day);
    }
    db.prepare('DELETE FROM pr_banks WHERE student_id = ? AND week_start = ?').run(stu.id, ws);
    for (const id of ids) db.prepare('INSERT INTO pr_banks (student_id, week_start, bank_id) VALUES (?, ?, ?)').run(stu.id, ws, id);
  });
  audit(ctx.account.username, 'save_practice_week', stu.username, `${ws} days=${rows.length} banks=${ids.join(',')}`);
  overview(res, stu);
}

function sessionDetail(res, ctx, idText, sidText) {
  const stu = requireStudent(ctx, idText);
  const s = db.prepare('SELECT * FROM pr_sessions WHERE id = ? AND student_id = ?').get(Number(sidText), stu.id);
  if (!s) throw httpError(404, 'NOT_FOUND', '没有找到这次练习。');
  const sum = db.prepare("SELECT content FROM pr_summaries WHERE student_id = ? AND kind = 'daily' AND period = ?").get(stu.id, s.day);
  sendJson(res, 200, {
    session: { id: s.id, day: s.day, status: s.status, start: s.start_hm, end: s.end_hm, budgetMinutes: s.budget_minutes, pickedBy: s.picked_by, reason: s.pick_reason, startedAt: s.started_at, submittedAt: s.submitted_at },
    items: practice.itemRows(s.id).map((r) => {
      const v = bank.questionView(db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(r.question_id));
      return { id: r.id, position: r.position, questionId: v.id, questionFileIds: [v.questionFileId, ...v.extraQuestionFileIds], bank: bankName(v.bankId), year: v.year, number: v.number, type: v.type, tags: v.tags, estMinutes: v.estMinutes, answer: r.answer_text, seconds: r.seconds, status: r.grade_status, error: r.error, result: parseJson(r.result, null) };
    }),
    summary: sum ? parseJson(sum.content, null) : null
  });
}

async function supervisor(req, res, pathname, ctx) {
  let m;
  if ((m = /^\/api\/supervisor\/practice\/students\/([^/]+)$/.exec(pathname)) && req.method === 'GET') return overview(res, requireStudent(ctx, m[1]));
  if ((m = /^\/api\/supervisor\/practice\/students\/([^/]+)\/extra$/.exec(pathname)) && req.method === 'POST') {
    const stu = requireStudent(ctx, m[1]);
    const body = await readJson(req);
    try { const r = await practice.addExtra(stu, body.minutes); audit(ctx.account.username, 'practice_extra', String(stu.id), `+${r.minutes} min, ${r.added} questions`); return sendJson(res, 200, r); }
    catch (e) { if (e && e.status) throw httpError(e.status, e.code, e.message); throw e; }
  }
  if ((m = /^\/api\/supervisor\/practice\/students\/([^/]+)\/weeks\/([^/]+)$/.exec(pathname)) && req.method === 'PUT') return saveWeek(req, res, ctx, m[1], m[2]);
  if ((m = /^\/api\/supervisor\/practice\/students\/([^/]+)\/sessions\/([^/]+)$/.exec(pathname)) && req.method === 'GET') return sessionDetail(res, ctx, m[1], m[2]);
  if ((m = /^\/api\/supervisor\/practice\/students\/([^/]+)\/items\/([^/]+)\/retry$/.exec(pathname)) && req.method === 'POST') {
    const stu = requireStudent(ctx, m[1]);
    const it = db.prepare('SELECT i.* FROM pr_items i JOIN pr_sessions s ON s.id = i.session_id WHERE i.id = ? AND s.student_id = ?').get(Number(m[2]), stu.id);
    if (!it) throw httpError(404, 'NOT_FOUND', '没有找到这道题。');
    return sendJson(res, 200, { ok: practice.retryItem(it.id) });
  }
  if ((m = /^\/api\/supervisor\/practice\/students\/([^/]+)\/weeks\/([^/]+)\/summary$/.exec(pathname)) && req.method === 'POST') {
    const stu = requireStudent(ctx, m[1]);
    if (!DAY_RE.test(m[2]) || practice.weekStartOf(m[2]) !== m[2]) throw httpError(422, 'INVALID_WEEK', '周的起始日必须是周一。');
    try { await practice.summarizeWeek(stu.id, m[2]); } catch (e) { if (e.code === 'TOO_FEW') throw httpError(422, 'TOO_FEW', '这一周还没有练习记录，没法总结。'); throw e; }
    return overview(res, stu);
  }
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
}

module.exports = { student, supervisor };
