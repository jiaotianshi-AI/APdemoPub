'use strict';
// 题库（阶段 1）：题库、题目、zip 导入（解压 → AI 整理配对 → AI 逐题分析）、后台队列。
// 导入在服务器后台逐步进行，状态都存在数据库里；服务器重启后会接着做。
const fs = require('fs');
const path = require('path');
const { db, audit } = require('./db');
const config = require('./config');
const files = require('./files');
const ai = require('./ai');
const exp = require('./bank-exp');
const zip = require('./zip');
const daily = require('./daily');

const ORGANIZE_CHUNK = 60;       // 一次让 AI 整理多少个文件名
const ANALYZE_PARALLEL = 2;      // 同时分析几道题
const SNIPPET_CHARS = 160;
const MAX_TAGS_PER_QUESTION = 4;
const RETRY_MS = Number(process.env.BANK_RETRY_MS || 3000);
const RETRYABLE = new Set(['AI_RATE_LIMITED', 'AI_UNAVAILABLE', 'AI_TIMEOUT', 'AI_UNREACHABLE']);

const { AP_BIO_TAGS } = require('./bank-taxonomy'); // AP Biology 默认知识点词表（细粒度）

/* ---------- 小工具 ---------- */
const parseArr = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch (e) { return []; } };
const keyOf = (t) => String(t).trim().toLowerCase();
const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 词表：去掉空行和重复（不区分大小写），每条最多 80 字，最多 300 条
function cleanTagList(list) {
  const out = [], seen = new Set();
  for (const raw of list) {
    const t = String(raw).replace(/\s+/g, ' ').trim();
    if (!t || seen.has(keyOf(t))) continue;
    if (Array.from(t).length > 80) return { error: `知识点“${t.slice(0, 20)}…”太长（最多 80 个字）。` };
    seen.add(keyOf(t)); out.push(t);
  }
  if (out.length > 300) return { error: '知识点最多 300 条。' };
  return { tags: out };
}

// 词条开头的编号（如 "4.3" 或 "4.3.2"）
const codeOf = (s) => { const m = /^\s*(\d+(?:\.\d+){0,2})(?=\s|$)/.exec(String(s)); return m ? m[1] : null; };

// 把 AI / 管理员给的知识点对到词表里的写法；对不上的丢掉。允许只写开头的编号（如 "4.3.2"）
function matchTags(given, vocab) {
  const byKey = new Map(vocab.map((t) => [keyOf(t), t]));
  const out = [];
  for (const g of given) {
    let hit = byKey.get(keyOf(g));
    if (!hit) {
      const code = codeOf(g);
      if (code) hit = vocab.find((t) => codeOf(t) === code);
    }
    if (hit && !out.includes(hit)) out.push(hit);
    if (out.length >= MAX_TAGS_PER_QUESTION) break;
  }
  return out;
}

const naturalSort = (a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

// 题组的答案存成 "C,A,D"（一个小问一个，没有答案的位置留空，如 "C,,D"）
const splitAnswers = (key, n) => { const a = String(key || '').split(',').map((x) => x.trim().toUpperCase()); while (a.length < n) a.push(''); return a.slice(0, Math.max(n, 1)); };

// 合并后的题目：除主文件外的其他 PDF
const extraFiles = (qid, kind) => db.prepare('SELECT file_id FROM bq_question_files WHERE question_id = ? AND kind = ? ORDER BY pos, id').all(qid, kind).map((r) => r.file_id);

function questionView(r) {
  const n = r.part_count || 1;
  return {
    id: r.id, bankId: r.bank_id, year: r.year, number: r.number, type: r.qtype, tags: parseArr(r.tags),
    answerKey: r.answer_key, answers: r.qtype === 'mcq' ? splitAnswers(r.answer_key, n) : [], partCount: n, partsChecked: !!r.parts_checked,
    answerSource: r.answer_source, maxScore: r.max_score, estMinutes: r.est_minutes || null, estSource: r.est_source || '', status: r.status, flags: parseArr(r.flags),
    error: r.ai_error, sourceName: r.source_name, enabled: !!r.enabled,
    questionFileId: r.question_file_id, rubricFileId: r.rubric_file_id,
    extraQuestionFileIds: extraFiles(r.id, 'question'), extraRubricFileIds: extraFiles(r.id, 'rubric'),
    jobId: r.job_id, createdAt: r.created_at
  };
}

/* ---------- 导入任务 ---------- */
const zipPathFor = (jobId) => path.join(config.uploadDir, `import-${jobId}.zip`);

function createJob(bankId, tmpZipPath, sourceName, actor, draft, useExp) {
  const id = Number(db.prepare('INSERT INTO bq_jobs (bank_id, created_by, source_name, status, draft, use_exp, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(bankId, actor, String(sourceName).slice(0, 200), 'queued', draft ? 1 : 0, useExp === false ? 0 : 1, now()).lastInsertRowid);
  fs.renameSync(tmpZipPath, zipPathFor(id));
  audit(actor, 'bank_import', String(bankId), `job #${id}`);
  kick();
  return id;
}

// 诊断记录（只给管理员下载诊断报告用）：按“键”合并写入这次导入的 diag
function jobDiag(jobId, patch) {
  try {
    const row = db.prepare('SELECT diag FROM bq_jobs WHERE id = ?').get(jobId);
    let cur = {}; try { cur = JSON.parse(row && row.diag) || {}; } catch (e) { /* 忽略 */ }
    db.prepare('UPDATE bq_jobs SET diag = ? WHERE id = ?').run(JSON.stringify(Object.assign(cur, patch)), jobId);
  } catch (e) { /* 诊断失败不影响导入 */ }
}

// 文件名里的题号范围，如 MC-Q04-Q08.pdf → {a: 4, b: 8}（一个 PDF 里有连续几道题）
function rangeFromName(name) {
  const base = String(name).split('/').pop().replace(/\.pdf$/i, '');
  const m = /(?:^|[^0-9])(\d{1,3})\s*[-–_]\s*(?:Q|q)?(\d{1,3})(?!\d)/.exec(base.replace(/Q(?=\d)/gi, ''));
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  return b > a && b - a < 30 ? { a, b } : null;
}

// 答案表的文字里读出“1-5 ADDDC 6-10 AACCC …”这类写法 → Map(题号 → 选项)；读不出来就返回空表
function parseAnswerKey(text) {
  const map = new Map();
  const re = /(\d{1,3})\s*[-–—]\s*(\d{1,3})\s+([A-E](?:\s?[A-E])*)/g;
  let m;
  while ((m = re.exec(String(text)))) {
    const a = Number(m[1]), b = Number(m[2]), letters = m[3].replace(/\s+/g, '');
    if (b > a && letters.length === b - a + 1) for (let i = 0; i < letters.length; i++) map.set(a + i, letters[i]);
  }
  if (!map.size) { const re2 = /(?:^|\s)(\d{1,3})\s*[.)]\s*([A-E])(?=\s|$)/g; while ((m = re2.exec(String(text)))) map.set(Number(m[1]), m[2]); }
  return map;
}

function failJob(job, message) {
  db.prepare("UPDATE bq_jobs SET status = 'error', message = ?, finished_at = ? WHERE id = ?").run(String(message).slice(0, 500), now(), job.id);
  fs.unlink(zipPathFor(job.id), () => {});
}

const MAX_ZIP_DEPTH = 6;                       // zip 里套 zip，最多展开几层
const MAX_NESTED_ZIP_BYTES = 200 * 1024 * 1024;  // 里面那层 zip 解压后最大 200MB（在内存里处理）
const MAX_TOTAL_BYTES = 3 * 1024 * 1024 * 1024;  // 所有层加起来解压出来的总量上限（防“压缩炸弹”）
const MAX_ENTRIES_TOTAL = 20000;

const isJunk = (name) => name.startsWith('__MACOSX/') || name.includes('/__MACOSX/') || name.split('/').pop().startsWith('.');
const joinName = (prefix, name) => (prefix ? prefix + '/' : '') + name;
const stripZip = (n) => n.replace(/\.zip$/i, '');

// 逐层展开：PDF 直接保存；遇到 .zip 就读出来写成临时文件再往里走，直到最后一层
async function walkZip(file, prefix, depth, st) {
  const entries = zip.listEntries(file);
  st.entries += entries.length;
  if (st.entries > MAX_ENTRIES_TOTAL) throw new zip.ZipError('TOO_MANY', `压缩包（含里面的压缩包）里的文件太多（超过 ${MAX_ENTRIES_TOTAL} 个）。`);
  const wanted = entries.filter((e) => !e.isDir && /\.(pdf|zip)$/i.test(e.name) && !isJunk(e.name)).sort((a, b) => naturalSort(a.name, b.name));
  for (const e of wanted) {
    const isZip = /\.zip$/i.test(e.name);
    const full = joinName(prefix, isZip ? stripZip(e.name) : e.name);
    try {
      st.bytes += e.size;
      if (st.bytes > MAX_TOTAL_BYTES) throw new zip.ZipError('TOO_BIG', '压缩包解压后的总大小超过上限（3GB）。');
      if (isZip) {
        if (depth >= MAX_ZIP_DEPTH) { st.skipped++; if (st.skippedList.length < 50) st.skippedList.push({ name: full, reason: `嵌套超过 ${MAX_ZIP_DEPTH} 层，没有展开` }); continue; }
        const buf = zip.readEntry(file, e, { maxBytes: MAX_NESTED_ZIP_BYTES });
        const tmp = path.join(config.uploadDir, 'upload-' + require('crypto').randomBytes(8).toString('hex') + '.tmp');
        fs.writeFileSync(tmp, buf, { mode: 0o600 });
        try { await walkZip(tmp, full, depth + 1, st); } finally { fs.unlink(tmp, () => {}); }
        st.zips++;
      } else {
        const buf = zip.readEntry(file, e, { maxBytes: config.maxUploadBytes });
        const fid = files.saveBuffer(buf, e.name.split('/').pop(), null);
        db.prepare('INSERT INTO bq_job_files (job_id, name, file_id) VALUES (?, ?, ?)').run(st.jobId, full.slice(0, 300), fid);
        st.n++;
        if (st.n > 2000) throw new zip.ZipError('TOO_MANY', 'PDF 太多（超过 2000 个），请分成几个小包再传。');
      }
    } catch (err) {
      if (err instanceof zip.ZipError && ['TOO_MANY', 'TOO_BIG'].includes(err.code)) throw err;
      st.skipped++;
      if (st.skippedList.length < 50) st.skippedList.push({ name: full, reason: err && err.message ? String(err.message).slice(0, 120) : '读取失败' });
    }
    if ((st.n + st.skipped) % 20 === 0) await new Promise((r) => setImmediate(r));
  }
}

async function extractJob(job) {
  db.prepare("UPDATE bq_jobs SET status = 'extracting' WHERE id = ?").run(job.id);
  const file = zipPathFor(job.id);
  // 上次中断后重新开始：先清掉这次已经取出的文件，免得重复
  const old = db.prepare('SELECT file_id FROM bq_job_files WHERE job_id = ?').all(job.id).map((r) => r.file_id);
  if (old.length) { db.prepare('DELETE FROM bq_job_files WHERE job_id = ?').run(job.id); files.deleteIfUnreferenced(old); }
  const t0 = Date.now();
  const st = { jobId: job.id, n: 0, skipped: 0, zips: 0, entries: 0, bytes: 0, skippedList: [] };
  try { await walkZip(file, '', 0, st); } catch (e) {
    return failJob(job, e instanceof zip.ZipError ? e.message : '压缩包无法读取。');
  }
  fs.unlink(file, () => {});
  jobDiag(job.id, { extract: { pdfs: st.n, innerZips: st.zips, skipped: st.skipped, skippedFiles: st.skippedList, entries: st.entries, uncompressedBytes: st.bytes, ms: Date.now() - t0 } });
  if (!st.n) return failJob(job, st.skipped ? '压缩包里的 PDF 都无法读取（可能损坏、有密码，或单个文件超过大小上限）。' : '压缩包里没有找到 PDF 文件（里面的压缩包也已展开检查）。');
  const parts = [];
  if (st.zips) parts.push(`已展开 ${st.zips} 个里层压缩包。`);
  if (st.skipped) parts.push(`有 ${st.skipped} 个文件无法读取，已跳过。`);
  db.prepare("UPDATE bq_jobs SET status = 'organizing', total_files = ?, message = ? WHERE id = ?").run(st.n, parts.join(''), job.id);
}

const ORGANIZE_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: { question_index: { type: 'integer' }, rubric_index: { type: 'integer' }, year: { type: 'integer' }, number: { type: 'string' }, type: { type: 'string', enum: ['mcq', 'frq', 'unknown'] } },
        required: ['question_index', 'rubric_index', 'year', 'number', 'type'], additionalProperties: false
      }
    },
    answer_keys: { type: 'array', items: { type: 'object', properties: { file_index: { type: 'integer' }, year: { type: 'integer' }, for_type: { type: 'string', enum: ['mcq', 'frq', 'both'] } }, required: ['file_index', 'year', 'for_type'], additionalProperties: false } },
    ignored: { type: 'array', items: { type: 'integer' } }
  },
  required: ['questions', 'answer_keys', 'ignored'],
  additionalProperties: false
};
const ORGANIZE_SYSTEM = (subject) => `You organise the files of a zip archive of ${subject || 'AP'} exam practice questions. Each file is a PDF, shown with its path inside the zip and the beginning of its text.
Decide the role of every file:
- an exam question -> goes in "questions". A PDF that holds several consecutive questions that belong together (for example a file named like "MC-Q04-Q08.pdf" or "Q9-10": a passage followed by several questions) is ONE entry in "questions", never ignored; write its number as a range such as "4-8";
- the scoring guideline / rubric / sample answers of one question -> give its index as "rubric_index" of the question it belongs to (same year and number); use -1 when the question has no rubric in this list;
- an answer key / answer sheet / scoring file that covers many questions of one year -> goes in "answer_keys" (year 0 if it covers all years or the year is unknown), with "for_type": "mcq" for a multiple-choice answer table, "frq" for free-response answers or scoring guidelines of the whole year (including handwritten answers), "both" if it covers both;
- anything else (cover pages, whole exams containing many questions, notes) -> goes in "ignored".
For each question give: "year" (4-digit exam year, 0 if unknown), "number" (the question number as written, e.g. "3" or "2a"; "" if unknown), "type" ("mcq" multiple choice, "frq" free response, "unknown" if you cannot tell).
Use only what the file names and texts show; do not guess. Every index you use must be one of the indexes given. A file may appear in only one role. Reply in JSON.`;

async function snippetOf(fileId) {
  try {
    const row = db.prepare('SELECT stored_name FROM files WHERE id = ?').get(fileId);
    const text = await ai.extractPdfText(fs.readFileSync(files.pathFor(row.stored_name)), 'x');
    return text.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_CHARS);
  } catch (e) { return ''; }
}

async function withRetry(fn, stats) {
  let last;
  for (let i = 0; i < 3; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!(e && RETRYABLE.has(e.code))) throw e;
      if (stats) stats.retries = (stats.retries || 0) + 1;
      await sleep(RETRY_MS * (i + 1));
    }
  }
  throw last;
}

async function organizeJob(job) {
  const bank = db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(job.bank_id);
  if (!bank) return failJob(job, '题库已被删除。');
  const cfg = daily.aiConfig();
  if (!cfg) return failJob(job, 'AI 还没有配置，请先在“AI 评分设置”里填写，然后重新导入。');
  jobDiag(job.id, { organize: [] });
  const rows = db.prepare('SELECT * FROM bq_job_files WHERE job_id = ?').all(job.id).sort((a, b) => naturalSort(a.name, b.name));
  const mkQ = db.prepare(`INSERT INTO bq_questions (bank_id, job_id, year, number, qtype, question_file_id, rubric_file_id, source_name, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`);
  const setRole = db.prepare('UPDATE bq_job_files SET role = ?, year = ? WHERE id = ?');
  const draft = !!job.draft;
  const useExp = job.use_exp !== 0;
  const orgExp = useExp ? exp.promptBlock('organize', bank.subject || bank.name) : { text: '', ids: [] };
  const fileRules = useExp ? exp.rules(bank.subject || bank.name) : [];
  jobDiag(job.id, { experience: { used: useExp, hints: orgExp.ids, rules: fileRules.map((r) => r.id) } });
  const ruleHits = new Set();
  // 建题：普通导入直接建题；对话导入只记一条“草稿条目”，等管理员确认后再合并入库
  const emit = (f, rubricRow, year, number, qtype, src) => {
    if (draft) db.prepare('INSERT INTO bq_draft_items (job_id, qfile, rfile, year, number, qtype, src) VALUES (?, ?, ?, ?, ?, ?, ?)').run(job.id, f.id, rubricRow ? rubricRow.id : null, year, number, qtype, src);
    else mkQ.run(job.bank_id, job.id, year, number, qtype, f.file_id, rubricRow ? rubricRow.file_id : null, f.name.split('/').pop().slice(0, 200), now(), now());
  };
  try {
    for (let start = 0; start < rows.length; start += ORGANIZE_CHUNK) {
      const chunk = rows.slice(start, start + ORGANIZE_CHUNK);
      const lines = [];
      for (let i = 0; i < chunk.length; i++) lines.push(`[${i}] ${chunk[i].name} | text: ${await snippetOf(chunk[i].file_id) || '(none)'}`);
      const stats = { retries: 0 }, t0 = Date.now();
      const rec = { chunk: start / ORGANIZE_CHUNK + 1, files: chunk.length, emptySnippets: lines.filter((l) => l.endsWith('| text: (none)')).length, lines: lines.map((l) => l.slice(0, 260)) };
      let r;
      try {
        r = await withRetry(() => ai.askJson(cfg, { system: ORGANIZE_SYSTEM(bank.subject || bank.name) + orgExp.text, user: '<zip_files>\n' + lines.join('\n') + '\n</zip_files>', schema: ORGANIZE_SCHEMA, maxTokens: 8000 }), stats);
      } catch (e) {
        const org = (() => { try { return JSON.parse(db.prepare('SELECT diag FROM bq_jobs WHERE id = ?').get(job.id).diag).organize || []; } catch (x) { return []; } })();
        jobDiag(job.id, { organize: org.concat([Object.assign(rec, { ms: Date.now() - t0, retries: stats.retries, error: `${e && e.code ? e.code + ': ' : ''}${e && e.message}` })]) });
        throw e;
      }
      {
        const org = (() => { try { return JSON.parse(db.prepare('SELECT diag FROM bq_jobs WHERE id = ?').get(job.id).diag).organize || []; } catch (x) { return []; } })();
        jobDiag(job.id, { ai: { provider: r.provider, model: r.model }, organize: org.concat([Object.assign(rec, { ms: Date.now() - t0, retries: stats.retries, tokens: [r.inputTokens, r.outputTokens], raw: JSON.stringify(r.json).slice(0, 8000) })]) });
      }
      const used = new Set();
      const ok = (i) => Number.isInteger(i) && i >= 0 && i < chunk.length && !used.has(i);
      const res = r.json || {};
      for (const q of Array.isArray(res.questions) ? res.questions : []) {
        if (!q || !ok(q.question_index)) continue;
        used.add(q.question_index);
        let rubric = null;
        if (ok(q.rubric_index)) { rubric = chunk[q.rubric_index]; used.add(q.rubric_index); setRole.run('rubric', null, rubric.id); }
        const f = chunk[q.question_index];
        setRole.run('question', null, f.id);
        const year = Number.isInteger(q.year) && q.year >= 1990 && q.year <= 2100 ? q.year : null;
        let number = typeof q.number === 'string' ? q.number.trim().slice(0, 20) : '';
        const rg = rangeFromName(f.name);
        if (rg && q.type !== 'frq' && !/\d\s*[-–]\s*\d/.test(number)) number = `${rg.a}-${rg.b}`;
        emit(f, rubric, year, number, q.type === 'mcq' ? 'mcq' : 'frq', 'ai');
      }
      for (const k of Array.isArray(res.answer_keys) ? res.answer_keys : []) {
        if (!k || !ok(k.file_index)) continue;
        used.add(k.file_index);
        setRole.run('key', Number.isInteger(k.year) && k.year >= 1990 ? k.year : 0, chunk[k.file_index].id);
        db.prepare('UPDATE bq_job_files SET key_for = ? WHERE id = ?').run(['mcq', 'frq', 'both'].includes(k.for_type) ? k.for_type : 'mcq', chunk[k.file_index].id);
      }
      // 经验库里的“文件名规则”：AI 没认出来、但文件名符合规则的，由程序直接建题（并配评分标准）
      for (let i = 0; i < chunk.length && fileRules.length; i++) {
        if (used.has(i)) continue;
        const f = chunk[i];
        if (!/\.pdf$/i.test(f.name)) continue;
        const base = f.name.split('/').pop().replace(/\.pdf$/i, '').slice(0, 200);
        const rule = fileRules.find((r) => r.re.test(base));
        if (!rule) continue;
        const m = rule.re.exec(base);
        const ym = /(?:^|[^0-9])((?:19|20)\d\d)(?!\d)/.exec(f.name);
        const a1 = m && m[1] ? Number(m[1]) : null, b1 = m && m[2] ? Number(m[2]) : null;
        const number = a1 === null ? '' : (rule.type === 'mcq' && b1 && b1 > a1 && b1 - a1 < 30 ? `${a1}-${b1}` : String(a1));
        let rb = null;
        if (rule.rubric && a1 !== null) {
          const y = ym ? ym[1] : null;
          let rx = null; try { rx = new RegExp(rule.rubric.replace('{n}', String(a1)), 'i'); } catch (e) { rx = null; }
          const ri = rx ? chunk.findIndex((x, k) => k !== i && !used.has(k) && (!y || x.name.includes(y)) && rx.test(x.name)) : -1;
          if (ri >= 0) { rb = chunk[ri]; used.add(ri); setRole.run('rubric', null, rb.id); }
        }
        used.add(i); setRole.run('question', null, f.id); ruleHits.add(rule.id);
        emit(f, rb, ym ? Number(ym[1]) : null, number, rule.type, 'program');
      }
      for (let i = 0; i < chunk.length; i++) if (!used.has(i)) setRole.run('unmatched', null, chunk[i].id);
    }
  } catch (e) {
    return failJob(job, e instanceof ai.AiError ? e.message : 'AI 整理文件时出错了，请稍后重试。');
  }
  if (ruleHits.size) { exp.hit([...ruleHits]); jobDiag(job.id, { ruleHits: [...ruleHits] }); }
  if (orgExp.ids.length) exp.hit(orgExp.ids);
  if (draft) {
    const k = db.prepare('SELECT COUNT(*) AS n FROM bq_draft_items WHERE job_id = ?').get(job.id).n;
    db.prepare("UPDATE bq_jobs SET status = 'done', draft_state = 'review', message = TRIM(message || ' ' || ?), finished_at = ? WHERE id = ?").run(`AI 初步识别出 ${k} 道题，请在对话里检查。`, now(), job.id);
    return;
  }
  const n = db.prepare('SELECT COUNT(*) AS n FROM bq_questions WHERE job_id = ?').get(job.id).n;
  if (!n) return failJob(job, 'AI 没有从这些文件里识别出题目。请检查文件名和内容，或改为单题上传。');
  db.prepare("UPDATE bq_jobs SET status = 'analyzing' WHERE id = ?").run(job.id);
}

// “需要检查”的标记：没有知识点 / 没有年度 / 没有题号 / 选择题没有答案 / 答案是 AI 判断的 / FRQ 没有评分标准
function computeFlags(q) {
  const flags = [];
  if (!(Array.isArray(q.tags) ? q.tags : parseArr(q.tags)).length) flags.push('no_tags');
  if (!q.year) flags.push('no_year');
  if (!q.number) flags.push('no_number');
  const n = q.part_count || 1;
  if (q.qtype === 'mcq' && splitAnswers(q.answer_key, n).some((a) => !a)) flags.push('no_answer');
  if (q.qtype === 'mcq' && q.answer_source === 'ai') flags.push('answer_by_ai');
  if (q.qtype === 'frq' && !q.rubric_file_id) flags.push('no_rubric');
  if (q.qtype === 'frq' && !q.max_score) flags.push('no_max_score');
  if (q.qtype === 'mcq' && n > 1 && !q.parts_checked) flags.push('group_check');   // AI 认为是题组：请管理员核对小问数量
  return flags;
}

/* ---------- 逐题分析 ---------- */
const ANALYZE_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['mcq', 'frq'] },
    year: { type: 'integer' },
    number: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    answer: { type: 'string' },
    answers: { type: 'array', items: { type: 'string' } },
    part_count: { type: 'integer' },
    answer_found_in_pdf: { type: 'boolean' },
    max_score: { type: 'integer' },
    est_minutes: { type: 'integer' }
  },
  required: ['type', 'year', 'number', 'tags', 'answer', 'answers', 'part_count', 'answer_found_in_pdf', 'max_score', 'est_minutes'],
  additionalProperties: false
};
const ANALYZE_SYSTEM = (subject) => `You catalogue one ${subject || 'AP'} exam question for a question bank. You get the question PDF and, when available, its scoring guideline or an answer-key table (PDF).
Return:
- "type": "mcq" (multiple choice) or "frq" (free response).
- "year": the 4-digit exam year (use the hint if the PDF does not say; 0 if unknown). "number": the question number (e.g. "3", "2a"; "" if unknown). When the PDF holds several consecutive numbered multiple-choice questions, give the range as written, e.g. "58-59".
- "tags": 1 to ${MAX_TAGS_PER_QUESTION} knowledge points that the question really tests, copied EXACTLY from the given list, most relevant first. Never invent a tag. Prefer content topics; use at most 2 science-practice tags (those starting with "0.") and only when they are central to the question. Do not pad the list: use fewer tags when fewer apply.
- "part_count": how many separate sub-questions this PDF contains that belong together (a stimulus or passage followed by several consecutive multiple-choice questions, or a free-response question with parts (a), (b), (c)...). 1 when it is a single question. Do not split them: they stay one unit. IMPORTANT: a page (or two-column page) may also hold several INDEPENDENT numbered multiple-choice questions (for example questions 58 and 59 side by side, each with its own options (A)-(D)); count EVERY numbered multiple-choice question that appears in the PDF, so part_count is 2 there, and give "answers" for each in order. Scanned pages: look at the page image, not only the text.
- "answers": only when "type" is "mcq" and "part_count" is greater than 1: the correct option letter of each sub-question in order (exactly "part_count" letters, "" for one you cannot determine); otherwise [].
- "answer": for a single multiple-choice question, the correct option letter (A-E). First look for it in the PDFs given (answer key, scoring guideline, or marked in the question). If it is not there, work it out yourself with your own knowledge and set "answer_found_in_pdf" to false. For free-response questions use "" and false.
- "max_score": for a free-response question, the maximum raw points if the scoring guideline states it, otherwise 0.
- "est_minutes": whole minutes an average well-prepared AP student needs for the whole unit. Anchor on the real exam pace: about 1.5 minutes per multiple-choice question (2-3 when it has a graph, data table or calculation), and about 15 minutes for a typical free-response question (6-8 for a short 4-point one, 20-25 for a long 8-10 point one with a graph or experimental design). Count every sub-question.
Base everything on the documents. Reply in JSON.`;

// 没有 AI 估计时的规则估算：选择题每个小问 1.5 分钟；FRQ 按满分 × 1.6，没有满分按 15 分钟
function ruleMinutes(qtype, parts, maxScore) {
  if (qtype === 'mcq') return Math.max(1, Math.round((parts || 1) * 1.5));
  return Math.min(30, Math.max(6, maxScore ? Math.round(maxScore * 1.6) : 15));
}

// 一个 PDF 里有几道选择题：数文字里选项 “(A)” 出现了几次（每道题一个）。读不出文字（扫描件）返回 0
function countOptionSets(text) {
  const t = String(text || '');
  const a = (t.match(/\(A\)/g) || []).length;
  const b = a ? 0 : (t.match(/^\s*A[.)]\s+\S/gm) || []).length;
  const n = a || b;
  return n >= 1 && n <= 12 ? n : 0;
}
async function detectParts(bufs) {
  let n = 0;
  for (const buf of bufs) { try { n += countOptionSets(await ai.extractPdfText(buf, 'question')); } catch (e) { return 0; } }
  return n;
}

const analyzing = new Set();
async function analyzeQuestion(id) {
  const q = db.prepare('SELECT * FROM bq_questions WHERE id = ?').get(id);
  if (!q || analyzing.has(id)) return;
  analyzing.add(id);
  const dg = { at: now() };
  const saveDiag = () => { try { db.prepare('UPDATE bq_questions SET ai_diag = ? WHERE id = ?').run(JSON.stringify(dg), id); } catch (e) { /* 忽略 */ } };
  const fail = (msg) => { dg.error = String(msg).slice(0, 500); saveDiag(); return db.prepare("UPDATE bq_questions SET status = 'error', ai_error = ?, updated_at = ? WHERE id = ?").run(String(msg).slice(0, 500), now(), id); };
  try {
    db.prepare("UPDATE bq_questions SET status = 'analyzing', ai_error = '' WHERE id = ?").run(id);
    const bank = db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(q.bank_id);
    const cfg = daily.aiConfig();
    if (!bank) return fail('题库已被删除。');
    if (!cfg) return fail('AI 还没有配置，请管理员在“AI 评分设置”里填写。');
    const vocab = parseArr(bank.tags);
    const rd = (fid) => { const f = db.prepare('SELECT * FROM files WHERE id = ?').get(fid); return fs.readFileSync(files.pathFor(f.stored_name)); };
    let rubricId = q.rubric_file_id;
    if (!rubricId && q.job_id) { // 没有自己的评分标准：看看同一次导入里有没有同年的答案表
      const keys = db.prepare("SELECT * FROM bq_job_files WHERE job_id = ? AND role = 'key' AND key_for IN (?, 'both')").all(q.job_id, q.qtype === 'frq' ? 'frq' : 'mcq');
      const k = keys.find((x) => q.year && x.year === q.year) || keys.find((x) => !x.year);
      if (k) rubricId = k.file_id;
    }
    const jobRow = q.job_id ? db.prepare('SELECT use_exp FROM bq_jobs WHERE id = ?').get(q.job_id) : null;
    const anaExp = !jobRow || jobRow.use_exp !== 0 ? exp.promptBlock('analyze', bank.subject || bank.name) : { text: '', ids: [] };
    dg.experience = anaExp.ids;
    const pdfs = [{ label: 'Question', buf: rd(q.question_file_id) }];
    extraFiles(id, 'question').forEach((fid, i) => pdfs.push({ label: `Question (continued ${i + 1})`, buf: rd(fid) }));
    if (rubricId) pdfs.push({ label: 'Scoring guideline or answer key', buf: rd(rubricId) });
    extraFiles(id, 'rubric').forEach((fid, i) => pdfs.push({ label: `Scoring guideline (continued ${i + 1})`, buf: rd(fid) }));
    const rg = q.qtype === 'mcq' || !q.qtype ? rangeFromName(q.source_name) : null;
    const user = `<hints>\nfile name: ${q.source_name}\nyear hint: ${q.year || 'unknown'}\nnumber hint: ${q.number || 'unknown'}\ntype hint: ${q.qtype}${rg ? `\nsub-questions hint: the file name suggests ${rg.b - rg.a + 1} consecutive questions (${rg.a} to ${rg.b}) in this PDF` : ''}\n</hints>\n\n<knowledge_point_list>\n${vocab.join('\n')}\n</knowledge_point_list>`;
    let r;
    const stats = { retries: 0 }, t0 = Date.now();
    dg.sent = pdfs.map((p) => ({ label: p.label, bytes: p.buf.length }));
    dg.answerKeyFromJob = !q.rubric_file_id && !!rubricId;
    try {
      r = await withRetry(() => ai.askJsonPdf(cfg, { system: ANALYZE_SYSTEM(bank.subject || bank.name) + anaExp.text, user, pdfs, schema: ANALYZE_SCHEMA, maxTokens: 2000 }), stats);
    } catch (e) {
      dg.ms = Date.now() - t0; dg.retries = stats.retries; dg.errorCode = e && e.code; if (e && e.rawText) dg.raw = e.rawText;
      return fail(e instanceof ai.AiError ? e.message : 'AI 分析出错了，请稍后重试。');
    }
    const j = r.json || {};
    Object.assign(dg, { ms: Date.now() - t0, retries: stats.retries, provider: r.provider, model: r.model, mode: r.mode, textChars: r.textChars, tokens: [r.inputTokens, r.outputTokens], raw: r.rawText, aiTags: Array.isArray(j.tags) ? j.tags.slice(0, 20) : [] });
    const qtype = j.type === 'mcq' ? 'mcq' : j.type === 'frq' ? 'frq' : q.qtype;
    const year = q.year || (Number.isInteger(j.year) && j.year >= 1990 && j.year <= 2100 ? j.year : null);
    const number = q.number || (typeof j.number === 'string' ? j.number.trim().slice(0, 20) : '');
    const tags = matchTags(Array.isArray(j.tags) ? j.tags : [], vocab);
    dg.droppedTags = dg.aiTags.filter((g) => !matchTags([g], vocab).length);
    saveDiag();
    const aiParts = Number.isInteger(j.part_count) && j.part_count >= 1 && j.part_count <= 30 ? j.part_count : 1;
    const numRange = /^\s*(\d{1,3})(?:\s*[-–]\s*(\d{1,3}))?\s*$/.exec(number || '');
    const startNo = numRange ? Number(numRange[1]) : null;
    const rangeParts = qtype === 'mcq' ? (numRange && numRange[2] && Number(numRange[2]) > startNo && Number(numRange[2]) - startNo < 30 ? Number(numRange[2]) - startNo + 1 : rg ? rg.b - rg.a + 1 : null) : null;
    // 程序再数一遍 PDF 里的选项组：AI 常把“一页里两道互相独立的选择题”当成一道（管理员核对过的、文件名里有范围的不动）
    let optSets = 0;
    if (qtype === 'mcq' && !q.parts_checked && !rangeParts) { optSets = await detectParts([rd(q.question_file_id), ...extraFiles(id, 'question').map(rd)]); dg.optionSets = optSets; saveDiag(); }
    const parts = q.parts_checked ? (q.part_count || 1) : (rangeParts || Math.max(aiParts, optSets));   // 管理员核对过（或合并出来的）小问数量不被 AI 覆盖；文件名/题号里的范围优先于 AI
    let answer = '', source = '';
    if (qtype === 'mcq') {
      let list;
      if (parts > 1) list = (Array.isArray(j.answers) ? j.answers : []).slice(0, parts).map((x) => (String(x || '').trim().toUpperCase().match(/[A-E]/) || [''])[0]);
      else { const a = String(j.answer || '').trim().toUpperCase().match(/[A-E]/); list = [a ? a[0] : '']; }
      while (list.length < parts) list.push('');
      // 答案表里能直接读出文字（如 “1-5 ADDDC …”）时，以答案表为准，不靠 AI 的判断
      let fromKey = 0;
      if (rubricId && startNo !== null) {
        let keyText = '';
        try { keyText = await ai.extractPdfText(rd(rubricId), 'key'); } catch (e) { /* 扫描件读不出文字：交给 AI */ }
        const km = parseAnswerKey(keyText);
        dg.keyParsed = km.size;
        const conflicts = [];
        for (let i = 0; i < parts; i++) {
          const k = km.get(startNo + i);
          if (k) { if (list[i] && list[i] !== k) conflicts.push(`${startNo + i}: AI ${list[i]} / 答案表 ${k}`); list[i] = k; fromKey++; }
        }
        if (conflicts.length) dg.keyConflicts = conflicts;
      }
      if (list.some((x) => x)) {
        answer = parts > 1 ? list.join(',') : list[0];
        source = fromKey === parts || j.answer_found_in_pdf === true ? 'pdf' : 'ai';
      }
    }
    let maxScore = qtype === 'frq' && Number.isInteger(j.max_score) && j.max_score > 0 && j.max_score <= 100 ? j.max_score : null;
    if (qtype === 'frq' && !maxScore && (q.rubric_file_id || rubricId)) {   // AI 没给满分：从评分标准文字里找 “9 points”
      try {
        const rt = await ai.extractPdfText(rd(q.rubric_file_id || rubricId), 'rubric');
        const pm = /(\d{1,3})\s+points?\b/i.exec(rt.slice(0, 1500));
        if (pm && Number(pm[1]) >= 1 && Number(pm[1]) <= 100) { maxScore = Number(pm[1]); dg.maxScoreFromText = true; }
      } catch (e) { /* 读不出文字就留空 */ }
    }
    let est = Number.isInteger(j.est_minutes) && j.est_minutes >= 1 && j.est_minutes <= 60 ? j.est_minutes : 0;
    let estSource = est ? 'ai' : 'rule';
    if (!est) est = ruleMinutes(qtype, parts, maxScore);
    if (q.est_source === 'admin') { est = q.est_minutes; estSource = 'admin'; }   // 管理员改过的不覆盖
    const flags = computeFlags({ tags, year, number, qtype, part_count: parts, parts_checked: q.parts_checked || (rangeParts ? 1 : 0), answer_key: answer, answer_source: source, rubric_file_id: qtype === 'mcq' ? rubricId : (q.rubric_file_id || rubricId), max_score: maxScore });
    db.prepare(`UPDATE bq_questions SET qtype = ?, year = ?, number = ?, tags = ?, answer_key = ?, answer_source = ?, max_score = ?, rubric_file_id = ?, part_count = ?, est_minutes = ?, est_source = ?,
      status = 'done', flags = ?, ai_error = '', updated_at = ? WHERE id = ?`)
      .run(qtype, year, number, JSON.stringify(tags), answer, source, maxScore, qtype === 'mcq' ? rubricId : (q.rubric_file_id || rubricId), parts, est, estSource, JSON.stringify(flags), now(), id);
  } catch (e) {
    fail('分析出错了：' + (e && e.message ? e.message : e));
  } finally { analyzing.delete(id); }
}

/* ---------- 后台队列 ---------- */
let running = false;
function finishJobs() {
  for (const job of db.prepare("SELECT * FROM bq_jobs WHERE status = 'analyzing'").all()) {
    const open = db.prepare("SELECT COUNT(*) AS n FROM bq_questions WHERE job_id = ? AND status IN ('pending','analyzing')").get(job.id).n;
    if (open) continue;
    const bad = db.prepare("SELECT COUNT(*) AS n FROM bq_questions WHERE job_id = ? AND status = 'error'").get(job.id).n;
    const total = db.prepare('SELECT COUNT(*) AS n FROM bq_questions WHERE job_id = ?').get(job.id).n;
    const note = `${total} 道题已处理${bad ? `，其中 ${bad} 道分析失败（可在题目列表里“重新分析”）` : ''}。`;
    db.prepare("UPDATE bq_jobs SET status = 'done', message = TRIM(message || ' ' || ?), finished_at = ? WHERE id = ?").run(note, now(), job.id);
  }
}
async function loop() {
  try {
    for (;;) {
      const job = db.prepare("SELECT * FROM bq_jobs WHERE status IN ('queued','extracting','organizing') ORDER BY id LIMIT 1").get();
      if (job) {
        if (job.status === 'organizing') await organizeJob(job); else await extractJob(job);
        continue;
      }
      const batch = db.prepare("SELECT id FROM bq_questions WHERE status = 'pending' ORDER BY id LIMIT ?").all(ANALYZE_PARALLEL);
      if (batch.length) { await Promise.all(batch.map((b) => analyzeQuestion(b.id))); finishJobs(); continue; }
      finishJobs();
      break;
    }
  } catch (e) { console.error('题库后台任务出错：', e && e.message); } finally {
    running = false;
    const more = db.prepare("SELECT 1 FROM bq_jobs WHERE status IN ('queued','extracting','organizing') UNION ALL SELECT 1 FROM bq_questions WHERE status = 'pending' LIMIT 1").get();
    if (more && !stopped) setTimeout(kick, 1000); // 万一中途出了异常，稍后再接着做
  }
}
let stopped = false;
function kick() { if (running || stopped) return; running = true; setImmediate(loop); }
// 服务器启动时：上次没做完的接着做
function resume() {
  try { // 清理中断的上传留下的临时文件
    for (const f of fs.readdirSync(config.uploadDir)) {
      if (/^upload-[a-f0-9]+\.tmp$/.test(f) && Date.now() - fs.statSync(path.join(config.uploadDir, f)).mtimeMs > 3600000) fs.unlinkSync(path.join(config.uploadDir, f));
    }
  } catch (e) { /* 忽略 */ }
  db.prepare("UPDATE bq_questions SET status = 'pending' WHERE status = 'analyzing'").run();
  kick();
}

/* ---------- 题目增删改 ---------- */
function addSingle(bankId, fileId, sourceName, actor) {
  const id = Number(db.prepare(`INSERT INTO bq_questions (bank_id, question_file_id, source_name, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)`).run(bankId, fileId, String(sourceName).slice(0, 200), now(), now()).lastInsertRowid);
  audit(actor, 'bank_add_question', String(bankId), `#${id}`);
  kick();
  return id;
}
function reanalyze(id) {
  db.prepare("UPDATE bq_questions SET status = 'pending', ai_error = '', updated_at = ? WHERE id = ? AND status IN ('done','error')").run(now(), id);
  kick();
}

module.exports = { countOptionSets, snippetOf, withRetry, detectParts, rangeFromName, parseAnswerKey, computeFlags, splitAnswers, extraFiles, AP_BIO_TAGS, cleanTagList, matchTags, parseArr, questionView, createJob, addSingle, reanalyze, resume, kick, zipPathFor, naturalSort, stop() { stopped = true; } };
