'use strict';
// 家长/老师端：从题库挑题组成“题库测试”，并布置给自己关联的学生。
// 目前只做组卷和管理；学生端作答、AI 评分在下一阶段。
const { db, transaction, audit } = require('./db');
const bank = require('./bank');
const subjects = require('./subjects');
const { httpError, readJson, sendJson } = require('./http');

const MAX_TESTS = 200, MAX_ITEMS = 100, NAME_MAX = 60, NOTE_MAX = 500, TIME_MIN = 1, TIME_MAX = 600;
const now = () => new Date().toISOString();

function cleanName(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw httpError(422, 'NAME_REQUIRED', '请给这份测试起个名字。');
  if (Array.from(s).length > NAME_MAX) throw httpError(422, 'NAME_TOO_LONG', `名字太长了（最多 ${NAME_MAX} 个字）。`);
  return s;
}
function cleanNote(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (Array.from(s).length > NOTE_MAX) throw httpError(422, 'NOTE_TOO_LONG', `备注太长了（最多 ${NOTE_MAX} 个字）。`);
  return s;
}
function cleanTime(v) {
  if (v === null || v === undefined || v === '') return null;
  if (!Number.isInteger(v) || v < TIME_MIN || v > TIME_MAX) throw httpError(422, 'INVALID_TIME', `限时请填 ${TIME_MIN}–${TIME_MAX} 分钟，不限时就留空。`);
  return v;
}
function cleanIds(v, label, { min = 0, max }) {
  if (!Array.isArray(v) || v.length < min || v.length > max) throw httpError(422, 'INVALID_LIST', min ? `请至少选择一${label}（最多 ${max}）。` : `${label}列表不正确。`);
  const out = [];
  for (const x of v) {
    if (!Number.isInteger(x)) throw httpError(422, 'INVALID_LIST', `${label}列表格式不正确。`);
    if (!out.includes(x)) out.push(x);
  }
  return out;
}
function checkQuestions(ids) {
  for (const id of ids) {
    if (!db.prepare("SELECT 1 FROM bq_questions WHERE id = ? AND enabled = 1 AND status = 'done'").get(id)) throw httpError(422, 'INVALID_QUESTION', `题目 #${id} 不存在或已停用，请刷新后重新选择。`);
  }
}
function checkStudents(ctx, ids) {
  for (const id of ids) {
    const st = db.prepare("SELECT a.id, a.username, a.subject FROM accounts a JOIN supervisor_students s ON s.student_id = a.id WHERE a.id = ? AND a.type = 'student' AND s.supervisor_id = ?").get(id, ctx.account.id);
    if (!st) throw httpError(404, 'NOT_FOUND', '没有找到这个学生。');
    if (subjects.directionOf({ type: 'student', subject: st.subject }) !== 'apdemo') throw httpError(422, 'WRONG_DIRECTION', `学生 ${st.username} 不属于 AP 自学板块，不能布置题库测试。`);
  }
}

function itemsOf(testId) {
  const rows = db.prepare(`SELECT q.*, b.name AS bank_name FROM bq_test_items i JOIN bq_questions q ON q.id = i.question_id
    JOIN bq_banks b ON b.id = q.bank_id WHERE i.test_id = ? ORDER BY i.pos`).all(testId);
  return rows.map((r) => {
    const v = bank.questionView(r);
    return {
      id: v.id, bankId: v.bankId, bankName: r.bank_name, year: v.year, number: v.number, type: v.type, tags: v.tags,
      partCount: v.partCount, maxScore: v.maxScore, available: !!r.enabled && r.status === 'done',
      questionFileIds: [v.questionFileId, ...v.extraQuestionFileIds],
      rubricFileIds: v.type === 'frq' ? [v.rubricFileId, ...v.extraRubricFileIds].filter(Boolean) : []
    };
  });
}
function summary(items) {
  const mcq = items.filter((x) => x.type === 'mcq'), frq = items.filter((x) => x.type === 'frq');
  return {
    count: items.length, mcqCount: mcq.length, mcqParts: mcq.reduce((s, x) => s + x.partCount, 0), frqCount: frq.length,
    frqMaxScore: frq.reduce((s, x) => s + (x.maxScore || 0), 0), frqMissingMax: frq.filter((x) => !x.maxScore).length,
    unavailable: items.filter((x) => !x.available).length
  };
}
function view(t, withItems) {
  const items = itemsOf(t.id);
  const students = db.prepare('SELECT a.id, a.username FROM bq_test_students ts JOIN accounts a ON a.id = ts.student_id WHERE ts.test_id = ? ORDER BY a.username').all(t.id);
  const out = { id: t.id, name: t.name, note: t.note, timeLimitMinutes: t.time_limit_minutes, createdAt: t.created_at, updatedAt: t.updated_at, students, summary: summary(items) };
  if (withItems) out.items = items;
  return out;
}
function mine(ctx, id) {
  const t = Number.isInteger(id) ? db.prepare('SELECT * FROM bq_tests WHERE id = ? AND created_by = ?').get(id, ctx.account.id) : null;
  if (!t) throw httpError(404, 'NOT_FOUND', '没有找到这份测试。');
  return t;
}

function setLinks(testId, questionIds, studentIds) {
  if (questionIds) {
    db.prepare('DELETE FROM bq_test_items WHERE test_id = ?').run(testId);
    const ins = db.prepare('INSERT INTO bq_test_items (test_id, question_id, pos) VALUES (?, ?, ?)');
    questionIds.forEach((q, i) => ins.run(testId, q, i + 1));
  }
  if (studentIds) {
    const keep = db.prepare('SELECT student_id FROM bq_test_students WHERE test_id = ?').all(testId).map((r) => r.student_id);
    for (const id of keep) if (!studentIds.includes(id)) db.prepare('DELETE FROM bq_test_students WHERE test_id = ? AND student_id = ?').run(testId, id);
    for (const id of studentIds) if (!keep.includes(id)) db.prepare('INSERT INTO bq_test_students (test_id, student_id, assigned_at) VALUES (?, ?, ?)').run(testId, id, now());
  }
}

function list(res, ctx) {
  const rows = db.prepare('SELECT * FROM bq_tests WHERE created_by = ? ORDER BY updated_at DESC, id DESC').all(ctx.account.id);
  sendJson(res, 200, { tests: rows.map((t) => view(t, false)) });
}
function detail(res, ctx, id) { sendJson(res, 200, { test: view(mine(ctx, id), true) }); }

async function create(req, res, ctx) {
  const b = await readJson(req);
  const name = cleanName(b.name), note = cleanNote(b.note), time = cleanTime(b.timeLimitMinutes);
  const qs = cleanIds(b.questionIds, '道题', { min: 1, max: MAX_ITEMS }), ss = cleanIds(b.studentIds === undefined ? [] : b.studentIds, '学生', { max: 200 });
  checkQuestions(qs); checkStudents(ctx, ss);
  if (db.prepare('SELECT COUNT(*) AS n FROM bq_tests WHERE created_by = ?').get(ctx.account.id).n >= MAX_TESTS) throw httpError(409, 'TOO_MANY', `最多保存 ${MAX_TESTS} 份题库测试，请先删除不用的。`);
  const t = now();
  const id = transaction(() => {
    const tid = Number(db.prepare('INSERT INTO bq_tests (created_by, name, note, time_limit_minutes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(ctx.account.id, name, note, time, t, t).lastInsertRowid);
    setLinks(tid, qs, ss);
    return tid;
  });
  audit(ctx.account.username, 'bank_test_create', name, `#${id} ${qs.length} 题`);
  sendJson(res, 201, { test: view(mine(ctx, id), true) });
}

async function update(req, res, ctx, id) {
  const t = mine(ctx, id), b = await readJson(req);
  const name = b.name !== undefined ? cleanName(b.name) : t.name;
  const note = b.note !== undefined ? cleanNote(b.note) : t.note;
  const time = b.timeLimitMinutes !== undefined ? cleanTime(b.timeLimitMinutes) : t.time_limit_minutes;
  const qs = b.questionIds !== undefined ? cleanIds(b.questionIds, '道题', { min: 1, max: MAX_ITEMS }) : null;
  const ss = b.studentIds !== undefined ? cleanIds(b.studentIds, '学生', { max: 200 }) : null;
  if (qs) {
    // 已在测试里、后来被停用的题允许保留；新加的题必须可用
    const have = db.prepare('SELECT question_id FROM bq_test_items WHERE test_id = ?').all(id).map((r) => r.question_id);
    checkQuestions(qs.filter((q) => !have.includes(q)));
    for (const q of qs) if (!db.prepare('SELECT 1 FROM bq_questions WHERE id = ?').get(q)) throw httpError(422, 'INVALID_QUESTION', `题目 #${q} 不存在，请刷新后重新选择。`);
  }
  if (ss) checkStudents(ctx, ss.filter((s) => !db.prepare('SELECT 1 FROM bq_test_students WHERE test_id = ? AND student_id = ?').get(id, s)));
  transaction(() => {
    db.prepare('UPDATE bq_tests SET name = ?, note = ?, time_limit_minutes = ?, updated_at = ? WHERE id = ?').run(name, note, time, now(), id);
    setLinks(id, qs, ss);
  });
  audit(ctx.account.username, 'bank_test_update', name, `#${id}`);
  sendJson(res, 200, { test: view(mine(ctx, id), true) });
}

function remove(res, ctx, id) {
  const t = mine(ctx, id);
  db.prepare('DELETE FROM bq_tests WHERE id = ?').run(id);
  audit(ctx.account.username, 'bank_test_delete', t.name, `#${id}`);
  sendJson(res, 200, { ok: true });
}

module.exports = async function handle(req, res, pathname, ctx) {
  const M = req.method;
  let m;
  if (pathname === '/api/supervisor/bank/tests' && M === 'GET') return list(res, ctx);
  if (pathname === '/api/supervisor/bank/tests' && M === 'POST') return create(req, res, ctx);
  if ((m = /^\/api\/supervisor\/bank\/tests\/(\d+)$/.exec(pathname))) {
    const id = Number(m[1]);
    if (M === 'GET') return detail(res, ctx, id);
    if (M === 'PATCH') return update(req, res, ctx, id);
    if (M === 'DELETE') return remove(res, ctx, id);
  }
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
};
