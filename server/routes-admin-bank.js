'use strict';
// 管理员的题库：建库、导入 zip、题目列表与修改、查看 PDF、使用记录（日志）与 CSV 导出
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, audit, transaction } = require('./db');
const config = require('./config');
const files = require('./files');
const zip = require('./zip');
const bank = require('./bank');
const draft = require('./bank-draft');
const merge = require('./bank-merge');
const exp = require('./bank-exp');
const daily = require('./daily');
const analysis = require('./bank-analysis');
const { httpError, readJson, sendJson } = require('./http');
const { dateToIso, isoToWall } = require('./timeutil');

const now = () => new Date().toISOString();
const EXPORT_MAX = 50000;

function bankRow(id) {
  const b = Number.isInteger(id) ? db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(id) : null;
  if (!b) throw httpError(404, 'NOT_FOUND', '没有这个题库。');
  return b;
}
function questionRow(id) {
  const q = Number.isInteger(id) ? db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(id) : null;
  if (!q) throw httpError(404, 'NOT_FOUND', '没有这道题。');
  return q;
}
function bankView(b) {
  const c = db.prepare(`SELECT COUNT(*) AS total, SUM(status = 'done') AS done, SUM(status = 'error') AS err, SUM(status IN ('pending','analyzing')) AS open, SUM(enabled = 1) AS enabled FROM bq_questions WHERE bank_id = ?`).get(b.id);
  const attempts = db.prepare('SELECT COUNT(*) AS n FROM bq_attempts WHERE bank_id = ?').get(b.id).n;
  return { id: b.id, name: b.name, subject: b.subject, tags: bank.parseArr(b.tags), createdAt: b.created_at, counts: { total: c.total, done: c.done || 0, error: c.err || 0, open: c.open || 0, enabled: c.enabled || 0 }, attempts };
}

function cleanBankFields(body, { partial }) {
  const out = {};
  if (!partial || 'name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || Array.from(name).length > 60) throw httpError(422, 'INVALID_NAME', '题库名称必须填写，最多 60 个字。');
    out.name = name;
  }
  if (!partial || 'subject' in body) {
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    if (Array.from(subject).length > 60) throw httpError(422, 'INVALID_SUBJECT', '科目最多 60 个字。');
    out.subject = subject;
  }
  if (!partial || 'tags' in body) {
    if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string')) throw httpError(422, 'INVALID_TAGS', '知识点词表格式不对。');
    const r = bank.cleanTagList(body.tags);
    if (r.error) throw httpError(422, 'INVALID_TAGS', r.error);
    out.tags = r.tags;
  }
  return out;
}

function listBanks(res) {
  sendJson(res, 200, { banks: db.prepare('SELECT * FROM bq_banks WHERE experiment = 0 ORDER BY name COLLATE NOCASE').all().map(bankView), defaultTags: { 'AP Biology': bank.AP_BIO_TAGS } });
}

async function createBank(req, res, ctx) {
  const f = cleanBankFields(await readJson(req), { partial: false });
  if (db.prepare('SELECT 1 FROM bq_banks WHERE name = ? COLLATE NOCASE').get(f.name)) throw httpError(409, 'NAME_TAKEN', '已经有同名的题库。');
  const id = Number(db.prepare('INSERT INTO bq_banks (name, subject, tags, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(f.name, f.subject, JSON.stringify(f.tags), ctx.account.username, now()).lastInsertRowid);
  audit(ctx.account.username, 'bank_create', f.name);
  sendJson(res, 201, { bank: bankView(bankRow(id)) });
}

async function updateBank(req, res, ctx, id) {
  const b = bankRow(id);
  const body = await readJson(req);
  if (!Object.keys(body).length || Object.keys(body).some((k) => !['name', 'subject', 'tags'].includes(k))) throw httpError(400, 'BAD_FIELDS', '只能修改名称、科目和知识点词表。');
  const f = cleanBankFields(body, { partial: true });
  if (f.name && db.prepare('SELECT 1 FROM bq_banks WHERE name = ? COLLATE NOCASE AND id != ?').get(f.name, id)) throw httpError(409, 'NAME_TAKEN', '已经有同名的题库。');
  db.prepare('UPDATE bq_banks SET name = ?, subject = ?, tags = ? WHERE id = ?').run(f.name ?? b.name, f.subject ?? b.subject, f.tags ? JSON.stringify(f.tags) : b.tags, id);
  audit(ctx.account.username, 'bank_update', b.name);
  sendJson(res, 200, { bank: bankView(bankRow(id)) });
}

// 删除前统计这个题库（或这道题）被用在哪里。有使用记录时要带 force=1 才删：答题记录会保留（显示“已删除”），但已出过的测试和练习里这些题会消失
function useCounts(where, arg) {
  const n = (sql) => db.prepare(sql).get(arg).n;
  return {
    attempts: n(`SELECT COUNT(*) AS n FROM bq_attempts WHERE ${where.attempts}`),
    tests: n(`SELECT COUNT(DISTINCT test_id) AS n FROM bq_test_items WHERE question_id IN (${where.qs})`),
    practice: n(`SELECT COUNT(*) AS n FROM pr_items WHERE question_id IN (${where.qs})`)
  };
}
function useMessage(what, c) {
  const parts = [];
  if (c.attempts) parts.push(`${c.attempts} 条学生答题记录（记录会保留，但题目显示为“已删除”）`);
  if (c.tests) parts.push(`${c.tests} 次测试里用到了它（这些测试里的这些题会消失）`);
  if (c.practice) parts.push(`${c.practice} 道每日练习题（过往练习里这些题会消失）`);
  return `${what}已被使用：${parts.join('、')}。`;
}
function deleteBank(res, ctx, id, url) {
  const b = bankRow(id);
  if (db.prepare("SELECT 1 FROM bq_jobs WHERE bank_id = ? AND status IN ('queued','extracting','organizing','analyzing')").get(id)) throw httpError(409, 'JOB_RUNNING', '这个题库还有导入或分析没有处理完，请等它完成后再删除。');
  const uc = useCounts({ attempts: 'bank_id = ?', qs: 'SELECT id FROM bq_questions WHERE bank_id = ?' }, id);
  if ((uc.attempts || uc.tests || uc.practice) && url.searchParams.get('force') !== '1') throw httpError(409, 'HAS_USE', useMessage('这个题库', uc) + '确定要删除吗？');
  const fileIds = new Set();
  for (const r of db.prepare('SELECT question_file_id, rubric_file_id FROM bq_questions WHERE bank_id = ?').all(id)) { fileIds.add(r.question_file_id); if (r.rubric_file_id) fileIds.add(r.rubric_file_id); }
  for (const r of db.prepare('SELECT file_id FROM bq_job_files WHERE job_id IN (SELECT id FROM bq_jobs WHERE bank_id = ?)').all(id)) fileIds.add(r.file_id);
  db.prepare('DELETE FROM bq_questions WHERE bank_id = ?').run(id);
  db.prepare('DELETE FROM bq_banks WHERE id = ?').run(id); // 导入任务和文件记录随之删除
  files.deleteIfUnreferenced([...fileIds]);
  audit(ctx.account.username, 'bank_delete', b.name);
  sendJson(res, 200, { ok: true });
}

/* ---------- 导入 ---------- */
function jobView(j) {
  const c = db.prepare(`SELECT COUNT(*) AS total, SUM(status = 'pending') AS pending, SUM(status = 'analyzing') AS analyzing, SUM(status = 'done') AS done, SUM(status = 'error') AS err FROM bq_questions WHERE job_id = ?`).get(j.id);
  const unmatched = db.prepare("SELECT name FROM bq_job_files WHERE job_id = ? AND role = 'unmatched' ORDER BY id LIMIT 200").all(j.id).map((r) => r.name);
  return { id: j.id, bankId: j.bank_id, status: j.status, sourceName: j.source_name, totalFiles: j.total_files, message: j.message, createdAt: j.created_at, finishedAt: j.finished_at,
    counts: { questions: c.total, pending: c.pending || 0, analyzing: c.analyzing || 0, done: c.done || 0, error: c.err || 0 }, unmatched };
}

// 接收 zip（原始请求体），先存成临时文件，检查文件头和目录，再交给后台处理
function receiveZip(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > config.maxZipBytes) return reject(httpError(413, 'FILE_TOO_LARGE', `压缩包不能超过 ${Math.round(config.maxZipBytes / 1048576)}MB。`));
    const tmp = path.join(config.uploadDir, 'upload-' + crypto.randomBytes(8).toString('hex') + '.tmp');
    const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    let size = 0, head = Buffer.alloc(0), failed = false;
    const fail = (err) => { if (failed) return; failed = true; out.destroy(); fs.unlink(tmp, () => {}); req.resume(); reject(err); };
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (head.length < 4) head = Buffer.concat([head, chunk.subarray(0, 4 - head.length)]);
      if (size > config.maxZipBytes) return fail(httpError(413, 'FILE_TOO_LARGE', `压缩包不能超过 ${Math.round(config.maxZipBytes / 1048576)}MB。`));
      if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }
    });
    req.on('error', () => fail(httpError(400, 'UPLOAD_FAILED', '上传中断，请重试。')));
    req.on('aborted', () => fail(httpError(400, 'UPLOAD_FAILED', '上传中断，请重试。')));
    req.on('end', () => {
      if (failed) return;
      out.end(() => {
        if (size === 0 || head.readUInt32LE(0) !== 0x04034b50) { fs.unlink(tmp, () => {}); return reject(httpError(422, 'NOT_ZIP', '这不是有效的 zip 文件。')); }
        resolve(tmp);
      });
    });
  });
}

async function importZip(req, res, ctx, bankId) {
  bankRow(bankId);
  const open = db.prepare("SELECT 1 FROM bq_jobs WHERE bank_id = ? AND status IN ('queued','extracting','organizing','analyzing')").get(bankId);
  if (open) throw httpError(409, 'JOB_RUNNING', '这个题库还有一次导入没有处理完，请等它完成后再导入。');
  const tmp = await receiveZip(req);
  let name = '';
  try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch (e) { name = ''; }
  name = files.cleanName(name || 'questions.zip').replace(/\.pdf$/i, '');
  try {
    const entries = zip.listEntries(tmp);
    if (!entries.some((e) => !e.isDir && /\.(pdf|zip)$/i.test(e.name))) throw new zip.ZipError('NO_PDF', '压缩包里没有找到 PDF 文件。');
  } catch (e) {
    fs.unlink(tmp, () => {});
    throw httpError(422, (e && e.code) || 'BAD_ZIP', e instanceof zip.ZipError ? e.message : '压缩包无法读取。');
  }
  const jobId = bank.createJob(bankId, tmp, name, ctx.account.username);
  sendJson(res, 202, { job: jobView(db.prepare('SELECT * FROM bq_jobs WHERE id = ?').get(jobId)) });
}

// ---- 对话导入（草稿）----
async function draftUpload(req, res, ctx, bankId) {
  bankRow(bankId);
  const tmp = await receiveZip(req);
  let name = '';
  try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch (e) { name = ''; }
  name = files.cleanName(name || 'questions.zip').replace(/\.pdf$/i, '');
  try {
    const entries = zip.listEntries(tmp);
    if (!entries.some((e) => !e.isDir && /\.(pdf|zip)$/i.test(e.name))) throw new zip.ZipError('NO_PDF', '压缩包里没有找到 PDF 文件。');
  } catch (e) {
    fs.unlink(tmp, () => {});
    throw httpError(422, (e && e.code) || 'BAD_ZIP', e instanceof zip.ZipError ? e.message : '压缩包无法读取。');
  }
  const id = bank.createJob(bankId, tmp, name, ctx.account.username, true);
  sendJson(res, 202, { draft: draft.view(db.prepare('SELECT * FROM bq_jobs WHERE id = ?').get(id)) });
}
// ---- 经验库 + 切分实验 ----
function experimentMetrics(bankId) {
  const job = db.prepare('SELECT * FROM bq_jobs WHERE bank_id = ? AND draft = 0 ORDER BY id DESC LIMIT 1').get(bankId);
  const qs = db.prepare('SELECT * FROM bq_questions WHERE bank_id = ?').all(bankId);
  const files = job ? db.prepare('SELECT role, name FROM bq_job_files WHERE job_id = ?').all(job.id) : [];
  const flagged = qs.filter((q) => bank.parseArr(q.flags).length).length;
  const byFlag = {};
  qs.forEach((q) => bank.parseArr(q.flags).forEach((f) => { byFlag[f] = (byFlag[f] || 0) + 1; }));
  const mcq = qs.filter((q) => q.qtype === 'mcq');
  return { status: job ? job.status : '', files: files.length, questions: qs.length, mcqParts: mcq.reduce((n, q) => n + (q.part_count || 1), 0), unmatched: files.filter((f) => f.role === 'unmatched').length, ignored: 0,
    analyzed: qs.filter((q) => q.status === 'done').length, failed: qs.filter((q) => q.status === 'error').length, flagged, byFlag, useExp: job ? job.use_exp !== 0 : null, jobId: job ? job.id : null, message: job ? job.message : '' };
}
function experimentRow(id) {
  const b = Number.isInteger(id) ? db.prepare('SELECT * FROM bq_banks WHERE id = ? AND experiment = 1').get(id) : null;
  if (!b) throw httpError(404, 'NOT_FOUND', '没有找到这次实验。');
  return b;
}
async function expRoutes(req, res, ctx, M, pathname) {
  if (pathname === '/api/admin/bank/experiences') {
    if (M === 'GET') return sendJson(res, 200, { experiences: exp.list() });
    if (M === 'POST') return sendJson(res, 200, { experience: exp.create(await readJson(req)) });
  }
  if (pathname === '/api/admin/bank/experiences/export' && M === 'GET') {
    const body = Buffer.from(JSON.stringify(exp.exportAll(), null, 2), 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="focusgo-experiences.json"', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    return res.end(body);
  }
  if (pathname === '/api/admin/bank/experiences/import' && M === 'POST') { const b = await readJson(req); const r = exp.importAll(b.data, !!b.replace); audit(ctx.account.username, 'bank_exp_import', String(r.total), JSON.stringify(r)); return sendJson(res, 200, r); }
  let m = /^\/api\/admin\/bank\/experiences\/(\d+)$/.exec(pathname);
  if (m) {
    if (M === 'PATCH') return sendJson(res, 200, { experience: exp.update(Number(m[1]), await readJson(req)) });
    if (M === 'DELETE') { exp.remove(Number(m[1])); return sendJson(res, 200, { ok: true }); }
  }
  if (pathname === '/api/admin/bank/experiments') {
    if (M === 'GET') return sendJson(res, 200, { experiments: db.prepare('SELECT * FROM bq_banks WHERE experiment = 1 ORDER BY id DESC LIMIT 30').all().map((b) => Object.assign({ id: b.id, name: b.name, createdAt: b.created_at }, { metrics: experimentMetrics(b.id) })) });
    if (M === 'POST') {
      if (db.prepare("SELECT 1 FROM bq_jobs j JOIN bq_banks b ON b.id = j.bank_id WHERE b.experiment = 1 AND j.status IN ('queued','extracting','organizing','analyzing')").get()) throw httpError(409, 'JOB_RUNNING', '有一次实验还没跑完，请等它完成（或先删掉它）。');
      const vocab = Number(req.headers['x-vocab-bank']);
      const vb = Number.isInteger(vocab) && vocab > 0 ? db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(vocab) : null;
      const useExp = String(req.headers['x-use-exp']) !== '0';
      const tmp = await receiveZip(req);
      let name = '';
      try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch (e) { name = ''; }
      name = files.cleanName(name || 'questions.zip').replace(/\.zip$/i, '');
      try {
        const entries = zip.listEntries(tmp);
        if (!entries.some((e) => !e.isDir && /\.(pdf|zip)$/i.test(e.name))) throw new zip.ZipError('NO_PDF', '压缩包里没有找到 PDF 文件。');
      } catch (e) { fs.unlink(tmp, () => {}); throw httpError(422, (e && e.code) || 'BAD_ZIP', e instanceof zip.ZipError ? e.message : '压缩包无法读取。'); }
      const stamp = new Date().toISOString().slice(5, 16).replace('T', ' ');
      const bid = Number(db.prepare('INSERT INTO bq_banks (name, subject, tags, created_by, created_at, experiment) VALUES (?, ?, ?, ?, ?, 1)').run(`实验 ${stamp} ${useExp ? '用经验库' : '不用经验库'} ${name}`.slice(0, 60) + ' #' + crypto.randomBytes(2).toString('hex'), vb ? vb.subject : '', vb ? vb.tags : '[]', ctx.account.username, now()).lastInsertRowid);
      bank.createJob(bid, tmp, name, ctx.account.username, false, useExp);
      return sendJson(res, 202, { experiment: { id: bid } });
    }
  }
  m = /^\/api\/admin\/bank\/experiments\/(\d+)\/diagnostics$/.exec(pathname);
  if (m && M === 'GET') { experimentRow(Number(m[1])); return diagnostics(res, ctx, Number(m[1])); }
  m = /^\/api\/admin\/bank\/experiments\/(\d+)$/.exec(pathname);
  if (m) {
    const b = experimentRow(Number(m[1]));
    if (M === 'DELETE') {
      if (db.prepare("SELECT 1 FROM bq_jobs WHERE bank_id = ? AND status IN ('queued','extracting','organizing','analyzing')").get(b.id)) throw httpError(409, 'JOB_RUNNING', '这次实验还在运行，请等它完成。');
      const ids = new Set();
      for (const r of db.prepare('SELECT question_file_id, rubric_file_id FROM bq_questions WHERE bank_id = ?').all(b.id)) { ids.add(r.question_file_id); if (r.rubric_file_id) ids.add(r.rubric_file_id); }
      for (const r of db.prepare('SELECT file_id FROM bq_job_files WHERE job_id IN (SELECT id FROM bq_jobs WHERE bank_id = ?)').all(b.id)) ids.add(r.file_id);
      db.prepare('DELETE FROM bq_questions WHERE bank_id = ?').run(b.id);
      db.prepare('DELETE FROM bq_banks WHERE id = ?').run(b.id);
      files.deleteIfUnreferenced([...ids]);
      return sendJson(res, 200, { ok: true });
    }
    if (M === 'GET') {
      const mt = experimentMetrics(b.id);
      const jobFiles = mt.jobId ? db.prepare('SELECT * FROM bq_job_files WHERE job_id = ?').all(mt.jobId) : [];
      const names = new Map(jobFiles.map((f) => [f.file_id, f.name]));
      const qs = db.prepare('SELECT * FROM bq_questions WHERE bank_id = ? ORDER BY year, CAST(number AS INTEGER), id').all(b.id).map((q) => { const v = bank.questionView(q); return { id: q.id, file: names.get(q.question_file_id) || q.source_name, year: v.year, number: v.number, type: v.type, parts: v.partCount, answers: v.answers, flags: v.flags, status: v.status, rubric: q.rubric_file_id ? (names.get(q.rubric_file_id) || '有') : '' }; });
      const job = mt.jobId ? db.prepare('SELECT diag FROM bq_jobs WHERE id = ?').get(mt.jobId) : null;
      const dg = job ? jparse(job.diag) : {};
      return sendJson(res, 200, { experiment: { id: b.id, name: b.name, createdAt: b.created_at, metrics: mt, questions: qs, unmatched: jobFiles.filter((f) => f.role === 'unmatched').map((f) => f.name).sort(bank.naturalSort), experience: dg.experience || null, ruleHits: dg.ruleHits || [] } });
    }
  }
  return false;
}
async function draftRoutes(req, res, ctx, M, pathname) {
  let m = /^\/api\/admin\/bank\/banks\/(\d+)\/drafts$/.exec(pathname);
  if (m && M === 'GET') { bankRow(Number(m[1])); return sendJson(res, 200, { drafts: draft.list(Number(m[1])) }); }
  if (m && M === 'POST') return draftUpload(req, res, ctx, Number(m[1]));
  m = /^\/api\/admin\/bank\/drafts\/(\d+)(?:\/(chat|merge|items))?(?:\/(\d+))?$/.exec(pathname);
  if (!m) return false;
  const j = draft.jobOf(Number(m[1])), sub = m[2], itemId = m[3] ? Number(m[3]) : null;
  if (!sub && !itemId && M === 'GET') return sendJson(res, 200, { draft: draft.view(j) });
  if (!sub && M === 'DELETE') { draft.discard(j, ctx.account.username); return sendJson(res, 200, { ok: true }); }
  if (sub === 'chat' && M === 'POST') { const b = await readJson(req); const r = await draft.chat(j, b.text, ctx.account.username); return sendJson(res, 200, Object.assign(r, { draft: draft.view(draft.jobOf(j.id)) })); }
  if (sub === 'merge' && M === 'POST') { const n = draft.merge(j, ctx.account.username); return sendJson(res, 200, { merged: n }); }
  if (sub === 'items' && !itemId && M === 'POST') { draft.addItem(j, await readJson(req)); return sendJson(res, 200, { draft: draft.view(draft.jobOf(j.id)) }); }
  if (sub === 'items' && itemId && M === 'PATCH') { draft.patchItem(j, itemId, await readJson(req)); return sendJson(res, 200, { draft: draft.view(draft.jobOf(j.id)) }); }
  if (sub === 'items' && itemId && M === 'DELETE') { draft.removeItem(j, itemId); return sendJson(res, 200, { draft: draft.view(draft.jobOf(j.id)) }); }
  return false;
}

function latestJob(res, bankId) {
  bankRow(bankId);
  const j = db.prepare('SELECT * FROM bq_jobs WHERE bank_id = ? AND draft = 0 ORDER BY id DESC LIMIT 1').get(bankId);
  sendJson(res, 200, { job: j ? jobView(j) : null });
}

/* ---------- 题目 ---------- */
function listQuestions(res, bankId, url) {
  bankRow(bankId);
  const q = url.searchParams;
  const where = ['bank_id = ?'], args = [bankId];
  const year = q.get('year'); if (year) { where.push('year = ?'); args.push(Number(year) || -1); }
  const type = q.get('type'); if (type) { if (!['mcq', 'frq'].includes(type)) throw httpError(422, 'INVALID_TYPE', '类型不正确。'); where.push('qtype = ?'); args.push(type); }
  const status = q.get('status');
  if (status === 'check') where.push("(flags != '[]' OR status = 'error')");
  else if (status) { if (!['pending', 'analyzing', 'done', 'error'].includes(status)) throw httpError(422, 'INVALID_STATUS', '状态不正确。'); where.push('status = ?'); args.push(status); }
  const tag = (q.get('tag') || '').trim();
  if (tag) { where.push("EXISTS (SELECT 1 FROM json_each(bq_questions.tags) WHERE json_each.value = ? COLLATE NOCASE)"); args.push(tag); }
  const text = (q.get('q') || '').trim();
  if (text) { const like = '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%'; where.push("(source_name LIKE ? ESCAPE '\\' OR number LIKE ? ESCAPE '\\' OR CAST(id AS TEXT) = ?)"); args.push(like, like, text.replace(/^#/, '')); }
  const limit = Math.min(Math.max(Number(q.get('limit')) || 50, 1), 200), offset = Math.max(Number(q.get('offset')) || 0, 0);
  const sql = where.join(' AND ');
  const rows = db.prepare(`SELECT * FROM bq_questions WHERE ${sql} ORDER BY year DESC, CAST(number AS INTEGER), number, id LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM bq_questions WHERE ${sql}`).get(...args).n;
  const years = db.prepare('SELECT DISTINCT year FROM bq_questions WHERE bank_id = ? AND year IS NOT NULL ORDER BY year DESC').all(bankId).map((r) => r.year);
  sendJson(res, 200, { questions: rows.map(bank.questionView), total, years });
}

async function addQuestion(req, res, ctx, bankId) {
  bankRow(bankId);
  const f = await files.saveUpload(req, ctx.account.id);
  const id = bank.addSingle(bankId, f.id, f.name, ctx.account.username);
  sendJson(res, 201, { question: bank.questionView(questionRow(id)) });
}

async function updateQuestion(req, res, ctx, id) {
  const q = questionRow(id);
  const b = bankRow(q.bank_id);
  const body = await readJson(req);
  const allowed = ['year', 'number', 'type', 'tags', 'answerKey', 'answers', 'partCount', 'maxScore', 'estMinutes', 'enabled'];
  if (!Object.keys(body).length || Object.keys(body).some((k) => !allowed.includes(k))) throw httpError(400, 'BAD_FIELDS', '只能修改年度、题号、类型、知识点、答案、小问数量、满分、预计用时和启用状态。');
  const n = { year: q.year, number: q.number, qtype: q.qtype, tags: bank.parseArr(q.tags), answer_key: q.answer_key, answer_source: q.answer_source, max_score: q.max_score, enabled: q.enabled, rubric_file_id: q.rubric_file_id, part_count: q.part_count || 1, parts_checked: q.parts_checked };
  let answers = null;
  if ('year' in body) {
    if (body.year !== null && !(Number.isInteger(body.year) && body.year >= 1990 && body.year <= 2100)) throw httpError(422, 'INVALID_YEAR', '年度必须是 1990–2100 之间的整数，或留空。');
    n.year = body.year;
  }
  if ('number' in body) {
    if (typeof body.number !== 'string' || Array.from(body.number.trim()).length > 20) throw httpError(422, 'INVALID_NUMBER', '题号最多 20 个字。');
    n.number = body.number.trim();
  }
  if ('type' in body) { if (!['mcq', 'frq'].includes(body.type)) throw httpError(422, 'INVALID_TYPE', '类型必须是选择题或 FRQ。'); n.qtype = body.type; }
  if ('tags' in body) {
    if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string')) throw httpError(422, 'INVALID_TAGS', '知识点格式不对。');
    const vocab = bank.parseArr(b.tags);
    const matched = bank.matchTags(body.tags, vocab);
    const keys = new Set(vocab.map((t) => t.toLowerCase()));
    if (body.tags.some((t) => !keys.has(String(t).trim().toLowerCase()))) throw httpError(422, 'UNKNOWN_TAG', '知识点必须来自这个题库的词表。');
    n.tags = matched;
  }
  if ('partCount' in body) {
    if (!(Number.isInteger(body.partCount) && body.partCount >= 1 && body.partCount <= 30)) throw httpError(422, 'INVALID_PARTS', '小问数量必须是 1–30 的整数。');
    n.part_count = body.partCount; n.parts_checked = 1;
  }
  if ('answers' in body) {
    if (!Array.isArray(body.answers) || body.answers.length > 30 || body.answers.some((a) => typeof a !== 'string' || !/^[A-Ea-e]?$/.test(a.trim()))) throw httpError(422, 'INVALID_ANSWER', '每个小问的答案必须是 A–E 中的一个，或留空。');
    answers = body.answers.map((a) => a.trim().toUpperCase());
  }
  if ('answerKey' in body) {
    const a = typeof body.answerKey === 'string' ? body.answerKey.trim().toUpperCase() : null;
    if (a === null || !/^[A-E]?$/.test(a) || ((n.part_count > 1) && a)) throw httpError(422, 'INVALID_ANSWER', n.part_count > 1 ? '题组请用“每个小问的答案”填写。' : '答案必须是 A–E 中的一个，或留空。');
    if (a !== q.answer_key) { n.answer_key = a; n.answer_source = a ? 'admin' : ''; }
  }
  if (n.qtype === 'mcq' && (answers || n.part_count !== (q.part_count || 1))) {   // 小问数量变了或给了答案列表：重新排好答案
    const cur = answers || bank.splitAnswers(n.answer_key, q.part_count || 1);
    const list = bank.splitAnswers(cur.join(','), n.part_count);
    const joined = n.part_count > 1 ? list.join(',') : list[0];
    const was = n.answer_key;
    n.answer_key = list.some((x) => x) ? joined : '';
    if (answers && n.answer_key !== was) n.answer_source = n.answer_key ? 'admin' : '';
  }
  if ('maxScore' in body) {
    if (body.maxScore !== null && !(Number.isInteger(body.maxScore) && body.maxScore >= 1 && body.maxScore <= 100)) throw httpError(422, 'INVALID_SCORE', '满分必须是 1–100 的整数，或留空。');
    n.max_score = body.maxScore;
  }
  let est = null;
  if ('estMinutes' in body) {
    if (!(Number.isInteger(body.estMinutes) && body.estMinutes >= 1 && body.estMinutes <= 60)) throw httpError(422, 'INVALID_EST', '预计用时必须是 1–60 的整数（分钟）。');
    if (body.estMinutes !== q.est_minutes) est = body.estMinutes;
  }
  if ('enabled' in body) { if (typeof body.enabled !== 'boolean') throw httpError(422, 'INVALID_ENABLED', '启用状态不正确。'); n.enabled = body.enabled ? 1 : 0; }
  const flags = bank.computeFlags(n);
  db.prepare(`UPDATE bq_questions SET year = ?, number = ?, qtype = ?, tags = ?, answer_key = ?, answer_source = ?, max_score = ?, enabled = ?, part_count = ?, parts_checked = ?, flags = ?, updated_at = ? WHERE id = ?`)
    .run(n.year, n.number, n.qtype, JSON.stringify(n.tags), n.answer_key, n.answer_source, n.max_score, n.enabled, n.part_count, n.parts_checked, JSON.stringify(flags), now(), id);
  if (est !== null) db.prepare("UPDATE bq_questions SET est_minutes = ?, est_source = 'admin' WHERE id = ?").run(est, id);
  audit(ctx.account.username, 'bank_edit_question', b.name, `#${id}`);
  sendJson(res, 200, { question: bank.questionView(questionRow(id)) });
}

// 把几道题合并成一道（一个整体）：第一个是“主题”，其余的 PDF 挂到它下面；小问数量相加、答案按顺序接起来
async function mergeQuestions(req, res, ctx, bankId) {
  const b = bankRow(bankId);
  const body = await readJson(req);
  const ids = body && Array.isArray(body.ids) ? body.ids : [];
  if (Object.keys(body || {}).some((k) => k !== 'ids') || ids.length < 2 || ids.length > 30 || ids.some((x) => !Number.isInteger(x)) || new Set(ids).size !== ids.length) throw httpError(422, 'INVALID_IDS', '请选择 2–30 道不同的题目来合并。');
  const rows = ids.map((id) => db.prepare('SELECT * FROM bq_questions WHERE id = ? AND bank_id = ?').get(id, bankId));
  if (rows.some((x) => !x)) throw httpError(404, 'NOT_FOUND', '有的题目不在这个题库里。');
  if (rows.some((x) => ['pending', 'analyzing'].includes(x.status))) throw httpError(409, 'BUSY', '有的题目还在分析中，请等分析完再合并。');
  if (new Set(rows.map((x) => x.qtype)).size > 1) throw httpError(422, 'MIXED_TYPES', '选择题和 FRQ 不能合并成一题。请先把类型改成一致。');
  for (const x of rows) if (db.prepare('SELECT 1 FROM bq_attempts WHERE question_id = ? LIMIT 1').get(x.id)) throw httpError(409, 'HAS_ATTEMPTS', `题目 #${x.id} 已经有学生答题记录，不能合并。`);
  const main = rows[0], mcq = main.qtype === 'mcq';
  const vocab = bank.parseArr(b.tags);
  let pos, parts = 0, answers = [], score = 0, anyScore = false, aiAnswer = false;
  const tags = [], extraQ = [], extraR = [];
  for (const x of rows) {
    const n = x.part_count || 1;
    parts += n;
    if (mcq) { answers.push(...bank.splitAnswers(x.answer_key, n)); if (x.answer_source === 'ai') aiAnswer = true; }
    if (x.max_score) { score += x.max_score; anyScore = true; }
    for (const t of bank.parseArr(x.tags)) if (!tags.includes(t)) tags.push(t);
    if (x !== main) {
      extraQ.push(x.question_file_id, ...bank.extraFiles(x.id, 'question'));
      if (x.rubric_file_id && x.rubric_file_id !== main.rubric_file_id && !extraR.includes(x.rubric_file_id)) extraR.push(x.rubric_file_id);
      extraR.push(...bank.extraFiles(x.id, 'rubric').filter((f) => !extraR.includes(f)));
    }
  }
  if (parts > 30) throw httpError(422, 'TOO_MANY_PARTS', '合并后小问超过 30 个，请少选几道。');
  const rubricId = main.rubric_file_id || null;
  const finalAnswers = mcq ? answers.join(',') : '';
  const source = mcq ? (aiAnswer ? 'ai' : answers.some((a) => a) ? (rows.every((x) => x.answer_source === 'pdf' || !x.answer_key) ? 'pdf' : 'admin') : '') : '';
  transaction(() => {
    const ins = db.prepare('INSERT INTO bq_question_files (question_id, file_id, kind, pos) VALUES (?, ?, ?, ?)');
    const keepQ = bank.extraFiles(main.id, 'question'), keepR = bank.extraFiles(main.id, 'rubric');
    pos = keepQ.length;
    for (const f of extraQ) ins.run(main.id, f, 'question', pos++);
    pos = keepR.length;
    for (const f of extraR) if (!keepR.includes(f)) ins.run(main.id, f, 'rubric', pos++);
    const flags = bank.computeFlags({ tags, year: main.year, number: main.number, qtype: main.qtype, part_count: parts, parts_checked: 1, max_score: anyScore ? Math.min(score, 100) : null, answer_key: finalAnswers, answer_source: source, rubric_file_id: rubricId || (extraR[0] || null) });
    db.prepare('UPDATE bq_questions SET part_count = ?, parts_checked = 1, answer_key = ?, answer_source = ?, tags = ?, max_score = ?, flags = ?, updated_at = ? WHERE id = ?')
      .run(parts, finalAnswers, source, JSON.stringify(tags.filter((t) => vocab.includes(t)).slice(0, 6)), anyScore ? Math.min(score, 100) : null, JSON.stringify(flags), now(), main.id);
    for (const x of rows.slice(1)) {   // 其余题的行删掉（文件已挂到主题下；级联删除它们自己的续页行之前先挂好了）
      db.prepare('DELETE FROM bq_questions WHERE id = ?').run(x.id);
    }
  });
  audit(ctx.account.username, 'bank_merge_questions', b.name, ids.map((i) => '#' + i).join('+'));
  sendJson(res, 200, { question: bank.questionView(questionRow(main.id)) });
}

function deleteQuestion(res, ctx, id, url) {
  const q = questionRow(id);
  const uc = useCounts({ attempts: 'question_id = ?', qs: '?' }, id);
  if ((uc.attempts || uc.tests || uc.practice) && url.searchParams.get('force') !== '1') throw httpError(409, 'HAS_USE', useMessage('这道题', uc) + '确定要删除吗？（只想不再出这道题的话，可以停用它。）');
  const extra = db.prepare('SELECT file_id FROM bq_question_files WHERE question_id = ?').all(id).map((x) => x.file_id);
  db.prepare('DELETE FROM bq_questions WHERE id = ?').run(id);
  files.deleteIfUnreferenced([q.question_file_id, q.rubric_file_id, ...extra].filter(Boolean));
  audit(ctx.account.username, 'bank_delete_question', String(q.bank_id), `#${id}`);
  sendJson(res, 200, { ok: true });
}

// 不调用 AI：重新数一遍每道选择题 PDF 里有几组选项；只改“还没核对过、现在是 1 个小问、能读出文字”的题，改完标记“请核对小问数量”
async function redetectParts(res, ctx, bankId) {
  bankRow(bankId);
  const rows = db.prepare("SELECT * FROM bq_questions WHERE bank_id = ? AND qtype = 'mcq' AND parts_checked = 0 AND COALESCE(part_count, 1) = 1 AND status = 'done'").all(bankId);
  const changed = [];
  for (const q of rows) {
    const rd = (fid) => { const f = db.prepare('SELECT * FROM files WHERE id = ?').get(fid); return fs.readFileSync(files.pathFor(f.stored_name)); };
    const n = await bank.detectParts([rd(q.question_file_id), ...bank.extraFiles(q.id, 'question').map(rd)]);
    if (n < 2) continue;
    const list = bank.splitAnswers(q.answer_key, n);   // 原来的答案留在第 1 个，其余留空等管理员补
    const key = list.join(',');
    const flags = bank.computeFlags({ tags: bank.parseArr(q.tags), year: q.year, number: q.number, qtype: 'mcq', part_count: n, parts_checked: 0, answer_key: key, answer_source: q.answer_source, rubric_file_id: q.rubric_file_id, max_score: q.max_score });
    db.prepare('UPDATE bq_questions SET part_count = ?, answer_key = ?, flags = ?, updated_at = ? WHERE id = ?').run(n, key, JSON.stringify(flags), now(), q.id);
    changed.push({ id: q.id, year: q.year, number: q.number, parts: n });
  }
  audit(ctx.account.username, 'bank_redetect_parts', String(bankId), `${changed.length} changed of ${rows.length}`);
  sendJson(res, 200, { checked: rows.length, changed });
}

function reanalyzeQuestion(res, ctx, id) {
  const q = questionRow(id);
  if (!['done', 'error'].includes(q.status)) throw httpError(409, 'BUSY', '这道题正在分析中，请稍等。');
  bank.reanalyze(id);
  sendJson(res, 200, { question: bank.questionView(questionRow(id)) });
}

async function setRubric(req, res, ctx, id) {
  const q = questionRow(id);
  const f = await files.saveUpload(req, ctx.account.id);
  db.prepare('UPDATE bq_questions SET rubric_file_id = ?, updated_at = ? WHERE id = ?').run(f.id, now(), id);
  const row = questionRow(id);
  db.prepare('UPDATE bq_questions SET flags = ? WHERE id = ?').run(JSON.stringify(bank.computeFlags({ tags: bank.parseArr(row.tags), year: row.year, number: row.number, qtype: row.qtype, part_count: row.part_count, parts_checked: row.parts_checked, max_score: row.max_score, answer_key: row.answer_key, answer_source: row.answer_source, rubric_file_id: f.id })), id);
  if (q.rubric_file_id) files.deleteIfUnreferenced([q.rubric_file_id]);
  audit(ctx.account.username, 'bank_set_rubric', String(q.bank_id), `#${id}`);
  sendJson(res, 200, { question: bank.questionView(questionRow(id)) });
}

function sendBankFile(req, res, fileId) {
  const f = Number.isInteger(fileId) ? db.prepare('SELECT * FROM files WHERE id = ?').get(fileId) : null;
  const used = f && db.prepare('SELECT 1 FROM bq_questions WHERE question_file_id = ? OR rubric_file_id = ? UNION ALL SELECT 1 FROM bq_job_files WHERE file_id = ? UNION ALL SELECT 1 FROM bq_question_files WHERE file_id = ? LIMIT 1').get(fileId, fileId, fileId, fileId);
  if (!used) throw httpError(404, 'NOT_FOUND', '没有找到这个文件。');
  files.sendPdf(req, res, f);
}

/* ---------- 诊断报告（给管理员下载、发给开发者排查：不含 PDF 内容原文和密钥） ---------- */
const DIAG_MAX_BYTES = 3 * 1024 * 1024;
const jparse = (s) => { try { return JSON.parse(s) || {}; } catch (e) { return {}; } };
function diagnostics(res, ctx, bankId, quiet) {
  const b = bankRow(bankId);
  const job = db.prepare('SELECT * FROM bq_jobs WHERE bank_id = ? AND draft = 0 ORDER BY id DESC LIMIT 1').get(bankId);
  const cfg = daily.aiConfig();
  const out = [];
  const P = (s) => out.push(s === undefined ? '' : s);
  const FENCE = '`'.repeat(3);
  const code = (s) => FENCE + '\n' + String(s).split(FENCE).join('~~~') + '\n' + FENCE;
  P('# 题库诊断报告');
  P(`- 生成时间：${new Date().toISOString()}`);
  P(`- 题库：#${b.id} ${b.name}（科目：${b.subject || '未填'}，知识点词表 ${bank.parseArr(b.tags).length} 条）`);
  P(`- AI：${cfg ? `${cfg.provider} / ${cfg.model}` : '未配置'}`);
  P(`- 题目总数：${db.prepare('SELECT COUNT(*) AS n FROM bq_questions WHERE bank_id = ?').get(bankId).n}`);
  P();
  if (!job) {
    P('这个题库还没有导入过 zip。');
  } else {
    const dg = jparse(job.diag);
    P(`## 最近一次导入 #${job.id}`);
    P(`- 来源文件：${job.source_name}　状态：${job.status}　创建：${job.created_at}　结束：${job.finished_at || '—'}`);
    P(`- 说明：${job.message || '（无）'}`);
    if (dg.ai) P(`- 实际使用：${dg.ai.provider} / ${dg.ai.model}`);
    if (dg.experience) {
      const ex = dg.experience, byId = new Map(db.prepare('SELECT id, title, kind, updated_at FROM bq_experiences').all().map((r) => [r.id, r]));
      P(`- 经验库：${ex.used ? '使用' : '没有使用'}`);
      if (ex.used) {
        for (const id of ex.hints || []) P(`  - 提示 #${id} ${(byId.get(id) || {}).title || '（已删除）'}（更新于 ${(byId.get(id) || {}).updated_at || '—'}）`);
        for (const id of ex.rules || []) P(`  - 文件名规则 #${id} ${(byId.get(id) || {}).title || '（已删除）'}${(dg.ruleHits || []).includes(id) ? '　**这次命中了**' : ''}（更新于 ${(byId.get(id) || {}).updated_at || '—'}）`);
      }
    }
    P();
    if (dg.extract) {
      const e = dg.extract;
      P('### 解压');
      P(`- PDF ${e.pdfs} 个，里层压缩包 ${e.innerZips} 个，跳过 ${e.skipped} 个，压缩包条目 ${e.entries} 个，解压后总大小 ${e.uncompressedBytes} 字节，用时 ${e.ms} 毫秒`);
      for (const s of e.skippedFiles || []) P(`  - 跳过：${s.name}（${s.reason}）`);
      P();
    }
    if ((dg.organize || []).length) {
      P('### AI 整理（把文件分成题目 / 评分标准 / 答案表）');
      for (const o of dg.organize) {
        P(`#### 第 ${o.chunk} 批：${o.files} 个文件，${o.emptySnippets} 个没读到文字，用时 ${o.ms} 毫秒，重试 ${o.retries || 0} 次${o.tokens ? `，token ${o.tokens[0] || '?'}/${o.tokens[1] || '?'}` : ''}${o.error ? `\n- 出错：${o.error}` : ''}`);
        P('发给 AI 的清单：');
        P(code((o.lines || []).join('\n')));
        if (o.raw) { P('AI 返回：'); P(code(o.raw)); }
      }
      P();
    }
    const roles = db.prepare('SELECT name, role, year FROM bq_job_files WHERE job_id = ?').all(job.id).sort((x, y) => bank.naturalSort(x.name, y.name));
    P(`### 文件角色（${roles.length} 个）`);
    P(code(roles.map((x) => `${x.role || '—'}\t${x.year || ''}\t${x.name}`).join('\n')));
    P();
    const qs = db.prepare('SELECT * FROM bq_questions WHERE job_id = ? ORDER BY year, CAST(number AS INTEGER), number, id').all(job.id);
    P(`## 这次导入的题目（${qs.length} 道）`);
    const names = new Map(db.prepare('SELECT file_id, name FROM bq_job_files WHERE job_id = ?').all(job.id).map((x) => [x.file_id, x.name]));
    let size = Buffer.byteLength(out.join('\n'));
    for (let i = 0; i < qs.length; i++) {
      if (size > DIAG_MAX_BYTES) { P(`（报告太长，其余 ${qs.length - i} 道题已省略）`); break; }
      const q = qs[i], start = out.length;
      const v = bank.questionView(q), d = jparse(q.ai_diag);
      P(`### #${q.id}　${v.year || '?'} 第 ${v.number || '?'} 题　${v.type === 'mcq' ? '选择题' : 'FRQ'}`);
      P(`- 文件：${names.get(q.question_file_id) || q.source_name}　评分标准/答案表：${q.rubric_file_id ? names.get(q.rubric_file_id) || '有' : '无'}${v.extraQuestionFileIds.length ? `　合并的其他 PDF：${v.extraQuestionFileIds.length} 个` : ''}`);
      P(`- 状态：${v.status}${v.error ? `（${v.error}）` : ''}　标记：${v.flags.join('、') || '无'}`);
      P(`- 结果：知识点 ${JSON.stringify(v.tags)}　答案 ${v.type === 'mcq' ? JSON.stringify(v.answers) + `（来源 ${v.answerSource || '—'}）` : '—'}　小问 ${v.partCount}　满分 ${v.maxScore || '—'}`);
      if (d.at) {
        P(`- AI 分析：${d.provider || ''} ${d.model || ''}　方式 ${d.mode || '—'}${d.textChars && d.textChars.length ? `（提取文字字数 ${d.textChars.join('/')}）` : ''}　用时 ${d.ms === undefined ? '?' : d.ms} 毫秒　重试 ${d.retries || 0} 次${d.tokens ? `　token ${d.tokens[0] || '?'}/${d.tokens[1] || '?'}` : ''}`);
        P(`- 发给 AI 的 PDF：${(d.sent || []).map((x) => `${x.label} ${x.bytes}B`).join('；') || '—'}${d.answerKeyFromJob ? '（评分标准来自同年答案表）' : ''}`);
        if (d.aiTags) P(`- AI 给的知识点：${JSON.stringify(d.aiTags)}${d.droppedTags && d.droppedTags.length ? `　不在词表里被丢弃：${JSON.stringify(d.droppedTags)}` : ''}`);
        if (d.error) P(`- 错误：${d.errorCode || ''} ${d.error}`);
        if (d.raw) { P('- AI 原始返回：'); P(code(d.raw)); }
      } else P('- AI 分析：还没有记录');
      P();
      size += Buffer.byteLength(out.slice(start).join('\n'));
    }
  }
  if (!quiet) audit(ctx.account.username, 'bank_diagnostics', b.name, job ? `job #${job.id}` : '');
  const body = out.join('\n') + '\n';
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Content-Disposition': `attachment; filename="focusgo-bank-diagnostics-${b.id}.txt"`, 'Cache-Control': 'no-store' });
  res.end(body);
}

/* ---------- 整体打包下载（题目 PDF + 评分标准 + 清单 + 知识点 + 诊断/分析报告）：发给开发者检查用 ---------- */
const PACKAGE_MAX_PDF_BYTES = 600 * 1024 * 1024;
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'file';
function textOf(fn) { // 借用已有的报告生成函数，拿到文本而不真的发送
  let body = '';
  const fake = { writeHead() {}, end(b) { body = b; } };
  fn(fake);
  return body;
}
async function packageBank(req, res, ctx, bankId, url) {
  const b = bankRow(bankId);
  const withPdf = url.searchParams.get('pdf') !== '0';
  const qs = db.prepare('SELECT * FROM bq_questions WHERE bank_id = ? ORDER BY year, CAST(number AS INTEGER), number, id').all(bankId);
  const job = db.prepare('SELECT * FROM bq_jobs WHERE bank_id = ? AND draft = 0 ORDER BY id DESC LIMIT 1').get(bankId);
  const entries = [];
  const fileEntry = new Map();       // file_id → zip 里的路径（共用的答案表只放一份）
  const used = new Set();
  let pdfBytes = 0;
  const addFile = (fileId, dir, base) => {
    if (!withPdf || !fileId) return null;
    if (fileEntry.has(fileId)) return fileEntry.get(fileId);
    const f = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!f) return null;
    let name = `${dir}/${safeName(base)}.pdf`, n = 2;
    while (used.has(name)) name = `${dir}/${safeName(base)}_${n++}.pdf`;
    used.add(name); fileEntry.set(fileId, name);
    pdfBytes += f.size || 0;
    entries.push({ name, read: () => { try { return fs.readFileSync(files.pathFor(f.stored_name)); } catch (e) { return Buffer.alloc(0); } } });
    return name;
  };
  const rows = [], manifest = [];
  for (const r of qs) {
    const v = bank.questionView(r);
    const stem = `${v.year || 'xxxx'}_${v.type === 'mcq' ? 'MCQ' : 'FRQ'}_${v.number || 'x'}_id${v.id}`;
    const qf = [addFile(v.questionFileId, 'questions', stem), ...v.extraQuestionFileIds.map((f, i) => addFile(f, 'questions', `${stem}_part${i + 2}`))].filter(Boolean);
    const rf = [addFile(v.rubricFileId, v.type === 'mcq' ? 'keys' : 'rubrics', `${stem}_${v.type === 'mcq' ? 'key' : 'rubric'}`), ...v.extraRubricFileIds.map((f, i) => addFile(f, 'rubrics', `${stem}_rubric${i + 2}`))].filter(Boolean);
    manifest.push({ id: v.id, year: v.year, number: v.number, type: v.type, partCount: v.partCount, partsChecked: v.partsChecked, answers: v.answers, answerSource: v.answerSource, maxScore: v.maxScore, tags: v.tags, status: v.status, enabled: v.enabled, flags: v.flags, error: v.error, sourceName: v.sourceName, questionFiles: qf, rubricFiles: rf });
    rows.push([v.id, v.year || '', v.number, v.type === 'mcq' ? '选择题' : 'FRQ', v.partCount, v.answers.join(','), v.answerSource, v.maxScore || '', v.tags.join(' | '), v.status, v.enabled ? '是' : '否', v.flags.join(','), v.sourceName, qf.join(' ; '), rf.join(' ; ')]);
  }
  if (withPdf && job) {   // 这次导入里没被用上的文件（未匹配）也放进去，方便核对 AI 是不是漏了
    for (const x of db.prepare("SELECT * FROM bq_job_files WHERE job_id = ? AND role IN ('unmatched')").all(job.id)) addFile(x.file_id, 'unmatched', x.name.replace(/\.pdf$/i, '').replace(/[\\/]/g, '__'));
  }
  if (pdfBytes > PACKAGE_MAX_PDF_BYTES) throw httpError(422, 'TOO_BIG', `PDF 加起来超过 ${Math.round(PACKAGE_MAX_PDF_BYTES / 1048576)}MB，请改用“清单包”（不含 PDF）。`);
  const head = ['编号', '年度', '题号', '类型', '小问数', '答案', '答案来源', '满分', '知识点', '状态', '启用', '标记', '来源文件', '题目PDF', '评分标准/答案PDF'];
  const csv = '\ufeff' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  const vocab = bank.parseArr(b.tags);
  const readme = `FocusGo 题库打包（${b.name}）\n生成时间：${new Date().toISOString()}\n\n` +
    `questions.csv  每道题的年度、题号、类型、小问数、答案、满分、知识点、状态、标记和对应的 PDF 路径\nmanifest.json  同样的内容（程序可读）\nvocabulary.txt 这个题库的知识点词表\ndiagnostics.txt 最近一次导入的诊断报告（AI 整理和逐题分析的过程）\nanalysis.txt   知识点分析报告\n` +
    (withPdf ? `questions/ rubrics/ keys/  题目 PDF、FRQ 评分标准、选择题答案表（文件名里的 id 对应 questions.csv 的编号）\nunmatched/     最近一次导入里没被用到的文件\n` : '（这是不含 PDF 的清单包）\n') +
    `\n不含密钥和学生信息。\n`;
  const all = [
    { name: 'README.txt', read: () => Buffer.from(readme) },
    { name: 'questions.csv', read: () => Buffer.from(csv) },
    { name: 'manifest.json', read: () => Buffer.from(JSON.stringify({ bank: { id: b.id, name: b.name, subject: b.subject }, questions: manifest }, null, 2)) },
    { name: 'vocabulary.txt', read: () => Buffer.from(vocab.join('\n') + '\n') },
    { name: 'diagnostics.txt', read: () => Buffer.from(textOf((r) => diagnostics(r, ctx, bankId, true))) },
    { name: 'analysis.txt', read: () => Buffer.from(analysis.report(analysis.compute(b))) },
    ...entries
  ];
  audit(ctx.account.username, 'bank_package', b.name, `${qs.length} 道题${withPdf ? '，含 PDF' : ''}`);
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="focusgo-bank-${b.id}${withPdf ? '' : '-list'}.zip"`, 'Cache-Control': 'no-store' });
  try { await zip.writeZip(res, all); } catch (e) { res.destroy(); return; }
  res.end();
}

/* ---------- 知识点分析 ---------- */
function analysisJson(res, bankId) {
  const s = analysis.compute(bankRow(bankId));
  delete s.questions;           // 页面不需要逐题列表（太大）
  sendJson(res, 200, { analysis: s });
}
function analysisExport(res, ctx, bankId) {
  const b = bankRow(bankId);
  const body = analysis.report(analysis.compute(b));
  audit(ctx.account.username, 'bank_analysis_export', b.name, '');
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Content-Disposition': `attachment; filename="focusgo-bank-analysis-${b.id}.txt"`, 'Cache-Control': 'no-store' });
  res.end(body);
}

/* ---------- 使用记录 ---------- */
function addDays(day, n) { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function logFilters(url, tz) {
  const q = url.searchParams, where = [], args = [];
  const bankId = q.get('bank'); if (bankId) { where.push('a.bank_id = ?'); args.push(Number(bankId) || -1); }
  const student = (q.get('student') || '').trim(); if (student) { where.push('a.student_name = ? COLLATE NOCASE'); args.push(student); }
  const qid = (q.get('question') || '').trim(); if (qid) { where.push('a.question_id = ?'); args.push(Number(qid.replace(/^#/, '')) || -1); }
  const from = q.get('from'), to = q.get('to');
  if (from) { const f = dateToIso(from, tz); if (!f) throw httpError(422, 'INVALID_DATE', '开始日期不正确。'); where.push('a.answered_at >= ?'); args.push(new Date(f.ms).toISOString()); }
  if (to) { const t = dateToIso(to, tz) ? dateToIso(addDays(to, 1), tz) : null; if (!t) throw httpError(422, 'INVALID_DATE', '结束日期不正确。'); where.push('a.answered_at < ?'); args.push(new Date(t.ms).toISOString()); }
  if (from && to && from > to) throw httpError(422, 'INVALID_RANGE', '开始日期不能晚于结束日期。');
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}
const LOG_SELECT = `SELECT a.*, b.name AS bank_name, q.year AS q_year, q.number AS q_number, q.qtype AS q_type
  FROM bq_attempts a LEFT JOIN bq_banks b ON b.id = a.bank_id LEFT JOIN bq_questions q ON q.id = a.question_id`;
const logView = (r) => ({ id: r.id, questionId: r.question_id, bank: r.bank_name || '', year: r.q_year, number: r.q_number || '', type: r.q_type || '', student: r.student_name, source: r.source, answeredAt: r.answered_at, score: r.score, maxScore: r.max_score, seconds: r.seconds });

function listLog(res, ctx, url) {
  const f = logFilters(url, ctx.account.timezone);
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200), offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
  const rows = db.prepare(`${LOG_SELECT} ${f.sql} ORDER BY a.answered_at DESC, a.id DESC LIMIT ? OFFSET ?`).all(...f.args, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM bq_attempts a ${f.sql}`).get(...f.args).n;
  const students = db.prepare('SELECT DISTINCT student_name FROM bq_attempts ORDER BY student_name COLLATE NOCASE').all().map((r) => r.student_name);
  sendJson(res, 200, { log: rows.map(logView), total, students, timezone: ctx.account.timezone });
}

function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 防 Excel 公式注入
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function exportLog(res, ctx, url) {
  const tz = ctx.account.timezone;
  const f = logFilters(url, tz);
  const rows = db.prepare(`${LOG_SELECT} ${f.sql} ORDER BY a.answered_at ASC, a.id ASC LIMIT ${EXPORT_MAX + 1}`).all(...f.args);
  if (rows.length > EXPORT_MAX) throw httpError(422, 'TOO_MANY_ROWS', `一次最多导出 ${EXPORT_MAX} 条，请缩小日期范围。`);
  const lines = [['记录编号', '答题时间', '题库', '题目ID', '真题年度', '题号', '类型', '学生账号', '来源', '得分', '满分', '用时（秒）'].map(csvCell).join(',')];
  for (const r of rows) {
    const w = isoToWall(r.answered_at, tz);
    lines.push([r.id, w ? w.replace('T', ' ') : '', r.bank_name || '', r.question_id || '', r.q_year || '', r.q_number || '', r.q_type === 'mcq' ? '选择题' : r.q_type === 'frq' ? 'FRQ' : '', r.student_name, r.source === 'practice' ? '每日练习' : '测试', r.score === null ? '' : r.score, r.max_score === null ? '' : r.max_score, r.seconds].map(csvCell).join(','));
  }
  const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
  audit(ctx.account.username, 'export_bank_log', null, `${from || '开头'} ~ ${to || '现在'}，${rows.length} 条`);
  const body = '﻿' + lines.join('\r\n') + '\r\n';
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Content-Disposition': `attachment; filename="focusgo-bank-log-${from ? from.replace(/-/g, '') : 'all'}-${to ? to.replace(/-/g, '') : 'all'}.csv"`, 'Cache-Control': 'no-store' });
  res.end(body);
}

module.exports = adminBankApi;
module.exports.expRoutes = expRoutes;
async function adminBankApi(req, res, pathname, ctx) {
  const url = new URL(req.url, 'http://localhost');
  const M = req.method;
  if (pathname === '/api/admin/bank/banks') {
    if (M === 'GET') return listBanks(res);
    if (M === 'POST') return createBank(req, res, ctx);
  }
  let m = /^\/api\/admin\/bank\/banks\/(\d+)$/.exec(pathname);
  if (m) {
    if (M === 'GET') return sendJson(res, 200, { bank: bankView(bankRow(Number(m[1]))) });
    if (M === 'PATCH') return updateBank(req, res, ctx, Number(m[1]));
    if (M === 'DELETE') return deleteBank(res, ctx, Number(m[1]), url);
  }
  m = /^\/api\/admin\/bank\/banks\/(\d+)\/(import|questions|job)$/.exec(pathname);
  if (m) {
    const id = Number(m[1]);
    if (m[2] === 'import' && M === 'POST') return importZip(req, res, ctx, id);
    if (m[2] === 'job' && M === 'GET') return latestJob(res, id);
    if (m[2] === 'questions' && M === 'GET') return listQuestions(res, id, url);
    if (m[2] === 'questions' && M === 'POST') return addQuestion(req, res, ctx, id);
  }
  m = /^\/api\/admin\/bank\/banks\/(\d+)\/diagnostics$/.exec(pathname);
  if (m && M === 'GET') return diagnostics(res, ctx, Number(m[1]));
  m = /^\/api\/admin\/bank\/banks\/(\d+)\/package$/.exec(pathname);
  if (m && M === 'GET') return packageBank(req, res, ctx, Number(m[1]), url);
  m = /^\/api\/admin\/bank\/banks\/(\d+)\/analysis(\/export)?$/.exec(pathname);
  if (m && M === 'GET') return m[2] ? analysisExport(res, ctx, Number(m[1])) : analysisJson(res, Number(m[1]));
  if (pathname === '/api/admin/bank/lab-account') return require('./routes-lab').manage(req, res, ctx, M);
  if (/^\/api\/admin\/bank\/(experiences|experiments)/.test(pathname)) { const r = await expRoutes(req, res, ctx, M, pathname); if (r !== false) return; }
  if (/^\/api\/admin\/bank\/(banks\/\d+\/drafts|drafts\/)/.test(pathname)) { const r = await draftRoutes(req, res, ctx, M, pathname); if (r !== false) return; }
  if (pathname === '/api/admin/bank/merges' && M === 'POST') { const b = await readJson(req); return sendJson(res, 200, { merge: await merge.create(Array.isArray(b.bankIds) ? b.bankIds : [], b.name, ctx.account.username) }); }
  m = /^\/api\/admin\/bank\/merges\/(\d+)(?:\/(apply|groups\/(\d+)))?$/.exec(pathname);
  if (m) {
    const mg = merge.mergeOf(Number(m[1]));
    if (!m[2] && M === 'GET') return sendJson(res, 200, { merge: merge.view(mg) });
    if (!m[2] && M === 'DELETE') { merge.discard(mg, ctx.account.username); return sendJson(res, 200, { ok: true }); }
    if (m[2] === 'apply' && M === 'POST') { const r = merge.apply(mg, ctx.account.username); return sendJson(res, 200, r); }
    if (m[3] && M === 'PATCH') { merge.setGroup(mg, m[3], await readJson(req)); return sendJson(res, 200, { merge: merge.view(merge.mergeOf(mg.id)) }); }
  }
  m = /^\/api\/admin\/bank\/banks\/(\d+)\/redetect-parts$/.exec(pathname);
  if (m && M === 'POST') return redetectParts(res, ctx, Number(m[1]));
  m = /^\/api\/admin\/bank\/banks\/(\d+)\/merge$/.exec(pathname);
  if (m && M === 'POST') return mergeQuestions(req, res, ctx, Number(m[1]));
  m = /^\/api\/admin\/bank\/questions\/(\d+)(?:\/(reanalyze|rubric))?$/.exec(pathname);
  if (m) {
    const id = Number(m[1]);
    if (!m[2] && M === 'PATCH') return updateQuestion(req, res, ctx, id);
    if (!m[2] && M === 'DELETE') return deleteQuestion(res, ctx, id, url);
    if (m[2] === 'reanalyze' && M === 'POST') return reanalyzeQuestion(res, ctx, id);
    if (m[2] === 'rubric' && M === 'POST') return setRubric(req, res, ctx, id);
  }
  m = /^\/api\/admin\/bank\/files\/(\d+)$/.exec(pathname);
  if (m && (M === 'GET' || M === 'HEAD')) return sendBankFile(req, res, Number(m[1]));
  if (pathname === '/api/admin/bank/log' && M === 'GET') return listLog(res, ctx, url);
  if (pathname === '/api/admin/bank/log/export' && M === 'GET') return exportLog(res, ctx, url);
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
};
