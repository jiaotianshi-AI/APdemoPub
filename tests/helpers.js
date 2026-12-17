const path = require("path");
const PASSWORD = "E2e-Passw0rd!";
const state = (role) => path.join(__dirname, ".auth", role + ".json");
const ANON = { cookies: [], origins: [] };
// API 请求默认头（服务器要求写操作带 X-Requested-With）
const H = { "X-Requested-With": "apdemo" };
let counter = 0;
const uid = (prefix) => `${prefix}_${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
module.exports = { PASSWORD, state, ANON, H, uid };

// ---- 直接往测试数据库里建账号（只用于测试）----
async function makeUser(type, prefix, subject) {
  const { db } = require("../server/db");
  const auth = require("../server/auth");
  const name = uid(prefix || type.slice(0, 3));
  const hash = await auth.hashPassword(PASSWORD);
  const info = db.prepare("INSERT INTO accounts (username, username_key, type, password_hash, must_change_password, subject, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)")
    .run(name, name.toLowerCase(), type, hash, subject || null, new Date().toISOString());
  return { id: Number(info.lastInsertRowid), username: name };
}
function linkSupervisor(supId, studentId) {
  const { db } = require("../server/db");
  db.prepare("INSERT OR IGNORE INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)").run(supId, studentId);
}
async function loginCtx(playwright, baseURL, username) {
  const ctx = await playwright.request.newContext({ baseURL, storageState: ANON });
  const res = await ctx.post("/api/login", { headers: H, data: { username, password: PASSWORD } });
  if (!res.ok()) throw new Error("登录失败 " + username + " " + res.status());
  return ctx;
}
// 最小的 PDF（只需要以 %PDF- 开头；内容不同便于区分）
const pdf = (text) => Buffer.from(`%PDF-1.4\n% ${text}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
// 带真实文字的最小 PDF（Helvetica 单页），用于 DeepSeek 等“只能读文字”的模式（服务器会用 unpdf 提取文字）
function textPdf(text) {
  const esc = String(text).replace(/[\\()]/g, "\\$&");
  const stream = `BT /F1 12 Tf 50 700 Td (${esc}) Tj ET`;
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n"; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
async function uploadPdf(ctx, name, text, opts) {
  const res = await ctx.post("/api/supervisor/files", {
    headers: { ...H, "Content-Type": "application/pdf", "X-File-Name": encodeURIComponent(name) },
    data: opts && opts.real ? textPdf(text || name) : pdf(text || name)
  });
  if (res.status() !== 201) throw new Error("上传失败 " + res.status() + " " + (await res.text()));
  return (await res.json()).file;
}
// 给一场测试的每道题都打分（scores 按题号顺序），返回 PATCH 的响应
async function gradeAll(ctx, assessment, scores, extra) {
  const questions = assessment.questionFiles.map((q, i) => ({ questionFileId: q.id, score: scores[i], ...(extra && extra[i] ? extra[i] : {}) }));
  return ctx.patch(`/api/supervisor/assessments/${assessment.id}`, { headers: H, data: { questions } });
}
// 写作学生：科目 Writing、年级、每天 00:00 起可写（任何时候都可写）、若干题目。只用于测试。
async function makeWritingStudent({ prompts = ["My best day", "My pet", "A trip I remember"], time = "00:00", days = 127, grade = "4", startDate = "2000-01-01", schedule = true } = {}) {
  const { db } = require("../server/db");
  const u = await makeUser("student", "wr", "Writing");
  db.prepare("UPDATE accounts SET grade = ? WHERE id = ?").run(grade, u.id);
  if (schedule) db.prepare("INSERT INTO writing_schedules (student_id, time_of_day, days, paused, start_date, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(u.id, time, days, startDate, new Date().toISOString());
  const ins = db.prepare("INSERT INTO writing_prompts (student_id, title, hint, created_at) VALUES (?, ?, ?, ?)");
  prompts.forEach((t, i) => ins.run(u.id, t, i === 0 ? "Who, where, why?" : null, new Date().toISOString()));
  return u;
}
// 直接往数据库里放一个题库和几道已分析完成的题（题号 = 文件名去掉 .pdf；FRQ，年度 2031；rubric=true 时附带评分标准 PDF）
function seedBank(names, { rubric = false, type = "frq" } = {}) {
  const { db } = require("../server/db");
  const files = require("../server/files");
  const now = new Date().toISOString();
  const bankName = uid("bank");
  const bankId = Number(db.prepare("INSERT INTO bq_banks (name, subject, tags, created_by, created_at) VALUES (?, 'AP Biology', '[]', 'test', ?)").run(bankName, now).lastInsertRowid);
  const questions = names.map((n) => {
    const fid = files.saveBuffer(pdf(n), n, null);
    const rid = rubric ? files.saveBuffer(pdf("rubric " + n), "rubric-" + n, null) : null;
    const number = n.replace(/\.pdf$/i, "");
    const id = Number(db.prepare("INSERT INTO bq_questions (bank_id, year, number, qtype, question_file_id, rubric_file_id, tags, answer_key, max_score, status, created_at, updated_at) VALUES (?, 2031, ?, ?, ?, ?, '[]', ?, 8, 'done', ?, ?)").run(bankId, number, type, fid, rid, type === "mcq" ? "A" : "", now, now).lastInsertRowid);
    return { id, number, fileId: fid, rubricId: rid, name: n };
  });
  return { bankId, bankName, questions };
}
module.exports = Object.assign(module.exports, { seedBank, makeWritingStudent, makeUser, linkSupervisor, loginCtx, pdf, textPdf, uploadPdf, gradeAll });
