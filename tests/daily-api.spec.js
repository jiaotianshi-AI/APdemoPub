// 每日一题（AP 板块）：督导者设置日程和范围、管理题库；学生每天收到一道题、作答、提交；评分、放开判分标准、权限
const { test, expect } = require("@playwright/test");
const { ANON, H, makeUser, makeWritingStudent, linkSupervisor, loginCtx, uploadPdf, pdf } = require("./helpers");

test.use({ storageState: ANON });

const { db } = require("../server/db");
// 自动 AI 评分在后台进行，而 AI 设置是全局的（ai.spec.js 会改它）：把次数用满，让这个文件里的提交不触发 AI，结果才确定
const noAi = (studentId) => db.prepare("UPDATE dq_assignments SET ai_tries = 10 WHERE student_id = ?").run(studentId);

async function setup(playwright, baseURL, { nQuestions = 3, units = [], schedule = true, time = "00:00", days = 127 } = {}) {
  const sup = await makeUser("supervisor", "dqsup");
  const stu = await makeUser("student", "dqstu", "AP Biology");
  linkSupervisor(sup.id, stu.id);
  const s = await loginCtx(playwright, baseURL, sup.username);
  const t = await loginCtx(playwright, baseURL, stu.username);
  const qs = [];
  for (let i = 0; i < nQuestions; i++) {
    const q = await uploadPdf(s, `q${i}.pdf`, "Q" + i), r = await uploadPdf(s, `r${i}.pdf`, "R" + i);
    const res = await s.post(`/api/supervisor/daily/students/${stu.id}/questions`, { headers: H, data: { title: "题 " + i, unit: (i % 2) + 1, tags: ["标签" + i], difficulty: 2, questionFileId: q.id, rubricFileId: r.id } });
    expect(res.status(), await res.text()).toBe(200);
    qs.push({ q, r });
  }
  if (schedule) expect((await s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: { time, days, paused: false, units } })).status()).toBe(200);
  return { sup, stu, s, t };
}
const today = async (t) => (await (await t.get("/api/student/daily")).json());
const view = async (s, stu) => (await (await s.get(`/api/supervisor/daily/students/${stu.id}`)).json());

test("日程和范围：保存、读取、校验；没有设置时学生看到“还没有安排”", async ({ playwright, baseURL }) => {
  const { stu, s, t } = await setup(playwright, baseURL, { schedule: false });
  expect((await today(t)).state).toBe("no_schedule");
  const v0 = await view(s, stu);
  expect(v0.settings.configured).toBe(false);
  for (const bad of [{ time: "25:00", days: 127, paused: false, units: [] }, { time: "9:00", days: 127, paused: false, units: [] }, { time: "10:00", days: 0, paused: false, units: [] },
    { time: "10:00", days: 128, paused: false, units: [] }, { time: "10:00", days: 127, paused: "no", units: [] }, { time: "10:00", days: 127, paused: false, units: [0] },
    { time: "10:00", days: 127, paused: false, units: [9] }, { time: "10:00", days: 127, paused: false }]) {
    expect((await s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: bad })).status(), JSON.stringify(bad)).toBe(422);
  }
  const ok = await s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: { time: "16:30", days: 31, paused: false, units: [3, 1, 3] } });
  const v = await ok.json();
  expect(v.settings).toMatchObject({ configured: true, time: "16:30", days: 31, paused: false, units: [1, 3] });
  expect(v.remaining).toBe(2); // 题目在 Unit 1（2 道）和 Unit 2（1 道）；范围是 Unit 1、3 → 2 道
  const v2 = await (await s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: { time: "16:30", days: 31, paused: false, units: [3] } })).json();
  expect(v2.remaining).toBe(0);
});

test("题库：添加、校验、停用、删除；只有自己的、已关联的 AP 学生", async ({ playwright, baseURL }) => {
  const { sup, stu, s, t } = await setup(playwright, baseURL, { nQuestions: 2 });
  const v = await view(s, stu);
  expect(v.questions).toHaveLength(2);
  expect(v.questions[0]).toMatchObject({ enabled: true, used: false, difficulty: 2 });
  const q = await uploadPdf(s, "a.pdf", "A"), r = await uploadPdf(s, "b.pdf", "B");
  const add = (data) => s.post(`/api/supervisor/daily/students/${stu.id}/questions`, { headers: H, data });
  const good = { title: "新题", unit: 4, tags: ["a", "A", " b "], difficulty: 3, questionFileId: q.id, rubricFileId: r.id };
  for (const bad of [{ ...good, title: "" }, { ...good, title: "x".repeat(121) }, { ...good, unit: 9 }, { ...good, difficulty: 4 }, { ...good, tags: "a" }, { ...good, tags: Array(9).fill(0).map((_, i) => "t" + i) },
    { ...good, questionFileId: 999999 }, { ...good, rubricFileId: q.id }]) {
    expect((await add(bad)).status(), JSON.stringify(bad).slice(0, 60)).toBe(422);
  }
  const added = await (await add(good)).json();
  const nq = added.questions.find((x) => x.title === "新题");
  expect(nq.tags).toEqual(["a", "b"]); // 去重（不分大小写）、去空格
  // 别人上传的文件不能用
  const other = await makeUser("supervisor", "dqother");
  const oc = await loginCtx(playwright, baseURL, other.username);
  const q2 = await uploadPdf(oc, "x.pdf", "X"), r2 = await uploadPdf(oc, "y.pdf", "Y");
  expect((await add({ ...good, title: "偷用", questionFileId: q2.id, rubricFileId: r2.id })).status()).toBe(422);
  // 别的督导者看不到这个学生
  expect((await oc.get(`/api/supervisor/daily/students/${stu.id}`)).status()).toBe(404);
  expect((await oc.patch(`/api/supervisor/daily/questions/${nq.id}`, { headers: H, data: { enabled: false } })).status()).toBe(404);
  expect((await oc.get(nq.question.url)).status()).toBe(404);
  // 写作学生不属于 AP 板块
  const w = await makeWritingStudent(); linkSupervisor(sup.id, w.id);
  expect((await s.get(`/api/supervisor/daily/students/${w.id}`)).status()).toBe(422);
  // 改名、停用、删除
  const upd = await (await s.patch(`/api/supervisor/daily/questions/${nq.id}`, { headers: H, data: { title: "改名", enabled: false, unit: null } })).json();
  expect(upd.questions.find((x) => x.id === nq.id)).toMatchObject({ title: "改名", enabled: false, unit: null });
  expect((await s.patch(`/api/supervisor/daily/questions/${nq.id}`, { headers: H, data: { enabled: "x" } })).status()).toBe(422);
  const del = await s.delete(`/api/supervisor/daily/questions/${nq.id}`, { headers: H });
  expect(del.status()).toBe(200);
  expect((await view(s, stu)).questions.some((x) => x.id === nq.id)).toBe(false);
  await oc.dispose();
});

test("每天一道：随机选、不重复；没做完就一直保留；做完后当天不再推；用完后提示题目不足", async ({ playwright, baseURL }) => {
  const { stu, s, t } = await setup(playwright, baseURL, { nQuestions: 3 });
  const d1 = await today(t);
  expect(d1.state).toBe("open");
  expect(d1.current).toMatchObject({ status: "open", tags: [] });  // 做完之前不显示知识点
  expect((await today(t)).current.id).toBe(d1.current.id);          // 再次打开：还是同一道
  // 题目 PDF 学生能打开，判分标准打不开
  expect((await t.get(d1.current.question.url)).status()).toBe(200);
  const qrow = db.prepare("SELECT q.* FROM dq_assignments a JOIN dq_questions q ON q.id = a.question_id WHERE a.id = ?").get(d1.current.id);
  expect((await t.get(`/api/student/daily/files/${qrow.rubric_file_id}`)).status()).toBe(404);
  // 没做完：把推题日改成昨天，今天打开仍是这一道（不另推新的）
  db.prepare("UPDATE dq_assignments SET assigned_day = '2000-01-01' WHERE id = ?").run(d1.current.id);
  expect((await today(t)).current.id).toBe(d1.current.id);
  // 提交后，当天不再推新的
  noAi(stu.id);
  expect((await t.put(`/api/student/daily/${d1.current.id}/answer`, { headers: H, data: { text: "我的答案" } })).status()).toBe(200);
  expect((await t.post(`/api/student/daily/${d1.current.id}/submit`, { headers: H, data: {} })).status()).toBe(200);
  const d2 = await today(t);
  expect(d2.state).toBe("open"); // 提交的那道是旧日期，今天还没推过 → 推一道新的
  expect(d2.current.id).not.toBe(d1.current.id);
  noAi(stu.id);
  await t.put(`/api/student/daily/${d2.current.id}/answer`, { headers: H, data: { text: "x" } });
  await t.post(`/api/student/daily/${d2.current.id}/submit`, { headers: H, data: {} });
  const d3 = await today(t);
  expect(d3.state).toBe("done_today");       // 今天已经推过一道
  expect(d3.current.id).toBe(d2.current.id);
  expect(d3.history.map((h) => h.id).sort()).toEqual([d1.current.id, d2.current.id].sort());
  // 三道都推完之后：新的一天没有题可推
  db.prepare("UPDATE dq_assignments SET assigned_day = '2000-01-02' WHERE id = ?").run(d2.current.id);
  const d4 = await today(t);
  expect(d4.state).toBe("open");
  noAi(stu.id);
  await t.put(`/api/student/daily/${d4.current.id}/answer`, { headers: H, data: { text: "y" } });
  await t.post(`/api/student/daily/${d4.current.id}/submit`, { headers: H, data: {} });
  db.prepare("UPDATE dq_assignments SET assigned_day = '2000-01-03' WHERE id = ?").run(d4.current.id);
  const d5 = await today(t);
  expect(d5.state).toBe("exhausted");
  expect(d5.current).toBeNull();
  expect(new Set([d1.current.id, d2.current.id, d4.current.id]).size).toBe(3); // 三道各推一次
  expect((await view(s, stu)).low).toBe(true);
});

test("出题范围：只在选定的 Unit 里选；日程的暂停、星期、时间、起始日", async ({ playwright, baseURL }) => {
  const { stu, s, t } = await setup(playwright, baseURL, { nQuestions: 4, units: [2] });
  const d = await today(t);
  expect(d.state).toBe("open");
  expect(d.current.unit).toBe(2);
  noAi(stu.id);
  db.prepare("DELETE FROM dq_assignments WHERE student_id = ?").run(stu.id);
  const put = (data) => s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: Object.assign({ time: "00:00", days: 127, paused: false, units: [] }, data) });
  await put({ paused: true });
  expect((await today(t)).state).toBe("paused");
  // 今天不是出题日
  const lp = require("../server/daily").localParts(db.prepare("SELECT timezone FROM accounts WHERE id = ?").get(stu.id).timezone, new Date());
  await put({ days: 127 & ~(1 << lp.dow) });
  expect((await today(t)).state).toBe("not_day");
  await put({ time: "23:59" });
  if (lp.hm < "23:59") expect((await today(t)).state).toBe("later");
  expect((await today(t)).time).toBe("23:59");
  await put({});
  db.prepare("UPDATE dq_settings SET start_date = '2999-01-01' WHERE student_id = ?").run(stu.id);
  expect((await today(t)).state).toBe("not_started");
  db.prepare("UPDATE dq_settings SET start_date = '2000-01-01' WHERE student_id = ?").run(stu.id);
  expect((await today(t)).state).toBe("open");
  // 范围内没有题（只有 Unit 1、2，选 Unit 5）
  db.prepare("DELETE FROM dq_assignments WHERE student_id = ?").run(stu.id);
  await put({ units: [5] });
  expect((await today(t)).state).toBe("exhausted");
  db.prepare("DELETE FROM dq_questions WHERE student_id = ?").run(stu.id);
  expect((await today(t)).state).toBe("no_questions");
});

test("作答：保存草稿、上传手写 PDF、提交；提交后不能再改；空答案不能提交", async ({ playwright, baseURL }) => {
  const { stu, s, t } = await setup(playwright, baseURL);
  const cur = (await today(t)).current;
  const id = cur.id;
  noAi(stu.id);
  const ans = (data) => t.put(`/api/student/daily/${id}/answer`, { headers: H, data });
  expect((await ans({ text: 5 })).status()).toBe(422);
  expect((await ans({ text: "x".repeat(20001) })).status()).toBe(422);
  expect((await t.post(`/api/student/daily/${id}/submit`, { headers: H, data: {} })).status()).toBe(422); // 空
  expect((await ans({ text: "草稿 draft" })).status()).toBe(200);
  expect((await (await t.get(`/api/student/daily/${id}`)).json()).assignment.answerText).toBe("草稿 draft");
  // 上传手写 PDF（只收 PDF）
  const up = (data, type) => t.post(`/api/student/daily/${id}/answer-file`, { headers: { ...H, "Content-Type": type || "application/pdf", "X-File-Name": encodeURIComponent("手写.pdf") }, data });
  expect((await up(Buffer.from("not a pdf"), "application/pdf")).status()).toBe(422);
  expect((await up(pdf("handwritten"), "text/plain")).status()).toBe(415);
  const r1 = await (await up(pdf("handwritten 1"))).json();
  expect(r1.assignment.answerFile.name).toBe("手写.pdf");
  const f1 = r1.assignment.answerFile;
  expect((await t.get(f1.url)).status()).toBe(200);
  expect((await s.get(`/api/supervisor/daily/files/${f1.id}`)).status()).toBe(200);      // 督导者能看
  const r2 = await (await up(pdf("handwritten 2"))).json();                               // 重传：替换，旧文件清除
  expect(r2.assignment.answerFile.id).not.toBe(f1.id);
  expect(db.prepare("SELECT 1 FROM files WHERE id = ?").get(f1.id)).toBeUndefined();
  // 别的学生看不到这个文件
  const o = await makeUser("student", "dqo", "AP Biology");
  const oc = await loginCtx(playwright, baseURL, o.username);
  expect((await oc.get(r2.assignment.answerFile.url)).status()).toBe(404);
  expect((await oc.get(`/api/student/daily/${id}`)).status()).toBe(404);
  expect((await oc.put(`/api/student/daily/${id}/answer`, { headers: H, data: { text: "hack" } })).status()).toBe(404);
  // 删除手写 PDF 后只剩文字；提交
  const rm = await t.delete(`/api/student/daily/${id}/answer-file`, { headers: H });
  expect((await rm.json()).assignment.answerFile).toBeNull();
  const sub = await (await t.post(`/api/student/daily/${id}/submit`, { headers: H, data: { text: "最终答案" } })).json();
  expect(sub.assignment).toMatchObject({ status: "submitted", answerText: "最终答案", waiting: true, score: null });
  expect(sub.assignment.tags).toHaveLength(1); // 提交后才显示考察的知识点
  // 提交后不能再改
  expect((await ans({ text: "改" })).status()).toBe(409);
  expect((await up(pdf("late"))).status()).toBe(409);
  expect((await t.delete(`/api/student/daily/${id}/answer-file`, { headers: H })).status()).toBe(409);
  expect((await t.post(`/api/student/daily/${id}/submit`, { headers: H, data: { text: "再交" } })).status()).toBe(200);
  expect((await (await t.get(`/api/student/daily/${id}`)).json()).assignment.answerText).toBe("最终答案"); // 重复提交没有影响
  await oc.dispose();
});

test("评分：督导者打分、评语、放开判分标准；学生只在评分后看到分数；清除评分", async ({ playwright, baseURL }) => {
  const { stu, s, t } = await setup(playwright, baseURL);
  const id = (await today(t)).current.id;
  noAi(stu.id);
  const g = (data) => s.put(`/api/supervisor/daily/assignments/${id}/grade`, { headers: H, data });
  expect((await g({ score: 3, comment: "", rubricReleased: false })).status()).toBe(409); // 还没提交
  await t.put(`/api/student/daily/${id}/answer`, { headers: H, data: { text: "答案" } });
  await t.post(`/api/student/daily/${id}/submit`, { headers: H, data: {} });
  expect((await view(s, stu)).toReview).toBe(1);
  expect((await (await s.get("/api/supervisor/students")).json()).students.find((x) => x.id === stu.id).dailyToReview).toBe(1);
  for (const bad of [{ score: 0, comment: "", rubricReleased: false }, { score: 6, comment: "", rubricReleased: false }, { score: 2.5, comment: "", rubricReleased: false },
    { score: "3", comment: "", rubricReleased: false }, { score: 3, comment: "x".repeat(2001), rubricReleased: false }, { score: 3, comment: "" }]) {
    expect((await g(bad)).status(), JSON.stringify(bad).slice(0, 50)).toBe(422);
  }
  const det0 = (await (await s.get(`/api/supervisor/daily/assignments/${id}`)).json()).assignment;
  expect(det0).toMatchObject({ status: "submitted", answerText: "答案", score: null });
  expect(det0.rubric.url).toContain("/api/supervisor/daily/files/");
  expect((await s.get(det0.rubric.url)).status()).toBe(200);
  const done = (await (await g({ score: 4, comment: "不错", rubricReleased: false })).json()).assignment;
  expect(done).toMatchObject({ status: "graded", score: 4, scoreBy: "supervisor", comment: "不错" });
  const sv = (await (await t.get(`/api/student/daily/${id}`)).json()).assignment;
  expect(sv).toMatchObject({ status: "graded", score: 4, comment: "不错", rubric: null });
  expect((await t.get(det0.rubric.url.replace("/supervisor/", "/student/"))).status()).toBe(404); // 没放开
  expect((await view(s, stu)).toReview).toBe(0);
  await g({ score: 4, comment: "不错", rubricReleased: true });
  const sv2 = (await (await t.get(`/api/student/daily/${id}`)).json()).assignment;
  expect(sv2.rubric).not.toBeNull();
  expect((await t.get(sv2.rubric.url)).status()).toBe(200);
  // 清除评分（没有 AI 评分）：回到“待评分”，学生看不到分数
  await g({ score: null, comment: "", rubricReleased: false });
  const sv3 = (await (await t.get(`/api/student/daily/${id}`)).json()).assignment;
  expect(sv3).toMatchObject({ status: "submitted", score: null, waiting: true, rubric: null });
  // 学生的本周统计
  await g({ score: 5, comment: "", rubricReleased: false });
  const d = await today(t);
  expect(d.week).toMatchObject({ count: 1, scored: 1, average: 5 });
  expect(d.total).toEqual({ count: 1, average: 5 });
  // 已推出的题不能删除
  const qid = db.prepare("SELECT question_id FROM dq_assignments WHERE id = ?").get(id).question_id;
  expect((await s.delete(`/api/supervisor/daily/questions/${qid}`, { headers: H })).status()).toBe(409);
});

test("权限：未登录 401；督导者不能用学生接口，学生不能用督导者接口；写作学生不能用每日一题；缺请求头 403", async ({ playwright, baseURL }) => {
  const { stu, s, t } = await setup(playwright, baseURL, { nQuestions: 1 });
  const anon = await playwright.request.newContext({ baseURL, storageState: ANON });
  expect((await anon.get("/api/student/daily")).status()).toBe(401);
  expect((await anon.get(`/api/supervisor/daily/students/${stu.id}`)).status()).toBe(401);
  expect((await s.get("/api/student/daily")).status()).toBe(403);
  expect((await t.get(`/api/supervisor/daily/students/${stu.id}`)).status()).toBe(403);
  const w = await makeWritingStudent();
  const wc = await loginCtx(playwright, baseURL, w.username);
  expect((await wc.get("/api/student/daily")).status()).toBe(403);
  expect((await t.post("/api/student/daily/1/submit", { data: {} })).status()).toBe(403);
  // 页面：AP 学生能打开，写作学生被送回自己的板块
  expect((await t.get("/apdemo/daily")).status()).toBe(200);
  expect((await wc.get("/apdemo/daily", { maxRedirects: 0 })).status()).toBe(302);
  expect((await anon.get("/apdemo/daily", { maxRedirects: 0 })).status()).toBe(302);
  expect((await s.get("/assets/js/daily.js")).status()).toBe(403);
  expect((await t.get("/assets/js/daily.js")).status()).toBe(200);
  await anon.dispose(); await wc.dispose();
});
