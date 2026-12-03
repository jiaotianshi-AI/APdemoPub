'use strict';
// 学生的每日一题接口（/api/student/daily*）：今天的题、保存草稿、上传手写 PDF、提交、过往记录、受控的 PDF 访问。
// 学生看不到判分标准，除非督导者放开；学生不能改题目和评分。
const { db } = require('./db');
const { httpError, readJson, sendJson } = require('./http');
const files = require('./files');
const tzs = require('./timezones');
const daily = require('./daily');

const ANSWER_MAX = 20000;

function me(ctx) { return db.prepare('SELECT * FROM accounts WHERE id = ?').get(ctx.account.id); }
function ownAssignment(ctx, idText) {
  const id = Number(idText);
  const a = Number.isInteger(id) ? db.prepare('SELECT * FROM dq_assignments WHERE id = ? AND student_id = ?').get(id, ctx.account.id) : null;
  if (!a) throw httpError(404, 'NOT_FOUND', '没有找到这道题。');
  return a;
}
function fileInfo(id) {
  if (!id) return null;
  const f = db.prepare('SELECT id, original_name, size FROM files WHERE id = ?').get(id);
  return f ? { id: f.id, name: f.original_name, size: f.size, url: `/api/student/daily/files/${f.id}` } : null;
}

function view(a) {
  const q = db.prepare('SELECT * FROM dq_questions WHERE id = ?').get(a.question_id);
  const graded = a.status === 'graded';
  const done = a.status !== 'open';
  return {
    id: a.id, day: a.assigned_day, status: a.status, title: q.title, unit: q.unit,
    tags: done ? daily.parseTags(q.tags) : [],           // 做完之后才显示考察的知识点
    difficulty: q.difficulty,
    question: fileInfo(q.question_file_id),
    answerText: a.answer_text, answerFile: fileInfo(a.answer_file_id),
    submittedAt: a.submitted_at,
    score: graded ? a.score : null,
    scoreBy: graded ? a.score_by : '',
    feedback: graded ? a.ai_feedback : '',
    comment: graded ? a.comment : '',
    rubric: a.rubric_released && done ? fileInfo(q.rubric_file_id) : null,
    waiting: a.status === 'submitted' // 已提交，等待评分
  };
}
function brief(a) {
  const q = db.prepare('SELECT title, unit FROM dq_questions WHERE id = ?').get(a.question_id);
  return { id: a.id, day: a.assigned_day, status: a.status, title: q.title, unit: q.unit, score: a.status === 'graded' ? a.score : null };
}

function today(res, ctx) {
  const stu = me(ctx);
  const st = daily.ensure(stu);
  const hist = db.prepare("SELECT * FROM dq_assignments WHERE student_id = ? AND status != 'open' ORDER BY assigned_day DESC, id DESC LIMIT 300").all(stu.id);
  const weekFrom = daily.addDays(st.day, -6);
  const week = hist.filter((a) => a.assigned_day >= weekFrom);
  const scored = week.filter((a) => a.status === 'graded' && a.score);
  // 累计：已完成（已提交）的题数，和已评分题目的平均分（保留一位小数）
  const tot = db.prepare("SELECT COUNT(*) AS n FROM dq_assignments WHERE student_id = ? AND status != 'open'").get(stu.id).n;
  const avg = db.prepare("SELECT AVG(score) AS a FROM dq_assignments WHERE student_id = ? AND status = 'graded' AND score IS NOT NULL").get(stu.id).a;
  sendJson(res, 200, {
    day: st.day, state: st.state, time: st.time || null, startDate: st.startDate || null,
    timezone: stu.timezone, tzLabel: tzs.label(stu.timezone), serverNow: new Date().toISOString(),
    current: st.assignment ? view(st.assignment) : null,
    history: hist.map(brief),
    total: { count: tot, average: avg === null ? null : Math.round(avg * 10) / 10 },
    week: { count: week.length, scored: scored.length, average: scored.length ? Math.round(scored.reduce((s, a) => s + a.score, 0) / scored.length * 10) / 10 : null }
  });
}

function detail(res, ctx, idText) { sendJson(res, 200, { assignment: view(ownAssignment(ctx, idText)) }); }

function openOnly(a) { if (a.status !== 'open') throw httpError(409, 'ALREADY_SUBMITTED', '这道题已经提交了。'); }

async function saveAnswer(req, res, ctx, idText) {
  const a = ownAssignment(ctx, idText);
  const body = await readJson(req);
  openOnly(a);
  if (typeof body.text !== 'string') throw httpError(422, 'INVALID_ANSWER', '答案必须是文字。');
  const text = body.text.replace(/\u0000/g, '');
  if ([...text].length > ANSWER_MAX) throw httpError(422, 'ANSWER_TOO_LONG', `答案不能超过 ${ANSWER_MAX} 个字符。`);
  db.prepare('UPDATE dq_assignments SET answer_text = ? WHERE id = ?').run(text, a.id);
  sendJson(res, 200, { ok: true, savedAt: new Date().toISOString() });
}

async function uploadAnswerFile(req, res, ctx, idText) {
  const a = ownAssignment(ctx, idText);
  openOnly(a);
  const f = await files.saveUpload(req, ctx.account.id);
  const old = a.answer_file_id;
  db.prepare('UPDATE dq_assignments SET answer_file_id = ? WHERE id = ? AND status = ?').run(f.id, a.id, 'open');
  if (old) files.deleteIfUnreferenced([old]);
  detail(res, ctx, a.id);
}
function removeAnswerFile(res, ctx, idText) {
  const a = ownAssignment(ctx, idText);
  openOnly(a);
  const old = a.answer_file_id;
  db.prepare('UPDATE dq_assignments SET answer_file_id = NULL WHERE id = ?').run(a.id);
  if (old) files.deleteIfUnreferenced([old]);
  detail(res, ctx, a.id);
}

async function submit(req, res, ctx, idText) {
  const a = ownAssignment(ctx, idText);
  const body = await readJson(req);
  if (a.status !== 'open') return detail(res, ctx, a.id); // 重复提交没有影响
  let text = a.answer_text;
  if (typeof body.text === 'string') {
    text = body.text.replace(/\u0000/g, '');
    if ([...text].length > ANSWER_MAX) throw httpError(422, 'ANSWER_TOO_LONG', `答案不能超过 ${ANSWER_MAX} 个字符。`);
  }
  if (!text.trim() && !a.answer_file_id) throw httpError(422, 'EMPTY_ANSWER', '请先写下你的答案，或上传手写答案的 PDF。');
  db.prepare("UPDATE dq_assignments SET answer_text = ?, status = 'submitted', submitted_at = ? WHERE id = ? AND status = 'open'").run(text, new Date().toISOString(), a.id);
  daily.aiGrade(a.id).catch((e) => console.error('[error] daily aiGrade', e && e.message)); // 后台评分：不让学生等
  detail(res, ctx, a.id);
}

// 学生能打开的 PDF：自己这道题的题目、自己上传的答案；判分标准要督导者放开后才能看
function downloadFile(req, res, ctx, idText) {
  const id = Number(idText);
  const f = Number.isInteger(id) ? db.prepare('SELECT * FROM files WHERE id = ?').get(id) : null;
  let ok = false;
  if (f) {
    ok = !!db.prepare(`SELECT 1 FROM dq_assignments a JOIN dq_questions q ON q.id = a.question_id WHERE a.student_id = ?
      AND (q.question_file_id = ? OR a.answer_file_id = ? OR (q.rubric_file_id = ? AND a.rubric_released = 1 AND a.status != 'open'))`).get(ctx.account.id, f.id, f.id, f.id);
  }
  if (!ok) throw httpError(404, 'NOT_FOUND', '没有找到这个文件。');
  files.sendPdf(req, res, f);
}

module.exports = async function dailyStudentApi(req, res, pathname, ctx) {
  let m;
  if (pathname === '/api/student/daily' && req.method === 'GET') return today(res, ctx);
  if ((m = /^\/api\/student\/daily\/files\/([^/]+)$/.exec(pathname)) && ['GET', 'HEAD'].includes(req.method)) return downloadFile(req, res, ctx, m[1]);
  if ((m = /^\/api\/student\/daily\/([^/]+)$/.exec(pathname)) && req.method === 'GET') return detail(res, ctx, m[1]);
  if ((m = /^\/api\/student\/daily\/([^/]+)\/answer$/.exec(pathname)) && req.method === 'PUT') return saveAnswer(req, res, ctx, m[1]);
  if ((m = /^\/api\/student\/daily\/([^/]+)\/answer-file$/.exec(pathname))) {
    if (req.method === 'POST') return uploadAnswerFile(req, res, ctx, m[1]);
    if (req.method === 'DELETE') return removeAnswerFile(res, ctx, m[1]);
  }
  if ((m = /^\/api\/student\/daily\/([^/]+)\/submit$/.exec(pathname)) && req.method === 'POST') return submit(req, res, ctx, m[1]);
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
};
