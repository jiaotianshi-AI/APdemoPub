'use strict';
// 题库测试：学生提交后，自动用 AI 给“来自题库”的题评分（FRQ 按题库里的官方评分标准，选择题由程序判对错），
// 结果和“AI 评分试验”同一格式（英文，含薄弱知识点和推荐练习题），存进 bq_ai_results，家长打开测试就能看到。
// 只处理屏幕输入作答（学生输入了文字）的题；纸质作答没有文字，不自动评分。不会改动家长给的 1–5 分评分。
const { db } = require('./db');
const attempts = require('./attempts');
const grading = require('./bank-grading');
const ai = require('./ai');

const now = () => new Date().toISOString();
const queue = [];
let running = false;

// 这场测试里，哪些题库题的“主题目文件”在测试里：[{ question(行), files: 测试里属于这道题的文件 id（按顺序）}]
function bankItems(assessmentId) {
  const inTest = attempts.questionFiles(assessmentId).map((q) => q.id);
  const out = [];
  for (const q of db.prepare("SELECT * FROM bq_questions WHERE question_file_id IN (" + (inTest.length ? inTest.map(() => '?').join(',') : 'NULL') + ')').all(...inTest)) {
    const extra = db.prepare("SELECT file_id FROM bq_question_files WHERE question_id = ? AND kind = 'question' ORDER BY pos").all(q.id).map((r) => r.file_id);
    out.push({ question: q, files: [q.question_file_id, ...extra].filter((f) => inTest.includes(f)) });
  }
  return out;
}

function onSubmitted(assessmentId) {
  const att = attempts.getAttempt(assessmentId);
  if (!att || !att.submitted_at || att.method !== 'typed') return;
  const items = bankItems(assessmentId);
  if (!items.length) return;
  const t = now();
  const ins = db.prepare("INSERT OR IGNORE INTO bq_ai_results (assessment_id, bank_question_id, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)");
  for (const it of items) { ins.run(assessmentId, it.question.id, t, t); enqueue(assessmentId, it.question.id); }
}

function enqueue(assessmentId, qid) {
  if (!queue.some((x) => x.a === assessmentId && x.q === qid)) queue.push({ a: assessmentId, q: qid });
  pump();
}
async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      try { await runOne(job.a, job.q); } catch (e) { console.error('autograde job:', e && e.message); }
    }
  } finally { running = false; }
}

const save = (a, q, status, patch) => db.prepare('UPDATE bq_ai_results SET status = ?, result = ?, error = ?, model = ?, updated_at = ? WHERE assessment_id = ? AND bank_question_id = ?')
  .run(status, patch.result || '', patch.error || '', patch.model || '', now(), a, q);

async function runOne(assessmentId, qid) {
  const row = db.prepare('SELECT * FROM bq_ai_results WHERE assessment_id = ? AND bank_question_id = ?').get(assessmentId, qid);
  if (!row || (row.status !== 'pending' && row.status !== 'running')) return;
  const att = attempts.getAttempt(assessmentId);
  const item = bankItems(assessmentId).find((x) => x.question.id === qid);
  if (!att || !item) return save(assessmentId, qid, 'error', { error: 'This question is no longer part of the test.' });
  save(assessmentId, qid, 'running', {});
  const q0 = item.question;
  const answers = attempts.answersOf(att.id);
  const texts = item.files.map((f) => String(answers[f] || '').trim());
  // 选择题：只取独立的选项字母（C、(C)、"The answer is C" 都行），多个文件的题组按顺序合并
  const letters = (t) => (String(t).match(/(?<![A-Za-z])[A-Ea-e](?![A-Za-z])/g) || []).join(',');
  const answerText = q0.qtype === 'mcq' ? texts.map(letters).filter(Boolean).join(',') : item.files.length > 1 ? item.files.map((f, i) => (texts[i] ? `Part ${i + 1}:\n${texts[i]}` : '')).filter(Boolean).join('\n\n') : (texts[0] || '');
  const q = item.question;
  const bankRow = db.prepare('SELECT * FROM bq_banks WHERE id = ?').get(q.bank_id);
  if (!answerText.trim()) {
    // 学生没写任何内容：直接 0 分，不花 AI 费用
    const v = require('./bank').questionView(q);
    const result = { kind: q.qtype, score: 0, maxScore: q.qtype === 'mcq' ? v.partCount : (q.max_score || null), official: true, parts: [], criteria: [], feedback: 'No answer was submitted for this question.', weakPoints: [], recommendations: [], noAnswer: true };
    return save(assessmentId, qid, 'ok', { result: JSON.stringify(result) });
  }
  try {
    const result = await grading.grade({ question: q, bankRow, answerText, answerPdf: null });
    save(assessmentId, qid, 'ok', { result: JSON.stringify(result), model: result.model || '' });
  } catch (e) {
    const msg = (e instanceof ai.AiError || (e && e.status && e.code)) ? e.message : 'AI grading failed. Please try again later.';
    save(assessmentId, qid, 'error', { error: String(msg).slice(0, 500) });
  }
}

// 家长重试（失败的，或想重新评一次）
function retry(assessmentId, qid) {
  const t = now();
  const r = db.prepare("UPDATE bq_ai_results SET status = 'pending', error = '', updated_at = ? WHERE assessment_id = ? AND bank_question_id = ? AND status IN ('error','ok')").run(t, assessmentId, qid);
  if (r.changes) enqueue(assessmentId, qid);
  return r.changes > 0;
}

// 给家长页：这场测试每道题库题的评分状态和结果
function reportsOf(assessmentId) {
  return db.prepare(`SELECT r.*, q.year, q.number, q.qtype, q.question_file_id FROM bq_ai_results r JOIN bq_questions q ON q.id = r.bank_question_id
    LEFT JOIN assessment_files af ON af.assessment_id = r.assessment_id AND af.file_id = q.question_file_id AND af.role = 'question'
    WHERE r.assessment_id = ? ORDER BY af.position, q.question_file_id`).all(assessmentId).map((r) => ({
    bankQuestionId: r.bank_question_id, questionFileId: r.question_file_id, year: r.year, number: r.number, type: r.qtype,
    status: r.status, error: r.error, model: r.model, updatedAt: r.updated_at, result: r.status === 'ok' && r.result ? JSON.parse(r.result) : null
  }));
}
const summaryOf = (assessmentId) => {
  const c = { total: 0, ok: 0, pending: 0, error: 0 };
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM bq_ai_results WHERE assessment_id = ? GROUP BY status').all(assessmentId)) {
    c.total += r.n; if (r.status === 'ok') c.ok += r.n; else if (r.status === 'error') c.error += r.n; else c.pending += r.n;
  }
  return c;
};

// 服务重启后，把没做完的继续做
function resume() {
  for (const r of db.prepare("SELECT assessment_id, bank_question_id FROM bq_ai_results WHERE status IN ('pending','running')").all()) {
    db.prepare("UPDATE bq_ai_results SET status = 'pending' WHERE assessment_id = ? AND bank_question_id = ?").run(r.assessment_id, r.bank_question_id);
    enqueue(r.assessment_id, r.bank_question_id);
  }
}

module.exports = { onSubmitted, retry, reportsOf, summaryOf, resume };
