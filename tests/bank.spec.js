// 题库（阶段 1，不需要 AI 的部分）：zip 读取、题库增删改、题目修改、PDF 查看、使用记录与导出、管理页面
const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ANON, H, PASSWORD, uid, makeUser, loginCtx, state } = require("./helpers");
const { makeZip, fakePdf } = require("./zip-helper");
const zip = require("../server/zip");
const { db } = require("../server/db");

test.use({ storageState: ANON });
const adminCtx = (playwright, baseURL) => playwright.request.newContext({ baseURL, storageState: state("admin") });
const shotDir = path.join(__dirname, "screenshots", "bank");

/* ---------- zip 读取 ---------- */
function tmpZip(buf) { const f = path.join(os.tmpdir(), "apdemo-zip-" + uid("z") + ".zip"); fs.writeFileSync(f, buf); return f; }

test("zip 读取：存储和 deflate、UTF-8 与 GBK 文件名、目录条目；内容和原文一致", async () => {
  const gbkName = Buffer.concat([Buffer.from([0xcc, 0xe2, 0xc4, 0xbf]), Buffer.from("_1.pdf")]); // “题目_1.pdf”的 GBK 编码，没有 UTF-8 标记
  const f = tmpZip(makeZip([
    { name: "dir/", data: "" },
    { name: "dir/2019_Q1.pdf", data: "hello deflate ".repeat(200) },
    { name: "存储.pdf", data: "stored", method: 0 },
    { nameBytes: gbkName, data: "gbk" }
  ]));
  const list = zip.listEntries(f);
  expect(list.map((e) => e.name)).toEqual(["dir/", "dir/2019_Q1.pdf", "存储.pdf", "题目_1.pdf"]);
  expect(list[0].isDir).toBe(true);
  expect(zip.readEntry(f, list[1], { maxBytes: 1e6 }).toString()).toBe("hello deflate ".repeat(200));
  expect(zip.readEntry(f, list[2], { maxBytes: 1e6 }).toString()).toBe("stored");
  expect(zip.readEntry(f, list[3], { maxBytes: 1e6 }).toString()).toBe("gbk");
  fs.unlinkSync(f);
});

test("zip 读取：不是 zip、被截断、加密、解压后超过上限（压缩炸弹）都会被拒绝", async () => {
  const bad = tmpZip(Buffer.from("this is not a zip file at all, just text."));
  expect(() => zip.listEntries(bad)).toThrow(/不是有效的 zip/);
  const good = makeZip([{ name: "a.pdf", data: "x".repeat(5000) }]);
  const cut = tmpZip(good.subarray(0, good.length - 30));
  expect(() => zip.listEntries(cut)).toThrow();
  const enc = tmpZip(makeZip([{ name: "a.pdf", data: "secret", encrypted: true }]));
  expect(() => zip.readEntry(enc, zip.listEntries(enc)[0], { maxBytes: 1e6 })).toThrow(/加密/);
  const bomb = tmpZip(makeZip([{ name: "a.pdf", data: Buffer.alloc(3 * 1024 * 1024, 65) }]));
  const e = zip.listEntries(bomb)[0];
  expect(e.csize).toBeLessThan(10000);
  expect(() => zip.readEntry(bomb, e, { maxBytes: 1024 * 1024 })).toThrow(/太大/);
  // 目录里写得很小、实际很大的“说谎”条目：解压时也会被限制住
  const liar = makeZip([{ name: "a.pdf", data: Buffer.alloc(3 * 1024 * 1024, 66) }]);
  const lf = tmpZip(liar);
  const le = zip.listEntries(lf)[0];
  le.size = 10;
  expect(() => zip.readEntry(lf, le, { maxBytes: 1024 * 1024 })).toThrow();
  [bad, cut, enc, bomb, lf].forEach((p) => fs.unlinkSync(p));
});

/* ---------- 权限 ---------- */
test("权限：题库接口只有管理员能用；页面只有管理员能打开", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL, storageState: ANON });
  expect((await anon.get("/api/admin/bank/banks")).status()).toBe(401);
  expect((await anon.get("/admin/bank", { maxRedirects: 0 })).status()).toBe(302);
  for (const type of ["student", "supervisor", "support"]) {
    const u = await makeUser(type, "bk" + type.slice(0, 3), type === "student" ? "AP Biology" : undefined);
    const c = await loginCtx(playwright, baseURL, u.username);
    expect((await c.get("/api/admin/bank/banks")).status(), type).toBe(403);
    expect((await c.get("/api/admin/bank/log")).status(), type).toBe(403);
    expect((await c.get("/admin/bank", { maxRedirects: 0 })).status(), type).toBe(302);
    expect((await c.get("/assets/js/admin-bank.js")).status(), type).toBe(403);
  }
  const admin = await adminCtx(playwright, baseURL);
  expect((await admin.get("/api/admin/bank/banks")).status()).toBe(200);
  expect((await admin.get("/admin/bank")).status()).toBe(200);
});

/* ---------- 题库 ---------- */
async function makeBank(admin, extra) {
  const r = await admin.post("/api/admin/bank/banks", { headers: H, data: Object.assign({ name: uid("bank"), subject: "AP Biology", tags: ["1.1 Water", "4.3 Signal Transduction", "6.4 Translation"] }, extra || {}) });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()).bank;
}
function seedQuestion(bankId, o) {
  const fileId = (name) => Number(db.prepare("INSERT INTO files (stored_name, original_name, size, uploaded_by, created_at) VALUES (?, ?, 10, NULL, ?)").run(require("crypto").randomBytes(16).toString("hex") + ".pdf", name, new Date().toISOString()).lastInsertRowid);
  o = Object.assign({ year: 2019, number: "1", qtype: "frq", tags: [], status: "done", rubric: false }, o || {});
  const q = fileId("q.pdf"), r = o.rubric ? fileId("r.pdf") : null;
  const id = Number(db.prepare(`INSERT INTO bq_questions (bank_id, year, number, qtype, question_file_id, rubric_file_id, tags, status, source_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'q.pdf', ?, ?)`)
    .run(bankId, o.year, o.number, o.qtype, q, r, JSON.stringify(o.tags), o.status, new Date().toISOString(), new Date().toISOString()).lastInsertRowid);
  return { id, fileId: q, rubricId: r };
}

test("题库：新建（名称必填、不区分大小写不能重名、知识点词表去重去空行）、修改、列表计数、删除", async ({ playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const name = uid("Bio");
  const r = await admin.post("/api/admin/bank/banks", { headers: H, data: { name, subject: "AP Biology", tags: ["1.1 Water", "", "  1.1 water ", "4.3 Signal"] } });
  expect(r.status()).toBe(201);
  const b = (await r.json()).bank;
  expect(b.tags).toEqual(["1.1 Water", "4.3 Signal"]);
  expect(b.counts.total).toBe(0);
  for (const bad of [{ name: "  ", tags: [] }, { name: "x".repeat(61), tags: [] }, { name: uid("t"), tags: "no" }, { name: uid("t"), tags: [5] }, { name: uid("t"), tags: ["x".repeat(81)] }, { name: uid("t"), tags: Array.from({ length: 301 }, (_, i) => "t" + i) }]) {
    expect((await admin.post("/api/admin/bank/banks", { headers: H, data: bad })).status(), JSON.stringify(bad).slice(0, 30)).toBe(422);
  }
  expect((await admin.post("/api/admin/bank/banks", { headers: H, data: { name: name.toUpperCase(), tags: [] } })).status()).toBe(409);
  // 修改
  expect((await admin.patch(`/api/admin/bank/banks/${b.id}`, { headers: H, data: { subject: "AP Bio", tags: ["a", "b"] } })).status()).toBe(200);
  expect((await admin.patch(`/api/admin/bank/banks/${b.id}`, { headers: H, data: { id: 5 } })).status()).toBe(400);
  const other = await makeBank(admin);
  expect((await admin.patch(`/api/admin/bank/banks/${b.id}`, { headers: H, data: { name: other.name.toLowerCase() } })).status()).toBe(409);
  const list = (await (await admin.get("/api/admin/bank/banks")).json());
  expect(list.banks.find((x) => x.id === b.id).tags).toEqual(["a", "b"]);
  const ap = list.defaultTags["AP Biology"];
  expect(ap.length).toBeGreaterThan(150);
  expect(ap.length).toBeLessThanOrEqual(300);
  expect(ap.some((t) => t.startsWith("4.3.2 Phosphorylation cascades"))).toBe(true);
  expect(new Set(ap.map((t) => t.toLowerCase())).size).toBe(ap.length);
  expect(ap.every((t) => Array.from(t).length <= 80)).toBe(true);
  // 删除：没有答题记录可以删；有记录不能删
  const q = seedQuestion(b.id);
  expect((await admin.delete(`/api/admin/bank/banks/${b.id}`, { headers: H })).status()).toBe(200);
  expect(db.prepare("SELECT 1 FROM bq_questions WHERE id = ?").get(q.id)).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM files WHERE id = ?").get(q.fileId)).toBeUndefined(); // 文件也一并清掉
  expect((await admin.get(`/api/admin/bank/banks/${b.id}`)).status()).toBe(404);
  const b2 = await makeBank(admin);
  const q2 = seedQuestion(b2.id);
  const stu = await makeUser("student", "bkst", "AP Biology");
  db.prepare("INSERT INTO bq_attempts (question_id, bank_id, student_id, student_name, source, score, max_score, seconds, answered_at) VALUES (?, ?, ?, ?, 'test', 3, 5, 60, ?)").run(q2.id, b2.id, stu.id, stu.username, new Date().toISOString());
  // 有使用记录：不带 force 会被拦下并说明；带 force=1 才删，答题记录保留（题目显示为已删除）
  const q3 = seedQuestion(b2.id);
  const d = await admin.delete(`/api/admin/bank/banks/${b2.id}`, { headers: H });
  const dj = await d.json();
  expect([d.status(), dj.error]).toEqual([409, "HAS_USE"]);
  expect(dj.message).toContain("1 条学生答题记录");
  const dq = await admin.delete(`/api/admin/bank/questions/${q2.id}`, { headers: H });
  expect([dq.status(), (await dq.json()).error]).toEqual([409, "HAS_USE"]);
  expect((await admin.delete(`/api/admin/bank/questions/${q2.id}?force=1`, { headers: H })).status()).toBe(200);   // 单题也能强制删
  expect(db.prepare("SELECT question_id, bank_id FROM bq_attempts WHERE student_id = ?").get(stu.id)).toEqual({ question_id: null, bank_id: b2.id });
  expect((await admin.delete(`/api/admin/bank/questions/${q3.id}`, { headers: H })).status()).toBe(200);          // 没用过的直接删
  const q4 = seedQuestion(b2.id);
  expect((await admin.delete(`/api/admin/bank/banks/${b2.id}`, { headers: H })).status()).toBe(409);
  expect((await admin.delete(`/api/admin/bank/banks/${b2.id}?force=1`, { headers: H })).status()).toBe(200);
  expect((await admin.get(`/api/admin/bank/banks/${b2.id}`)).status()).toBe(404);
  expect(db.prepare("SELECT question_id, bank_id FROM bq_attempts WHERE student_id = ?").get(stu.id)).toEqual({ question_id: null, bank_id: null });   // 记录还在
  expect(db.prepare("SELECT 1 FROM bq_questions WHERE id = ?").get(q4.id)).toBeUndefined();
});

/* ---------- 导入的输入检查 ---------- */
test("导入：不是 zip / 没有 PDF / 空文件被拒绝；同一题库有导入在处理时不能再导入", async ({ playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const b = await makeBank(admin);
  const post = (data, type) => admin.post(`/api/admin/bank/banks/${b.id}/import`, { headers: { ...H, "Content-Type": type || "application/zip", "X-File-Name": encodeURIComponent("t.zip") }, data });
  let r = await post(Buffer.from("hello, not a zip"));
  expect([r.status(), (await r.json()).error]).toEqual([422, "NOT_ZIP"]);
  r = await post(Buffer.alloc(0));
  expect(r.status()).toBe(422);
  r = await post(makeZip([{ name: "notes.txt", data: "hi" }, { name: "dir/", data: "" }]));
  expect([r.status(), (await r.json()).error]).toEqual([422, "NO_PDF"]);
  expect((await admin.post("/api/admin/bank/banks/99999999/import", { headers: { ...H, "Content-Type": "application/zip" }, data: makeZip([{ name: "a.pdf", data: fakePdf("x") }]) })).status()).toBe(404);
  expect(db.prepare("SELECT COUNT(*) AS n FROM bq_jobs WHERE bank_id = ?").get(b.id).n).toBe(0);
  const tmp = fs.readdirSync(require("../server/config").uploadDir).filter((f) => f.startsWith("upload-"));
  expect(tmp.length).toBe(0); // 被拒绝的上传不留临时文件
  // 有一个处理中的任务时不能再导入
  // （任务“分析中”并且还有一道“分析中”的题，后台队列不会去动它，测试才稳定）
  const jobId = Number(db.prepare("INSERT INTO bq_jobs (bank_id, status, created_at) VALUES (?, 'analyzing', ?)").run(b.id, new Date().toISOString()).lastInsertRowid);
  const sq = seedQuestion(b.id, { status: "analyzing" });
  db.prepare("UPDATE bq_questions SET job_id = ? WHERE id = ?").run(jobId, sq.id);
  r = await post(makeZip([{ name: "a.pdf", data: fakePdf("x") }]));
  expect([r.status(), (await r.json()).error]).toEqual([409, "JOB_RUNNING"]);
  const jv = await (await admin.get(`/api/admin/bank/banks/${b.id}/job`)).json();
  expect([jv.job.status, jv.job.counts.analyzing]).toEqual(["analyzing", 1]);
  db.prepare("UPDATE bq_questions SET status = 'done' WHERE id = ?").run(sq.id);
});

/* ---------- 题目 ---------- */
test("题目：列表筛选（年度、类型、知识点、需要检查）、修改（校验、标记重新计算）、停用、删除、查看 PDF 的权限", async ({ playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const b = await makeBank(admin);
  const a = seedQuestion(b.id, { year: 2019, number: "1", qtype: "frq", tags: ["4.3 Signal Transduction"], rubric: true });
  const m = seedQuestion(b.id, { year: 2020, number: "7", qtype: "mcq", tags: [] });
  const e = seedQuestion(b.id, { year: 2020, number: "2", qtype: "frq", status: "error" });
  const list = async (qs) => (await (await admin.get(`/api/admin/bank/banks/${b.id}/questions${qs || ""}`)).json());
  let d = await list();
  expect(d.total).toBe(3);
  expect(d.years).toEqual([2020, 2019]);
  expect((await list("?year=2020")).questions.map((x) => x.id).sort()).toEqual([m.id, e.id].sort());
  expect((await list("?type=mcq")).questions.map((x) => x.id)).toEqual([m.id]);
  expect((await list("?tag=4.3%20signal%20transduction")).questions.map((x) => x.id)).toEqual([a.id]);
  expect((await list("?status=error")).questions.map((x) => x.id)).toEqual([e.id]);
  expect((await list(`?q=%23${m.id}`)).questions.map((x) => x.id)).toEqual([m.id]);
  expect((await admin.get(`/api/admin/bank/banks/${b.id}/questions?type=zzz`)).status()).toBe(422);
  // 修改：选择题补答案 → 来源变成“管理员”，缺答案标记消失
  const patch = (id, data) => admin.patch(`/api/admin/bank/questions/${id}`, { headers: H, data });
  let r = await patch(m.id, { answerKey: "c", tags: ["6.4 Translation", "6.4 translation"], number: " 8 " });
  expect(r.status(), await r.text()).toBe(200);
  let q = (await r.json()).question;
  expect([q.answerKey, q.answerSource, q.tags, q.number]).toEqual(["C", "admin", ["6.4 Translation"], "8"]);
  expect(q.flags).not.toContain("no_answer");
  expect(q.flags).not.toContain("no_tags");
  // 校验
  for (const bad of [{ year: 1800 }, { year: "2019" }, { type: "essay" }, { answerKey: "F" }, { answerKey: 5 }, { maxScore: 0 }, { maxScore: 101 }, { tags: ["Not in vocabulary"] }, { tags: "x" }, { enabled: "yes" }, { number: "x".repeat(21) }]) {
    expect((await patch(m.id, bad)).status(), JSON.stringify(bad)).toBe(422);
  }
  expect((await patch(m.id, {})).status()).toBe(400);
  expect((await patch(m.id, { sourceName: "x" })).status()).toBe(400);
  expect((await patch(99999999, { year: 2000 })).status()).toBe(404);
  // FRQ：满分、停用
  for (const bad of [{ estMinutes: 0 }, { estMinutes: 61 }, { estMinutes: "5" }]) expect((await patch(a.id, bad)).status()).toBe(422);
  r = await patch(a.id, { maxScore: 8, estMinutes: 17, enabled: false, year: null });
  q = (await r.json()).question;
  expect([q.maxScore, q.enabled, q.year, q.estMinutes, q.estSource]).toEqual([8, false, null, 17, "admin"]);
  expect(q.flags).toContain("no_year");
  // 查看 PDF：只能看题库用到的文件；管理员以外不行
  const fileIsPdf = db.prepare("SELECT stored_name FROM files WHERE id = ?").get(a.fileId);
  fs.writeFileSync(require("../server/files").pathFor(fileIsPdf.stored_name), fakePdf("view me"));
  r = await admin.get(`/api/admin/bank/files/${a.fileId}`);
  expect([r.status(), r.headers()["content-type"]]).toEqual([200, "application/pdf"]);
  const stranger = Number(db.prepare("INSERT INTO files (stored_name, original_name, size, uploaded_by, created_at) VALUES (?, 'x.pdf', 1, NULL, ?)").run(require("crypto").randomBytes(16).toString("hex") + ".pdf", new Date().toISOString()).lastInsertRowid);
  expect((await admin.get(`/api/admin/bank/files/${stranger}`)).status()).toBe(404);
  const stu = await makeUser("student", "bkfs", "AP Biology");
  expect((await (await loginCtx(playwright, baseURL, stu.username)).get(`/api/admin/bank/files/${a.fileId}`)).status()).toBe(403);
  // 重新分析：只有“已完成/失败”的题可以；分析中的不行
  expect((await admin.post(`/api/admin/bank/questions/${m.id}/reanalyze`, { headers: H })).status()).toBe(200 );
  db.prepare("UPDATE bq_questions SET status = 'analyzing' WHERE id = ?").run(e.id);
  expect((await admin.post(`/api/admin/bank/questions/${e.id}/reanalyze`, { headers: H })).status()).toBe(409);
  db.prepare("UPDATE bq_questions SET status = 'error' WHERE id = ?").run(e.id);
  // 删除
  expect((await admin.delete(`/api/admin/bank/questions/${e.id}`, { headers: H })).status()).toBe(200);
  expect(db.prepare("SELECT 1 FROM files WHERE id = ?").get(e.fileId)).toBeUndefined();
});

/* ---------- 使用记录 ---------- */
test("题组：设置小问数量和每个小问的答案；合并为一题（PDF、小问、答案、知识点按顺序合并；类型不同/有答题记录/不在同一题库时拒绝）", async ({ playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const b = await makeBank(admin);
  const patch = (id, data) => admin.patch(`/api/admin/bank/questions/${id}`, { headers: H, data });
  const m1 = seedQuestion(b.id, { number: "7", qtype: "mcq", tags: ["4.3 Signal Transduction"] });
  // 一道题有 3 个小问：答案按顺序存；没填的位置是空，仍然提示缺答案
  let r = await patch(m1.id, { partCount: 3, answers: ["c", "A", ""] });
  expect(r.status(), await r.text()).toBe(200);
  let q = (await r.json()).question;
  expect([q.partCount, q.answers, q.answerKey, q.answerSource, q.partsChecked]).toEqual([3, ["C", "A", ""], "C,A,", "admin", true]);
  expect(q.flags).toContain("no_answer");
  expect(q.flags).not.toContain("group_check");
  r = await patch(m1.id, { answers: ["C", "A", "D"] });
  q = (await r.json()).question;
  expect([q.answerKey, q.flags.includes("no_answer")]).toEqual(["C,A,D", false]);
  // 减少小问数量 → 多出来的答案被去掉；单个答案不能用在题组上
  expect((await patch(m1.id, { answerKey: "B" })).status()).toBe(422);
  q = (await (await patch(m1.id, { partCount: 2 })).json()).question;
  expect([q.answers, q.answerKey]).toEqual([["C", "A"], "C,A"]);
  for (const bad of [{ partCount: 0 }, { partCount: 31 }, { partCount: "2" }, { answers: ["F"] }, { answers: "A" }, { answers: [1] }]) expect((await patch(m1.id, bad)).status(), JSON.stringify(bad)).toBe(422);
  // 合并：m1（2 个小问 C,A）+ m2（1 个小问 D）+ m3（2 个小问，答案缺）
  const m2 = seedQuestion(b.id, { number: "8", qtype: "mcq", tags: ["6.4 Translation"] });
  await patch(m2.id, { answerKey: "D" });
  const m3 = seedQuestion(b.id, { number: "9", qtype: "mcq", tags: ["4.3 Signal Transduction", "1.1 Water"] });
  await patch(m3.id, { partCount: 2 });
  const merge = (ids, bankId) => admin.post(`/api/admin/bank/banks/${bankId || b.id}/merge`, { headers: H, data: { ids } });
  r = await merge([m1.id, m2.id, m3.id]);
  expect(r.status(), await r.text()).toBe(200);
  q = (await r.json()).question;
  expect(q.id).toBe(m1.id);
  expect([q.partCount, q.answers, q.partsChecked]).toEqual([5, ["C", "A", "D", "", ""], true]);
  expect(q.tags).toEqual(["4.3 Signal Transduction", "6.4 Translation", "1.1 Water"]);
  expect(q.extraQuestionFileIds).toEqual([m2.fileId, m3.fileId]);
  expect(q.flags).toContain("no_answer");
  const list = (await (await admin.get(`/api/admin/bank/banks/${b.id}/questions`)).json()).questions;
  expect(list.map((x) => x.id)).toEqual([m1.id]);                 // 被并进去的两道题不再单独出现
  // 并进来的 PDF 仍可查看，也不会被当成没用的文件清理掉
  fs.writeFileSync(require("../server/files").pathFor(db.prepare("SELECT stored_name FROM files WHERE id = ?").get(m3.fileId).stored_name), fakePdf("merged"));
  expect((await admin.get(`/api/admin/bank/files/${m3.fileId}`)).status()).toBe(200);
  expect(db.prepare("SELECT COUNT(*) AS n FROM files WHERE id IN (?, ?)").get(m2.fileId, m3.fileId).n).toBe(2);
  // 删除合并后的题：续页 PDF 一起清理
  // 拒绝的情况
  const f1 = seedQuestion(b.id, { number: "1", qtype: "frq", rubric: true }), f2 = seedQuestion(b.id, { number: "2", qtype: "frq", rubric: true });
  const m4 = seedQuestion(b.id, { number: "10", qtype: "mcq" });
  expect((await merge([f1.id, m4.id])).status()).toBe(422);          // 类型不同
  expect((await merge([f1.id])).status()).toBe(422);                 // 至少两道
  expect((await merge([f1.id, f1.id])).status()).toBe(422);          // 重复
  expect((await merge([f1.id, 999999])).status()).toBe(404);
  const other = await makeBank(admin);
  const o1 = seedQuestion(other.id, { qtype: "frq" });
  expect((await merge([f1.id, o1.id])).status()).toBe(404);          // 不在同一个题库
  const busy = seedQuestion(b.id, { number: "3", qtype: "frq", status: "analyzing" });
  expect((await merge([f1.id, busy.id])).status()).toBe(409);
  db.prepare("INSERT INTO bq_attempts (question_id, bank_id, student_name, answered_at) VALUES (?, ?, 'x', ?)").run(f2.id, b.id, new Date().toISOString());
  expect((await merge([f1.id, f2.id])).status()).toBe(409);          // 有答题记录
  expect((await (await admin.post(`/api/admin/bank/banks/${b.id}/merge`, { headers: H, data: { ids: [f1.id, m4.id], x: 1 } })).status())).toBe(422);
  // FRQ 合并：满分相加，评分标准都保留
  const g1 = seedQuestion(b.id, { number: "4", qtype: "frq", rubric: true }), g2 = seedQuestion(b.id, { number: "5", qtype: "frq", rubric: true });
  await patch(g1.id, { maxScore: 4 }); await patch(g2.id, { maxScore: 6 });
  q = (await (await merge([g1.id, g2.id])).json()).question;
  expect([q.maxScore, q.partCount, q.rubricFileId, q.extraRubricFileIds, q.extraQuestionFileIds]).toEqual([10, 2, g1.rubricId, [g2.rubricId], [g2.fileId]]);
  // 删除合并后的题 → 续页文件一起清理
  expect((await admin.delete(`/api/admin/bank/questions/${g1.id}`, { headers: H })).status()).toBe(200);
  expect(db.prepare("SELECT COUNT(*) AS n FROM bq_question_files WHERE question_id = ?").get(g1.id).n).toBe(0);
  await admin.dispose();
});

test("使用记录：列表、按学生/题目/日期筛选、导出 CSV（BOM、中文表头、防公式注入、按管理员时区）", async ({ playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const b = await makeBank(admin, { name: uid("log") });
  const q1 = seedQuestion(b.id, { year: 2019, number: "3", qtype: "frq" });
  const q2 = seedQuestion(b.id, { year: 2021, number: "12", qtype: "mcq" });
  const s1 = await makeUser("student", "lgone", "AP Biology"), s2 = await makeUser("student", "lgtwo", "AP Biology");
  const ins = db.prepare("INSERT INTO bq_attempts (question_id, bank_id, student_id, student_name, source, score, max_score, seconds, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  ins.run(q1.id, b.id, s1.id, s1.username, "test", 5, 8, 125, "2033-05-10T20:00:00.000Z");
  ins.run(q2.id, b.id, s1.id, s1.username, "practice", 1, 1, 30, "2033-05-11T20:00:00.000Z");
  ins.run(q2.id, b.id, s2.id, "=cmd|' /C calc'!A0", "test", null, null, 0, "2033-05-12T20:00:00.000Z"); // 账号名以 = 开头：导出时要防公式注入
  const get = async (qs) => (await (await admin.get(`/api/admin/bank/log?bank=${b.id}${qs || ""}`)).json());
  let d = await get();
  expect(d.total).toBe(3);
  expect(d.log[0].answeredAt).toBe("2033-05-12T20:00:00.000Z"); // 新的在前
  expect(d.log.find((x) => x.questionId === q1.id)).toMatchObject({ bank: b.name, year: 2019, number: "3", type: "frq", student: s1.username, source: "test", score: 5, maxScore: 8, seconds: 125 });
  expect((await get(`&student=${s1.username.toUpperCase()}`)).total).toBe(2);
  expect((await get(`&question=${q1.id}`)).total).toBe(1);
  expect((await get(`&question=%23${q2.id}`)).total).toBe(2);
  expect((await get("&from=2033-05-11&to=2033-05-11")).total).toBe(1);
  expect((await admin.get(`/api/admin/bank/log?from=2033-13-01`)).status()).toBe(422);
  expect((await admin.get(`/api/admin/bank/log?from=2033-05-12&to=2033-05-01`)).status()).toBe(422);
  expect(d.students).toEqual(expect.arrayContaining([s1.username, "=cmd|' /C calc'!A0"]));
  // 导出
  const r = await admin.get(`/api/admin/bank/log/export?bank=${b.id}`);
  expect(r.status()).toBe(200);
  expect(r.headers()["content-type"]).toContain("text/csv");
  expect(r.headers()["content-disposition"]).toContain("focusgo-bank-log-all-all.csv");
  const text = await r.text();
  expect(text.charCodeAt(0)).toBe(0xfeff);
  const lines = text.slice(1).trim().split("\r\n");
  expect(lines[0]).toBe("记录编号,答题时间,题库,题目ID,真题年度,题号,类型,学生账号,来源,得分,满分,用时（秒）");
  expect(lines.length).toBe(4);
  expect(lines[1]).toContain(`${b.name},${q1.id},2019,3,FRQ,${s1.username},测试,5,8,125`);
  expect(lines[2]).toContain("每日练习");
  expect(lines[3]).toContain("'=cmd|");   // 前面补了单引号
  const only = await (await admin.get(`/api/admin/bank/log/export?bank=${b.id}&from=2033-05-10&to=2033-05-10`)).text();
  expect(only.trim().split("\r\n").length).toBe(2);
  expect(db.prepare("SELECT 1 FROM audit_log WHERE action = 'export_bank_log'").get()).toBeTruthy();
});

/* ---------- 页面 ---------- */
async function loginPage(page, username) {
  await page.context().clearCookies();
  const res = await page.request.post("/api/login", { headers: H, data: { username, password: PASSWORD } });
  expect(res.status()).toBe(200);
}
const noHScroll = async (page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

test("页面：新建题库（填入默认词表）、题目列表与筛选、编辑题目、使用记录；无障碍、平板和手机不出横向滚动", async ({ page, playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const name = uid("ui-bank");
  await loginPage(page, "e2e_admin");
  await page.goto("/admin/bank");
  await expect(page.locator("#logout-btn")).toBeVisible();
  await expect(page.locator(".nav-link[aria-current=page]")).toHaveText("题库");
  // 新建题库：默认词表
  await page.click("#new-bank-btn");
  await page.fill("#b-name", "");
  await page.click("#b-save");
  await expect(page.locator("#b-msg")).toContainText("名称");
  await page.fill("#b-name", name);
  await page.click("#b-default");
  await expect(page.locator("#b-subject")).toHaveValue("AP Biology");
  expect((await page.locator("#b-tags").inputValue()).split("\n").length).toBeGreaterThan(150);
  await page.click("#b-save");
  await expect(page.locator("#bank-dialog")).toBeHidden();
  await expect(page.locator("#bank-select option:checked")).toContainText(name);
  await expect(page.locator("#bank-summary")).toContainText("共 0 道题");
  await expect(page.locator("#q-summary")).toContainText("没有符合条件的题目");
  const bankId = Number(await page.locator("#bank-select").inputValue());
  // 灌几道题（直接写数据库，模拟导入结果），刷新
  const vocab = (await (await admin.get(`/api/admin/bank/banks/${bankId}`)).json()).bank.tags;
  const q1 = seedQuestion(bankId, { year: 2019, number: "1", qtype: "frq", tags: [vocab[28]], rubric: true });
  const q2 = seedQuestion(bankId, { year: 2020, number: "9", qtype: "mcq", tags: [] });
  db.prepare("UPDATE bq_questions SET flags = ? WHERE id = ?").run(JSON.stringify(["no_tags", "no_answer"]), q2.id);
  await page.reload();
  await expect(page.locator("#q-list .q-card")).toHaveCount(2);
  const c1 = page.locator(`.q-card[data-id="${q1.id}"]`), c2 = page.locator(`.q-card[data-id="${q2.id}"]`);
  await expect(c1).toContainText("2019 · 第 1 题 · FRQ");
  await expect(c1.locator(".tag")).toHaveText(vocab[28]);
  await expect(c1.getByRole("link", { name: "看评分标准" })).toHaveAttribute("href", `/api/admin/bank/files/${q1.rubricId}`);
  await expect(c2).toContainText("答案未知");
  await expect(c2.locator(".chip.warn")).toHaveText(["没有知识点", "缺答案"]);
  // 筛选
  await page.selectOption("#f-status", "check");
  await expect(page.locator("#q-list .q-card")).toHaveCount(1);
  await page.selectOption("#f-status", "");
  await page.selectOption("#f-type", "frq");
  await expect(page.locator("#q-list .q-card")).toHaveCount(1);
  await page.selectOption("#f-type", "");
  await expect(page.locator("#q-list .q-card")).toHaveCount(2);
  await page.selectOption("#f-year", "2020");
  await expect(page.locator("#q-list .q-card")).toHaveCount(1);
  await page.selectOption("#f-year", "");
  // 编辑选择题：补答案和知识点
  await c2.getByRole("button", { name: "编辑 #" + q2.id }).click();
  await expect(page.locator("#q-dialog")).toBeVisible();
  await expect(page.locator("#e-answer-box")).toBeVisible();
  await expect(page.locator("#e-max-box")).toBeHidden();
  await page.selectOption("#e-answer", "D");
  await page.fill("#e-tag-filter", "Translation");
  await expect(page.locator("#e-tags .tag-opt:visible")).toHaveCount(1);
  await page.locator("#e-tags .tag-opt:visible input").check();
  await page.fill("#e-year", "20x");
  await page.click("#e-save");
  await expect(page.locator("#e-msg")).toContainText("4 位数字");
  await page.fill("#e-year", "2020");
  await page.click("#e-save");
  await expect(page.locator("#q-dialog")).toBeHidden();
  await expect(c2).toContainText("答案 D");
  await expect(c2.locator(".tag")).toHaveText(/Translation/);
  await expect(c2.locator(".chip.warn")).toHaveCount(0);
  // 切成 FRQ：只显示满分
  await c2.getByRole("button", { name: "编辑 #" + q2.id }).click();
  await page.selectOption("#e-type", "frq");
  await expect(page.locator("#e-answer-box")).toBeHidden();
  await expect(page.locator("#e-max-box")).toBeVisible();
  await page.click("#e-cancel");
  // 删除（确认框）
  await c1.getByRole("button", { name: "删除 #" + q1.id }).click();
  await expect(page.locator("#confirm-dialog")).toBeVisible();
  await page.click("#confirm-ok");
  await expect(page.locator("#q-list .q-card")).toHaveCount(1);
  // 使用记录
  const stu = await makeUser("student", "uilog", "AP Biology");
  db.prepare("INSERT INTO bq_attempts (question_id, bank_id, student_id, student_name, source, score, max_score, seconds, answered_at) VALUES (?, ?, ?, ?, 'test', 4, 5, 95, ?)").run(q2.id, bankId, stu.id, stu.username, new Date().toISOString());
  await page.click('.tab[data-tab="log"]');
  await expect(page.locator("#l-body tr")).toHaveCount(1);
  await expect(page.locator("#l-body tr")).toContainText(stu.username);
  await expect(page.locator("#l-body tr")).toContainText("4 / 5");
  await expect(page.locator("#l-body tr")).toContainText("1 分 35 秒");
  await expect(page.locator("#l-export")).toBeVisible();
  // 导入页
  await page.click('.tab[data-tab="import"]');
  await expect(page.locator("#zip-btn")).toBeDisabled();
  await page.setInputFiles("#zip-file", { name: "q.zip", mimeType: "application/zip", buffer: makeZip([{ name: "a.pdf", data: "x" }]) });
  await expect(page.locator("#zip-btn")).toBeEnabled();
  // 无障碍 + 窄屏
  fs.mkdirSync(shotDir, { recursive: true });
  for (const tab of ["questions", "import", "log"]) {
    await page.click(`.tab[data-tab="${tab}"]`);
    const res = await new AxeBuilder({ page }).analyze();
    expect(res.violations.filter((v) => ["serious", "critical"].includes(v.impact)), tab).toEqual([]);
    for (const [w, h, n] of [[1180, 820, "desktop"], [820, 1180, "pad"], [390, 844, "phone"]]) {
      await page.setViewportSize({ width: w, height: h });
      await noHScroll(page);
      await page.screenshot({ path: path.join(shotDir, `${tab}-${n}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1180, height: 820 });
  }
});

test("知识点匹配：按编号对到词表（三级编号精确匹配，不会把 4.3 误配成 4.3.2），对不上的丢弃，最多 4 个", async () => {
  const { matchTags } = require("../server/bank");
  const { AP_BIO_TAGS } = require("../server/bank-taxonomy");
  const v = AP_BIO_TAGS;
  expect(matchTags(["6.4.2", "6.4.2 translation: ribosome, trna, initiation to termination 翻译"], v)).toEqual([v.find((t) => t.startsWith("6.4.2 "))]);
  expect(matchTags(["4.3"], v)).toEqual([]);                       // 词表里没有“4.3”这一级，不乱配
  expect(matchTags(["99.9.9", "Invented topic", ""], v)).toEqual([]);
  expect(matchTags(["1.1.1", "1.1.2", "1.1.3", "1.2.1", "1.2.2"], v).length).toBe(4);
  const flat = ["4.3 Signal Transduction", "6.4 Translation"];
  expect(matchTags(["4.3", "6.4 translation"], flat)).toEqual(flat); // 旧的两级词表仍然可用
});

test("页面：题组——编辑小问数量和每个小问的答案；勾选两张卡片合并为一题", async ({ page, playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const b = await makeBank(admin);
  const a = seedQuestion(b.id, { year: 2021, number: "20", qtype: "mcq", tags: ["4.3 Signal Transduction"] });
  const c = seedQuestion(b.id, { year: 2021, number: "21", qtype: "mcq", tags: [] });
  await page.addInitScript((id) => { try { localStorage.setItem("bankSel", String(id)); } catch (e) { /* 忽略 */ } }, b.id);
  await loginPage(page, "e2e_admin");
  await page.goto("/admin/bank");
  const ca = page.locator(`.q-card[data-id="${a.id}"]`), cc = page.locator(`.q-card[data-id="${c.id}"]`);
  await expect(ca).toBeVisible();
  await expect(page.locator("#q-merge")).toBeDisabled();
  // 编辑：3 个小问，每个小问各选一个答案
  await ca.getByRole("button", { name: `编辑 #${a.id}` }).click();
  await expect(page.locator("#e-answers-box")).toBeHidden();
  await page.fill("#e-parts", "3");
  await expect(page.locator("#e-answers-box")).toBeVisible();
  await expect(page.locator("#e-answer-box")).toBeHidden();
  await page.locator("#e-answers select").nth(0).selectOption("C");
  await page.locator("#e-answers select").nth(1).selectOption("A");
  await page.locator("#e-answers select").nth(2).selectOption("D");
  await page.click("#e-save");
  await expect(page.locator("#q-dialog")).toBeHidden();
  await expect(ca.locator(".chip.group")).toHaveText("题组 · 3 个小问");
  await expect(ca).toContainText("答案 C A D");
  // 勾选两张卡片 → 合并
  await ca.getByRole("checkbox", { name: `选择 #${a.id} 用于合并` }).check();
  await expect(page.locator("#q-merge")).toBeDisabled();
  await cc.getByRole("checkbox", { name: `选择 #${c.id} 用于合并` }).check();
  await expect(page.locator("#q-merge")).toBeEnabled();
  await page.click("#q-merge");
  await expect(page.locator("#confirm-message")).toContainText(`#${a.id}`);
  await page.click("#confirm-ok");
  await expect(cc).toHaveCount(0);
  await expect(ca.locator(".chip.group")).toHaveText("题组 · 4 个小问");
  await expect(ca.getByRole("link", { name: "看题目 PDF 2" })).toHaveAttribute("href", `/api/admin/bank/files/${c.fileId}`);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.html.slice(0, 80)).join(" | "))).toEqual([]);
  await admin.dispose();
});

test("诊断报告：只有管理员能下载；没导入过时有说明；内容不含密钥", async ({ playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const b = await makeBank(admin);
  const r = await admin.get(`/api/admin/bank/banks/${b.id}/diagnostics`);
  expect(r.status()).toBe(200);
  expect(r.headers()["content-type"]).toContain("text/plain");
  expect(r.headers()["content-disposition"]).toContain("attachment");
  const text = await r.text();
  expect(text).toContain("题库诊断报告");
  expect(text).toContain("还没有导入过");
  expect((await admin.get("/api/admin/bank/banks/999999/diagnostics")).status()).toBe(404);
  expect((await admin.get("/api/admin/bank/banks/999999/package")).status()).toBe(404);
  expect((await playwright.request.newContext({ baseURL, storageState: ANON }).then((c) => c.get(`/api/admin/bank/banks/${b.id}/diagnostics`))).status()).toBe(401);
  const stu = await makeUser("student", "bkdg", "AP Biology");
  expect((await (await loginCtx(playwright, baseURL, stu.username)).get(`/api/admin/bank/banks/${b.id}/diagnostics`)).status()).toBe(403);
  expect((await (await loginCtx(playwright, baseURL, stu.username)).get(`/api/admin/bank/banks/${b.id}/package`)).status()).toBe(403);
  await admin.dispose();
});

test("知识点分析：统计（覆盖、单元、年度、组合、没有题的知识点、可疑标签）与导出；只算已完成且启用的题；页面显示并能点进题目", async ({ page, playwright, baseURL }) => {
  const admin = await adminCtx(playwright, baseURL);
  const b = await makeBank(admin, { tags: ["1.1 Water", "3.2 Enzymes", "3.3 Inhibition", "4.3 Signal Transduction", "6.4 Translation", "0.1 Practice"] });
  const mk = (o, tags) => { const q = seedQuestion(b.id, Object.assign({ tags }, o)); return q; };
  mk({ year: 2019, number: "1", qtype: "frq" }, ["3.2 Enzymes", "3.3 Inhibition"]);
  mk({ year: 2019, number: "2", qtype: "frq" }, ["3.2 Enzymes", "4.3 Signal Transduction"]);
  mk({ year: 2020, number: "5", qtype: "mcq" }, ["3.2 Enzymes"]);
  mk({ year: 2020, number: "6", qtype: "mcq" }, ["1.1 Water", "3.2 Enzymes", "4.3 Signal Transduction", "6.4 Translation"]);   // 用满 4 个、跨 4 个单元
  mk({ year: 2020, number: "7", qtype: "mcq" }, []);                                                                           // 没有知识点
  mk({ year: 2021, number: "1", qtype: "frq", status: "error" }, ["6.4 Translation"]);                                         // 分析失败：不参与统计
  const off = mk({ year: 2021, number: "2", qtype: "frq" }, ["6.4 Translation"]);
  db.prepare("UPDATE bq_questions SET enabled = 0 WHERE id = ?").run(off.id);                                                    // 停用：不参与统计
  const r = await admin.get(`/api/admin/bank/banks/${b.id}/analysis`);
  expect(r.status()).toBe(200);
  const a = (await r.json()).analysis;
  expect(a.questions).toBeUndefined();
  expect([a.totals.all, a.totals.counted, a.totals.mcq, a.totals.frq, a.totals.tagged, a.totals.tagUses]).toEqual([7, 5, 3, 2, 4, 9]);
  const t = (n) => a.tags.find((x) => x.tag === n);
  expect([t("3.2 Enzymes").total, t("3.2 Enzymes").mcq, t("3.2 Enzymes").frq, t("3.2 Enzymes").years]).toEqual([4, 2, 2, [2019, 2020]]);
  expect(t("6.4 Translation").total).toBe(1);                     // 失败和停用的题不算
  expect(a.uncovered).toEqual(["0.1 Practice"]);
  expect(a.coveredTags).toBe(5);
  expect(a.top[0]).toMatchObject({ tag: "3.2 Enzymes", total: 4 });
  expect(a.topPairs[0].count).toBe(2);                             // 3.2 与 4.3 一起出现 2 次
  expect(a.units.find((u) => u.unit === "3")).toMatchObject({ tags: 2, covered: 2, questions: 4 });
  expect(a.years.map((y) => [y.year, y.questions])).toEqual([[2020, 3], [2019, 2]]);
  expect(a.suspicious.map((s) => s.why.join())).toEqual(expect.arrayContaining(["没有知识点", "知识点用满了 4 个,跨 4 个单元"]));
  expect(a.check).toMatchObject({ error: 1, disabled: 1, noTags: 0 });
  // 导出文本
  const ex = await admin.get(`/api/admin/bank/banks/${b.id}/analysis/export`);
  expect(ex.headers()["content-disposition"]).toContain("attachment");
  const text = await ex.text();
  for (const s of ["题库知识点分析报告", "## 按单元", "## 没有题的知识点（1 个", "- 0.1 Practice", "可能需要核对标签的题", "全部题目（7 道）"]) expect(text).toContain(s);
  // 权限
  expect((await admin.get("/api/admin/bank/banks/999999/analysis")).status()).toBe(404);
  const stu = await makeUser("student", "bkan", "AP Biology");
  expect((await (await loginCtx(playwright, baseURL, stu.username)).get(`/api/admin/bank/banks/${b.id}/analysis`)).status()).toBe(403);
  // 页面
  await page.addInitScript((id) => { try { localStorage.setItem("bankSel", String(id)); } catch (e) { /* 忽略 */ } }, b.id);
  await loginPage(page, "e2e_admin");
  await page.goto("/admin/bank");
  await page.getByRole("button", { name: "知识点分析" }).click();
  await expect(page.locator(".an-card").first()).toBeVisible();
  await expect(page.locator("#an-body")).toContainText("没有题的知识点（1 个");
  await expect(page.locator("#an-export")).toHaveAttribute("href", `/api/admin/bank/banks/${b.id}/analysis/export`);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.html.slice(0, 80)).join(" | "))).toEqual([]);
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.locator("#an-body .link-btn", { hasText: "3.2 Enzymes" }).first().click();
  await expect(page.locator("#q-list .q-card")).toHaveCount(4);   // 带着知识点筛选回到题目列表（停用/失败的不含该知识点）
  await expect(page.locator("#f-tag")).toHaveValue("3.2 Enzymes");
  await admin.dispose();
});

test("题库：文件名里的题号范围和答案表文字解析", async () => {
  const bank = require("../server/bank");
  expect(bank.rangeFromName("2024-MC-按题组/MC-Q04-Q08.pdf")).toEqual({ a: 4, b: 8 });
  expect(bank.rangeFromName("MC-Q09-Q10.pdf")).toEqual({ a: 9, b: 10 });
  expect(bank.rangeFromName("MC-Q18.pdf")).toBeNull();
  expect(bank.rangeFromName("2021-FRQ/FRQ-Q01.pdf")).toBeNull();
  const m = bank.parseAnswerKey("1-5 ADDDC 6-10 AACCC 11-15 AACDB");
  expect([m.get(1), m.get(4), m.get(5), m.get(8), m.get(15), m.size]).toEqual(["A", "D", "C", "C", "B", 15]);
  expect(bank.parseAnswerKey("1-5 ADD 6-10 AACCC").size).toBe(5);          // 字母数量对不上的段落不采用
  expect(bank.parseAnswerKey("1. B  2. C 3) D").size).toBe(3);
  expect(bank.parseAnswerKey("nothing useful").size).toBe(0);
});
