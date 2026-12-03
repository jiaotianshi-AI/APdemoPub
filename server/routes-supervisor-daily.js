'use strict';
// 督导者管理 AP 学生的“每日一题”：出题日程和范围、题库（题目 PDF + 判分标准 PDF + Unit/知识点）、查看作答、评分、请求 AI 评分。
// 只能管理已关联、且属于 AP 板块的学生。
const { db, audit } = require('./db');
const { httpError, readJson, sendJson } = require('./http');
const files = require('./files');
const tzs = require('./timezones');
const subjects = require('./subjects');
const daily = require('./daily');
const analysis = require('./daily-analysis');
const ai = require('./ai');

const MAX_QUESTIONS = 500;
const TITLE_MAX = 120, TAG_MAX = 40, TAGS_MAX = 8, COMMENT_MAX = 2000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function requireStudent(ctx, idText) {
  const id = Number(idText);
  const stu = Number.isInteger(id) ? db.prepare("SELECT * FROM accounts WHERE id = ? AND type = 'student'").get(id) : null;
  if (!stu || !db.prepare('SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?').get(ctx.account.id, stu.id)) throw httpError(404, 'NOT_FOUND', '没有找到这个学生。');
  if (subjects.directionOf(stu) !== 'apdemo') throw httpError(422, 'NOT_AP', '这位学生不属于 AP 自学板块。');
  return stu;
}
function requireQuestion(ctx, idText) {
  const id = Number(idText);
  const q = Number.isInteger(id) ? db.prepare('SELECT * FROM dq_questions WHERE id = ?').get(id) : null;
  if (!q) throw httpError(404, 'NOT_FOUND', '没有找到这道题。');
  requireStudent(ctx, q.student_id);
  return q;
}
function requireAssignment(ctx, idText) {
  const id = Number(idText);
  const a = Number.isInteger(id) ? db.prepare('SELECT * FROM dq_assignments WHERE id = ?').get(id) : null;
  if (!a) throw httpError(404, 'NOT_FOUND', '没有找到这条记录。');
  requireStudent(ctx, a.student_id);
  return a;
}
function todayIn(tz) { return daily.localParts(tz, new Date()).day; }

function fileInfo(id) {
  if (!id) return null;
  const f = db.prepare('SELECT id, original_name, size FROM files WHERE id = ?').get(id);
  return f ? { id: f.id, name: f.original_name, size: f.size, url: `/api/supervisor/daily/files/${f.id}` } : null;
}
function questionView(q) {
  const used = db.prepare('SELECT assigned_day FROM dq_assignments WHERE question_id = ?').get(q.id);
  return { id: q.id, title: q.title, unit: q.unit, tags: daily.parseTags(q.tags), difficulty: q.difficulty, enabled: !!q.enabled,
    used: !!used, usedDay: used ? used.assigned_day : null, question: fileInfo(q.question_file_id), rubric: fileInfo(q.rubric_file_id), createdAt: q.created_at };
}
function briefAssignment(a) {
  const q = db.prepare('SELECT title, unit FROM dq_questions WHERE id = ?').get(a.question_id);
  return { id: a.id, day: a.assigned_day, status: a.status, title: q.title, unit: q.unit, score: a.score, scoreBy: a.score_by, aiScore: a.ai_score, aiError: a.ai_error, submittedAt: a.submitted_at };
}
function assignmentView(a) {
  const q = db.prepare('SELECT * FROM dq_questions WHERE id = ?').get(a.question_id);
  return Object.assign(briefAssignment(a), {
    tags: daily.parseTags(q.tags), difficulty: q.difficulty, question: fileInfo(q.question_file_id), rubric: fileInfo(q.rubric_file_id),
    answerText: a.answer_text, answerFile: fileInfo(a.answer_file_id), aiFeedback: a.ai_feedback, aiModel: a.ai_model, aiTries: a.ai_tries, maxAiTries: daily.MAX_AI_TRIES,
    comment: a.comment, rubricReleased: !!a.rubric_released, aiConfigured: !!daily.aiConfig()
  });
}
function toReview(studentId) { return db.prepare("SELECT COUNT(*) AS n FROM dq_assignments WHERE student_id = ? AND status = 'submitted'").get(studentId).n; }

function view(res, stu) {
  const sett = daily.settingsOf(stu.id);
  const qs = db.prepare('SELECT * FROM dq_questions WHERE student_id = ? ORDER BY id DESC').all(stu.id);
  const asg = db.prepare('SELECT * FROM dq_assignments WHERE student_id = ? ORDER BY assigned_day DESC, id DESC LIMIT 200').all(stu.id);
  const inScope = sett ? daily.candidates(stu.id, sett).length : db.prepare('SELECT COUNT(*) AS n FROM dq_questions q WHERE q.student_id = ? AND q.enabled = 1 AND NOT EXISTS (SELECT 1 FROM dq_assignments a WHERE a.question_id = q.id)').get(stu.id).n;
  sendJson(res, 200, {
    student: { id: stu.id, username: stu.username, timezone: stu.timezone, tzLabel: tzs.label(stu.timezone) },
    settings: sett ? { configured: true, time: sett.time_of_day, days: sett.days, paused: !!sett.paused, units: daily.parseUnits(sett.units), startDate: sett.start_date } : { configured: false, time: '', days: 127, paused: false, units: [], startDate: null },
    questions: qs.map(questionView),
    remaining: inScope,   // 范围内还没推过的题数
    low: inScope < 3,
    assignments: asg.map(briefAssignment),
    toReview: toReview(stu.id),
    aiConfigured: !!daily.aiConfig()
  });
}

async function saveSettings(req, res, ctx, idText) {
  const stu = requireStudent(ctx, idText);
  const body = await readJson(req);
  if (typeof body.time !== 'string' || !TIME_RE.test(body.time)) throw httpError(422, 'INVALID_TIME', '请选择每天推题的时间（例如 16:30）。');
  if (!Number.isInteger(body.days) || body.days < 1 || body.days > 127) throw httpError(422, 'INVALID_DAYS', '请至少选择一周中的一天。');
  if (typeof body.paused !== 'boolean') throw httpError(422, 'INVALID_PAUSED', '“暂停”必须是是或否。');
  if (!Array.isArray(body.units) || !body.units.every((n) => Number.isInteger(n) && n >= 1 && n <= 8)) throw httpError(422, 'INVALID_UNITS', 'Unit 必须是 1–8。');
  const units = [...new Set(body.units)].sort((a, b) => a - b).join(',');
  const old = daily.settingsOf(stu.id);
  db.prepare(`INSERT INTO dq_settings (student_id, time_of_day, days, paused, units, start_date, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(student_id) DO UPDATE SET time_of_day = excluded.time_of_day, days = excluded.days, paused = excluded.paused, units = excluded.units, updated_at = excluded.updated_at`)
    .run(stu.id, body.time, body.days, body.paused ? 1 : 0, units, old ? old.start_date : todayIn(stu.timezone), new Date().toISOString());
  audit(ctx.account.username, 'save_daily_settings', stu.username, `${body.time} days=${body.days}${body.paused ? ' paused' : ''} units=${units || 'all'}`);
  view(res, stu);
}

function cleanQuestionFields(body, partial) {
  const out = {};
  if (!partial || body.title !== undefined) {
    if (typeof body.title !== 'string') throw httpError(422, 'INVALID_TITLE', '请填写题目名称。');
    const t = body.title.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t) throw httpError(422, 'INVALID_TITLE', '请填写题目名称。');
    if ([...t].length > TITLE_MAX) throw httpError(422, 'INVALID_TITLE', `题目名称不能超过 ${TITLE_MAX} 个字符。`);
    out.title = t;
  }
  if (!partial || body.unit !== undefined) {
    if (body.unit !== null && !(Number.isInteger(body.unit) && body.unit >= 1 && body.unit <= 8)) throw httpError(422, 'INVALID_UNIT', 'Unit 必须是 1–8。');
    out.unit = body.unit === undefined ? null : body.unit;
  }
  if (!partial || body.tags !== undefined) {
    if (!Array.isArray(body.tags)) throw httpError(422, 'INVALID_TAGS', '知识点标签格式不正确。');
    const tags = [];
    for (const raw of body.tags) {
      if (typeof raw !== 'string') throw httpError(422, 'INVALID_TAGS', '知识点标签格式不正确。');
      const t = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      if ([...t].length > TAG_MAX) throw httpError(422, 'INVALID_TAGS', `每个知识点标签不能超过 ${TAG_MAX} 个字符。`);
      if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
    }
    if (tags.length > TAGS_MAX) throw httpError(422, 'INVALID_TAGS', `知识点标签最多 ${TAGS_MAX} 个。`);
    out.tags = JSON.stringify(tags);
  }
  if (!partial || body.difficulty !== undefined) {
    const d = body.difficulty === undefined ? 2 : body.difficulty;
    if (![1, 2, 3].includes(d)) throw httpError(422, 'INVALID_DIFFICULTY', '难度必须是 1、2 或 3。');
    out.difficulty = d;
  }
  return out;
}
function ownFile(ctx, id, what) {
  const f = Number.isInteger(id) ? db.prepare('SELECT * FROM files WHERE id = ?').get(id) : null;
  if (!f || f.uploaded_by !== ctx.account.id) throw httpError(422, 'INVALID_FILE', `请先上传${what}。`);
  return f;
}

async function addQuestion(req, res, ctx, idText) {
  const stu = requireStudent(ctx, idText);
  const body = await readJson(req);
  const f = cleanQuestionFields(body, false);
  const qf = ownFile(ctx, body.questionFileId, '题目 PDF');
  const rf = ownFile(ctx, body.rubricFileId, '判分标准 PDF');
  if (qf.id === rf.id) throw httpError(422, 'SAME_FILE', '题目和判分标准不能是同一个文件。');
  if (db.prepare('SELECT COUNT(*) AS n FROM dq_questions WHERE student_id = ?').get(stu.id).n >= MAX_QUESTIONS) throw httpError(422, 'TOO_MANY', `题库最多 ${MAX_QUESTIONS} 道题。`);
  db.prepare('INSERT INTO dq_questions (student_id, title, unit, tags, difficulty, question_file_id, rubric_file_id, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
    .run(stu.id, f.title, f.unit, f.tags, f.difficulty, qf.id, rf.id, new Date().toISOString());
  audit(ctx.account.username, 'add_daily_question', stu.username, f.title);
  view(res, stu);
}

async function updateQuestion(req, res, ctx, idText) {
  const q = requireQuestion(ctx, idText);
  const body = await readJson(req);
  const f = cleanQuestionFields(body, true);
  if (body.enabled !== undefined) { if (typeof body.enabled !== 'boolean') throw httpError(422, 'INVALID_ENABLED', '“启用”必须是是或否。'); f.enabled = body.enabled ? 1 : 0; }
  const keys = Object.keys(f);
  if (keys.length) db.prepare(`UPDATE dq_questions SET ${keys.map((k) => k + ' = ?').join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), q.id);
  view(res, requireStudent(ctx, q.student_id));
}

function deleteQuestion(res, ctx, idText) {
  const q = requireQuestion(ctx, idText);
  if (db.prepare('SELECT 1 FROM dq_assignments WHERE question_id = ?').get(q.id)) throw httpError(409, 'QUESTION_USED', '这道题已经推给学生了，不能删除（可以停用）。');
  db.prepare('DELETE FROM dq_questions WHERE id = ?').run(q.id);
  files.deleteIfUnreferenced([q.question_file_id, q.rubric_file_id]);
  audit(ctx.account.username, 'delete_daily_question', String(q.id), q.title);
  view(res, requireStudent(ctx, q.student_id));
}

function assignmentDetail(res, ctx, idText) { sendJson(res, 200, { assignment: assignmentView(requireAssignment(ctx, idText)) }); }

async function gradeAssignment(req, res, ctx, idText) {
  const a = requireAssignment(ctx, idText);
  const body = await readJson(req);
  if (a.status === 'open') throw httpError(409, 'NOT_SUBMITTED', '学生还没有提交这道题。');
  if (body.score !== null && !(Number.isInteger(body.score) && body.score >= 1 && body.score <= 5)) throw httpError(422, 'INVALID_SCORE', '评分必须是 1–5 的整数。');
  const comment = typeof body.comment === 'string' ? body.comment.replace(/\u0000/g, '').trim() : '';
  if ([...comment].length > COMMENT_MAX) throw httpError(422, 'COMMENT_TOO_LONG', `评语不能超过 ${COMMENT_MAX} 个字。`);
  if (typeof body.rubricReleased !== 'boolean') throw httpError(422, 'INVALID_RELEASE', '“给学生看判分标准”必须是是或否。');
  const now = new Date().toISOString();
  if (body.score === null) {
    // 清除督导者的评分：有 AI 评分就退回 AI 的，没有就回到“待评分”
    if (a.ai_score) db.prepare("UPDATE dq_assignments SET score = ai_score, score_by = 'ai', status = 'graded', graded_at = ?, comment = ?, rubric_released = ? WHERE id = ?").run(now, comment, body.rubricReleased ? 1 : 0, a.id);
    else db.prepare("UPDATE dq_assignments SET score = NULL, score_by = '', status = 'submitted', graded_at = NULL, comment = ?, rubric_released = ? WHERE id = ?").run(comment, body.rubricReleased ? 1 : 0, a.id);
  } else {
    db.prepare("UPDATE dq_assignments SET score = ?, score_by = 'supervisor', status = 'graded', graded_at = ?, comment = ?, rubric_released = ? WHERE id = ?").run(body.score, now, comment, body.rubricReleased ? 1 : 0, a.id);
  }
  audit(ctx.account.username, 'grade_daily', String(a.id), String(body.score));
  assignmentDetail(res, ctx, a.id);
}

async function requestAi(req, res, ctx, idText) {
  const a = requireAssignment(ctx, idText);
  await readJson(req);
  if (a.status === 'open') throw httpError(409, 'NOT_SUBMITTED', '学生还没有提交这道题。');
  const r = await daily.aiGrade(a.id);
  if (!r.ok) {
    const code = r.code || 'AI_ERROR';
    throw httpError(code === 'AI_NOT_CONFIGURED' ? 409 : 502, code, r.message);
  }
  assignmentDetail(res, ctx, a.id);
}

/* ---------- 第二步：学习分析 ---------- */
function analysisView(res, stu) {
  const m = analysis.mastery(stu.id);
  const rep = analysis.latestReport(stu.id);
  sendJson(res, 200, {
    student: { id: stu.id, username: stu.username },
    graded: m.graded, average: m.average, units: m.units, tags: m.tags,
    knownTags: [...analysis.knownTags(stu.id).values()].sort((a, b) => a.localeCompare(b)),
    focus: analysis.getFocus(stu.id), focusMax: analysis.FOCUS_MAX,
    report: rep, reportStale: !!rep && rep.gradedCount !== m.graded,
    minForReport: analysis.MIN_FOR_REPORT, minForLevel: analysis.MIN_FOR_LEVEL,
    aiConfigured: !!daily.aiConfig()
  });
}
async function saveFocus(req, res, ctx, idText) {
  const stu = requireStudent(ctx, idText);
  const body = await readJson(req);
  if (!Array.isArray(body.tags) || !body.tags.every((t) => typeof t === 'string')) throw httpError(422, 'INVALID_TAGS', '重点知识点格式不正确。');
  if (body.tags.length > analysis.FOCUS_MAX) throw httpError(422, 'TOO_MANY', `重点知识点最多 ${analysis.FOCUS_MAX} 个。`);
  try { analysis.setFocus(stu.id, body.tags); } catch (e) {
    if (e.message === 'UNKNOWN_TAG') throw httpError(422, 'UNKNOWN_TAG', '“' + String(e.tag).slice(0, 40) + '”不是这位学生题库里的知识点。');
    throw e;
  }
  audit(ctx.account.username, 'save_daily_focus', stu.username, analysis.getFocus(stu.id).join(',').slice(0, 200));
  analysisView(res, stu);
}
async function makeReport(req, res, ctx, idText) {
  const stu = requireStudent(ctx, idText);
  await readJson(req);
  try { await analysis.generateReport(stu.id); } catch (e) {
    if (e && e.code === 'TOO_FEW') throw httpError(422, 'TOO_FEW', `至少要有 ${analysis.MIN_FOR_REPORT} 道已评分的题，才能生成分析报告。`);
    if (e instanceof ai.AiError) throw httpError(e.code === 'AI_NOT_CONFIGURED' || e.code === 'BUSY' ? 409 : 502, e.code, e.message);
    throw httpError(502, 'AI_ERROR', 'AI 分析出错了，请稍后再试。');
  }
  audit(ctx.account.username, 'daily_report', stu.username, '');
  analysisView(res, stu);
}

function downloadFile(req, res, ctx, idText) {
  const id = Number(idText);
  const f = Number.isInteger(id) ? db.prepare('SELECT * FROM files WHERE id = ?').get(id) : null;
  let ok = false;
  if (f) {
    const owners = db.prepare('SELECT student_id FROM dq_questions WHERE question_file_id = ? OR rubric_file_id = ? UNION SELECT student_id FROM dq_assignments WHERE answer_file_id = ?').all(f.id, f.id, f.id);
    ok = owners.length ? owners.some((o) => db.prepare('SELECT 1 FROM supervisor_students WHERE supervisor_id = ? AND student_id = ?').get(ctx.account.id, o.student_id)) : f.uploaded_by === ctx.account.id;
  }
  if (!ok) throw httpError(404, 'NOT_FOUND', '没有找到这个文件。');
  files.sendPdf(req, res, f);
}

module.exports = {
  toReview,
  handle(req, res, pathname, ctx) {
    let m;
    if ((m = /^\/api\/supervisor\/daily\/students\/([^/]+)$/.exec(pathname)) && req.method === 'GET') return view(res, requireStudent(ctx, m[1]));
    if ((m = /^\/api\/supervisor\/daily\/students\/([^/]+)\/analysis$/.exec(pathname)) && req.method === 'GET') return analysisView(res, requireStudent(ctx, m[1]));
    if ((m = /^\/api\/supervisor\/daily\/students\/([^/]+)\/focus$/.exec(pathname)) && req.method === 'PUT') return saveFocus(req, res, ctx, m[1]);
    if ((m = /^\/api\/supervisor\/daily\/students\/([^/]+)\/report$/.exec(pathname)) && req.method === 'POST') return makeReport(req, res, ctx, m[1]);
    if ((m = /^\/api\/supervisor\/daily\/students\/([^/]+)\/settings$/.exec(pathname)) && req.method === 'PUT') return saveSettings(req, res, ctx, m[1]);
    if ((m = /^\/api\/supervisor\/daily\/students\/([^/]+)\/questions$/.exec(pathname)) && req.method === 'POST') return addQuestion(req, res, ctx, m[1]);
    if ((m = /^\/api\/supervisor\/daily\/questions\/([^/]+)$/.exec(pathname))) {
      if (req.method === 'PATCH') return updateQuestion(req, res, ctx, m[1]);
      if (req.method === 'DELETE') return deleteQuestion(res, ctx, m[1]);
    }
    if ((m = /^\/api\/supervisor\/daily\/assignments\/([^/]+)$/.exec(pathname)) && req.method === 'GET') return assignmentDetail(res, ctx, m[1]);
    if ((m = /^\/api\/supervisor\/daily\/assignments\/([^/]+)\/grade$/.exec(pathname)) && req.method === 'PUT') return gradeAssignment(req, res, ctx, m[1]);
    if ((m = /^\/api\/supervisor\/daily\/assignments\/([^/]+)\/ai$/.exec(pathname)) && req.method === 'POST') return requestAi(req, res, ctx, m[1]);
    if ((m = /^\/api\/supervisor\/daily\/files\/([^/]+)$/.exec(pathname)) && ['GET', 'HEAD'].includes(req.method)) return downloadFile(req, res, ctx, m[1]);
    throw httpError(404, 'NOT_FOUND', '接口不存在。');
  }
};
