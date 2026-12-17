'use strict';
// 家长/老师端：题库里选一道题 → 上传考生回答（文字或 PDF）→ AI 评分并指出薄弱知识点（试验用，结果不保存）
const { db, audit } = require('./db');
const config = require('./config');
const files = require('./files');
const ai = require('./ai');
const bank = require('./bank');
const grading = require('./bank-grading');
const { httpError, readJson, sendJson } = require('./http');

const LIMIT_PER_HOUR = 30;              // 每个账号每小时最多评 30 次（每次都要花 AI 费用）
const hits = new Map();
function rateLimit(accountId) {
  const t = Date.now(), list = (hits.get(accountId) || []).filter((x) => t - x < 3600000);
  if (list.length >= LIMIT_PER_HOUR) throw httpError(429, 'RATE_LIMITED', `评分次数太多了（每小时最多 ${LIMIT_PER_HOUR} 次），请稍后再试。`);
  list.push(t); hits.set(accountId, list);
}

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, failed = false;
    req.on('data', (c) => { if (failed) return; size += c.length; if (size > max) { failed = true; req.resume(); return reject(httpError(413, 'FILE_TOO_LARGE', `PDF 不能超过 ${Math.round(max / 1048576)}MB。`)); } chunks.push(c); });
    req.on('error', () => { if (!failed) { failed = true; reject(httpError(400, 'UPLOAD_FAILED', '上传中断，请重试。')); } });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
  });
}

const bankRow = (id) => { const b = Number.isInteger(id) ? db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(id) : null; if (!b) throw httpError(404, 'NOT_FOUND', '没有这个题库。'); return b; };
const usable = (id) => { const q = Number.isInteger(id) ? db.prepare("SELECT * FROM bq_questions WHERE id = ? AND enabled = 1 AND status = 'done'").get(id) : null; if (!q) throw httpError(404, 'NOT_FOUND', '没有这道题。'); return q; };

function listBanks(res) {
  const rows = db.prepare("SELECT b.*, (SELECT COUNT(*) FROM bq_questions q WHERE q.bank_id = b.id AND q.enabled = 1 AND q.status = 'done') AS n FROM bq_banks b ORDER BY b.name COLLATE NOCASE").all();
  sendJson(res, 200, { banks: rows.map((b) => ({ id: b.id, name: b.name, subject: b.subject, count: b.n, tags: bank.parseArr(b.tags) })) });
}

function listQuestions(res, bankId, url) {
  bankRow(bankId);
  const q = url.searchParams, where = ["bank_id = ?", "enabled = 1", "status = 'done'"], args = [bankId];
  const year = q.get('year'); if (year) { where.push('year = ?'); args.push(Number(year) || -1); }
  const type = q.get('type'); if (type) { if (!['mcq', 'frq'].includes(type)) throw httpError(422, 'INVALID_TYPE', '类型不正确。'); where.push('qtype = ?'); args.push(type); }
  const tag = (q.get('tag') || '').trim();
  if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(bq_questions.tags) WHERE json_each.value = ? COLLATE NOCASE)'); args.push(tag); }
  const limit = Math.min(Math.max(Number(q.get('limit')) || 50, 1), 100), offset = Math.max(Number(q.get('offset')) || 0, 0);
  const sql = where.join(' AND ');
  const rows = db.prepare(`SELECT * FROM bq_questions WHERE ${sql} ORDER BY year DESC, CAST(number AS INTEGER), number, id LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM bq_questions WHERE ${sql}`).get(...args).n;
  const years = db.prepare("SELECT DISTINCT year FROM bq_questions WHERE bank_id = ? AND enabled = 1 AND status = 'done' AND year IS NOT NULL ORDER BY year DESC").all(bankId).map((r) => r.year);
  sendJson(res, 200, {
    total, years,
    questions: rows.map((r) => { const v = bank.questionView(r); return { id: v.id, year: v.year, number: v.number, type: v.type, tags: v.tags, partCount: v.partCount, maxScore: v.maxScore, hasRubric: !!(v.rubricFileId && v.type === 'frq') || v.extraRubricFileIds.length > 0, answersKnown: v.type === 'mcq' ? v.answers.every((a) => a) : null, questionFileIds: [v.questionFileId, ...v.extraQuestionFileIds], rubricFileIds: v.type === 'frq' ? [v.rubricFileId, ...v.extraRubricFileIds].filter(Boolean) : [] }; })
  });
}

function sendFile(req, res, fileId) {
  const f = Number.isInteger(fileId) ? db.prepare('SELECT * FROM files WHERE id = ?').get(fileId) : null;
  const ok = f && db.prepare(`SELECT 1 FROM bq_questions q WHERE q.enabled = 1 AND q.status = 'done' AND (q.question_file_id = ? OR (q.rubric_file_id = ? AND q.qtype = 'frq'))
    UNION ALL SELECT 1 FROM bq_question_files bf JOIN bq_questions q ON q.id = bf.question_id WHERE bf.file_id = ? AND q.enabled = 1 AND q.status = 'done' AND (bf.kind = 'question' OR q.qtype = 'frq') LIMIT 1`).get(fileId, fileId, fileId);
  if (!ok) throw httpError(404, 'NOT_FOUND', '没有找到这个文件。');
  files.sendPdf(req, res, f);
}

async function gradeTest(req, res, ctx, url) {
  const qid = Number(url.searchParams.get('question'));
  const q = usable(qid);
  const b = bankRow(q.bank_id);
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  let answerText = '', answerPdf = null;
  if (type === 'application/pdf') {
    if (q.qtype === 'mcq') throw httpError(422, 'TEXT_ONLY', '选择题请直接输入选项文字。');
    answerPdf = await readRaw(req, config.maxUploadBytes);
    if (!answerPdf.length || answerPdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw httpError(422, 'NOT_PDF', '这不是有效的 PDF 文件。');
  } else {
    const body = await readJson(req);
    answerText = typeof body.text === 'string' ? body.text.trim() : '';
    if (Array.from(answerText).length > 20000) throw httpError(422, 'TEXT_TOO_LONG', '回答太长了（最多 20000 个字）。');
    if (!answerText) throw httpError(422, 'EMPTY', q.qtype === 'mcq' ? '请输入考生选的选项。' : '请输入考生的回答，或上传 PDF。');
  }
  rateLimit(ctx.account.id);
  try {
    const result = await grading.grade({ question: q, bankRow: b, answerText, answerPdf });
    audit(ctx.account.username, 'bank_grade_test', b.name, `#${q.id}`);
    sendJson(res, 200, { result: Object.assign({ questionId: q.id }, result) });
  } catch (e) {
    if (e instanceof ai.AiError) throw httpError(e.code === 'AI_NOT_CONFIGURED' || e.code === 'BUSY' ? 409 : 502, e.code, e.message);
    if (e && e.status && e.code) throw httpError(e.status, e.code, e.message);
    throw e;
  }
}

module.exports = async function handle(req, res, pathname, ctx) {
  const url = new URL(req.url, 'http://localhost');
  const M = req.method;
  let m;
  if (pathname === '/api/supervisor/bank/tests' || pathname.startsWith('/api/supervisor/bank/tests/')) return require('./routes-supervisor-banktests')(req, res, pathname, ctx);
  if (pathname === '/api/supervisor/bank/banks' && M === 'GET') return listBanks(res);
  if ((m = /^\/api\/supervisor\/bank\/banks\/(\d+)\/questions$/.exec(pathname)) && M === 'GET') return listQuestions(res, Number(m[1]), url);
  if ((m = /^\/api\/supervisor\/bank\/files\/(\d+)$/.exec(pathname)) && (M === 'GET' || M === 'HEAD')) return sendFile(req, res, Number(m[1]));
  if (pathname === '/api/supervisor/bank/grade-test' && M === 'POST') return gradeTest(req, res, ctx, url);
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
};
