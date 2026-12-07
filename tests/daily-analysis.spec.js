// 每日一题·第二步（分析）：按知识点统计掌握情况、家长选重点知识点、权限。AI 报告的用例在 ai.spec.js（用模拟 AI，串行）。
const { test, expect } = require("@playwright/test");
const { ANON, H, makeUser, makeWritingStudent, linkSupervisor, loginCtx, uploadPdf } = require("./helpers");

test.use({ storageState: ANON });
const { db } = require("../server/db");

// 造数据：每项是一道题 + 一次作答（status 默认 graded）。每道题一次作答，日期依次往前推
async function seed(s, stu, items) {
  let day = 0;
  for (const it of items) {
    const q = await uploadPdf(s, "q.pdf", "Q"), r = await uploadPdf(s, "r.pdf", "R");
    const res = await s.post(`/api/supervisor/daily/students/${stu.id}/questions`, { headers: H, data: { title: it.title || "题", unit: it.unit === undefined ? 1 : it.unit, tags: it.tags || [], difficulty: 2, questionFileId: q.id, rubricFileId: r.id } });
    expect(res.status(), await res.text()).toBe(200);
    const qid = db.prepare("SELECT MAX(id) AS id FROM dq_questions WHERE student_id = ?").get(stu.id).id;
    if (it.score === undefined && !it.status) continue; // 只入库，不作答
    const status = it.status || "graded";
    const d = new Date(Date.UTC(2026, 0, 1 + day++)).toISOString().slice(0, 10);
    db.prepare(`INSERT INTO dq_assignments (student_id, question_id, assigned_day, assigned_at, status, answer_text, submitted_at, ai_score, ai_feedback, ai_tries, score, score_by, graded_at)
      VALUES (?, ?, ?, ?, ?, 'x', ?, NULL, ?, 10, ?, ?, ?)`).run(stu.id, qid, d, d + "T10:00:00Z", status, d + "T11:00:00Z", it.feedback || "", status === "graded" ? it.score : null, status === "graded" ? "supervisor" : "", d + "T12:00:00Z");
  }
}
async function setup(playwright, baseURL) {
  const sup = await makeUser("supervisor", "dqansup");
  const stu = await makeUser("student", "dqanstu", "AP Biology");
  linkSupervisor(sup.id, stu.id);
  const s = await loginCtx(playwright, baseURL, sup.username);
  return { sup, stu, s };
}
const analysis = async (s, stu) => (await (await s.get(`/api/supervisor/daily/students/${stu.id}/analysis`)).json());

test("分析：按 Unit 和知识点统计平均分和掌握程度；大小写合并；只统计已评分的；做得太少不下结论", async ({ playwright, baseURL }) => {
  const { stu, s } = await setup(playwright, baseURL);
  expect((await analysis(s, stu)).graded).toBe(0);
  await seed(s, stu, [
    { unit: 1, tags: ["Enzymes", "ATP"], score: 2 }, { unit: 1, tags: ["enzymes"], score: 3 }, { unit: 1, tags: ["ATP"], score: 5 },
    { unit: 2, tags: ["Mitosis"], score: 5 }, { unit: 2, tags: ["Mitosis"], score: 4 },
    { unit: null, tags: ["Misc"], score: 4 },
    { unit: 3, tags: ["Ignored"], status: "submitted" },   // 还没评分：不统计
    { unit: 3, tags: ["Unused"] }                          // 没做过
  ]);
  const a = await analysis(s, stu);
  expect([a.graded, a.average]).toEqual([6, 3.8]);
  const byTag = Object.fromEntries(a.tags.map((t) => [t.tag.toLowerCase(), t]));
  expect([byTag.enzymes.count, byTag.enzymes.average, byTag.enzymes.level, byTag.enzymes.last]).toEqual([2, 2.5, "weak", 3]);
  expect([byTag.atp.count, byTag.atp.average, byTag.atp.level]).toEqual([2, 3.5, "mid"]);
  expect([byTag.mitosis.average, byTag.mitosis.level]).toEqual([4.5, "good"]);
  expect([byTag.misc.count, byTag.misc.level]).toEqual([1, "few"]);          // 只做过 1 道：不下结论
  expect(byTag.ignored).toBeUndefined();
  expect(byTag.unused).toBeUndefined();
  expect(a.tags[0].tag.toLowerCase()).toBe("enzymes");                          // 最弱的排前面
  expect(a.units.map((u) => [u.unit, u.count, u.average])).toEqual([[1, 3, 3.3], [2, 2, 4.5], [null, 1, 4]]);
  expect(a.units[0].tags.map((t) => t.tag.toLowerCase())).toEqual(["enzymes", "atp"]);
  expect(a.knownTags.map((t) => t.toLowerCase())).toEqual(expect.arrayContaining(["enzymes", "atp", "mitosis", "ignored", "unused"]));
  expect(a.knownTags.filter((t) => t.toLowerCase() === "enzymes")).toHaveLength(1);
  expect([a.report, a.reportStale, a.minForReport]).toEqual([null, false, 3]);
});

test("分析：督导者的评分和 AI 评分都算最终分；评分被清除后不再统计", async ({ playwright, baseURL }) => {
  const { stu, s } = await setup(playwright, baseURL);
  await seed(s, stu, [{ unit: 4, tags: ["Genetics"], score: 2 }, { unit: 4, tags: ["Genetics"], score: 4 }]);
  expect((await analysis(s, stu)).tags[0].average).toBe(3);
  const id = db.prepare("SELECT id FROM dq_assignments WHERE student_id = ? ORDER BY id").get(stu.id).id;
  db.prepare("UPDATE dq_assignments SET status = 'submitted', score = NULL, score_by = '' WHERE id = ?").run(id);
  const a = await analysis(s, stu);
  expect([a.tags[0].count, a.tags[0].average, a.tags[0].level]).toEqual([1, 4, "few"]);
});

test("重点知识点：只能选这位学生题库里的知识点；去重（不分大小写）；整体替换；最多 12 个", async ({ playwright, baseURL }) => {
  const { stu, s } = await setup(playwright, baseURL);
  await seed(s, stu, [{ unit: 1, tags: ["Enzymes", "ATP"], score: 2 }, { unit: 2, tags: ["Mitosis"] }]);
  const put = (tags) => s.put(`/api/supervisor/daily/students/${stu.id}/focus`, { headers: H, data: { tags } });
  let r = await put(["enzymes", "ENZYMES", "Mitosis"]);                         // 没做过的题的知识点也能选
  expect(r.status(), await r.text()).toBe(200);
  expect((await r.json()).focus).toEqual(["Enzymes", "Mitosis"]);              // 用题库里的写法
  expect((await analysis(s, stu)).focus).toEqual(["Enzymes", "Mitosis"]);
  r = await put(["ATP"]);
  expect((await r.json()).focus).toEqual(["ATP"]);                              // 整体替换
  expect((await put(["Nope"])).status()).toBe(422);
  expect((await analysis(s, stu)).focus).toEqual(["ATP"]);                      // 出错不改动
  expect((await put("ATP")).status()).toBe(422);
  expect((await put([1])).status()).toBe(422);
  expect((await put(Array.from({ length: 13 }, (_, i) => "t" + i))).status()).toBe(422);
  expect((await put([])).status()).toBe(200);
  expect((await analysis(s, stu)).focus).toEqual([]);
});

test("分析与重点：别的督导者、学生、写作学生、未登录都不能访问；不是 AP 的学生被拒绝", async ({ playwright, baseURL }) => {
  const { stu, s } = await setup(playwright, baseURL);
  const other = await makeUser("supervisor", "dqanother");
  const o = await loginCtx(playwright, baseURL, other.username);
  const t = await loginCtx(playwright, baseURL, stu.username);
  const base = `/api/supervisor/daily/students/${stu.id}`;
  for (const ctx of [o]) {
    expect((await ctx.get(base + "/analysis")).status()).toBe(404);
    expect((await ctx.put(base + "/focus", { headers: H, data: { tags: [] } })).status()).toBe(404);
    expect((await ctx.post(base + "/report", { headers: H, data: {} })).status()).toBe(404);
  }
  for (const [m, p] of [["get", "/analysis"], ["put", "/focus"], ["post", "/report"]]) {
    const r = await t[m](base + p, { headers: H, data: {} });
    expect([401, 403, 404], p).toContain(r.status());
  }
  const anon = await playwright.request.newContext({ baseURL });
  expect((await anon.get(base + "/analysis")).status()).toBe(401);
  const w = await makeWritingStudent("dqanw");
  linkSupervisor((await makeUser("supervisor", "dqanws")).id, w.id);
  const sup2 = db.prepare("SELECT supervisor_id AS id FROM supervisor_students WHERE student_id = ?").get(w.id);
  const sup2name = db.prepare("SELECT username FROM accounts WHERE id = ?").get(sup2.id).username;
  const ws = await loginCtx(playwright, baseURL, sup2name);
  expect((await ws.get(`/api/supervisor/daily/students/${w.id}/analysis`)).status()).toBe(422);
  // 学生自己的接口里没有分析数据
  const mine = await (await t.get("/api/student/daily")).json();
  expect(JSON.stringify(mine)).not.toMatch(/focus|mastery|weakness/i);
});

test("没有 AI 配置或评分数据太少时，不能生成报告（错误信息明确）", async ({ playwright, baseURL }) => {
  const { stu, s } = await setup(playwright, baseURL);
  await seed(s, stu, [{ unit: 1, tags: ["A"], score: 3 }, { unit: 1, tags: ["A"], score: 4 }]);
  const r = await s.post(`/api/supervisor/daily/students/${stu.id}/report`, { headers: H, data: {} });
  expect(r.status()).toBe(422);
  expect((await r.json()).error).toBe("TOO_FEW");
});
