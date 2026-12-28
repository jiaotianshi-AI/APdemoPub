// 每日一题（页面）：学生首页入口卡片、每日一题页（作答、提交、评分、记录、中英文、手机）、督导者面板（设置、题库、评分）
const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;
const fs = require("fs");
const path = require("path");
const { ANON, H, PASSWORD, makeUser, linkSupervisor, loginCtx, uploadPdf, pdf, seedBank } = require("./helpers");
const dailyMod = require("../server/daily");

test.use({ storageState: ANON });
const { db } = require("../server/db");
const shotDir = path.join(__dirname, "screenshots", "daily");

async function login(page, username) {
  await page.context().clearCookies();
  const res = await page.request.post("/api/login", { headers: H, data: { username, password: PASSWORD } });
  expect(res.status()).toBe(200);
}
async function scenario(playwright, baseURL, { nQuestions = 2, schedule = true } = {}) {
  const sup = await makeUser("supervisor", "dusup");
  const stu = await makeUser("student", "dustu", "AP Biology");
  linkSupervisor(sup.id, stu.id);
  const s = await loginCtx(playwright, baseURL, sup.username);
  for (let i = 0; i < nQuestions; i++) {
    const q = await uploadPdf(s, `q${i}.pdf`, "Q" + i), r = await uploadPdf(s, `r${i}.pdf`, "R" + i);
    const res = await s.post(`/api/supervisor/daily/students/${stu.id}/questions`, { headers: H, data: { title: "EGFR 信号 " + i, unit: 4, tags: ["信号转导", "细胞周期"], difficulty: 2, questionFileId: q.id, rubricFileId: r.id } });
    expect(res.status()).toBe(200);
  }
  if (schedule) expect((await s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: { time: "00:00", days: 127, paused: false, units: [] } })).status()).toBe(200);
  return { sup, stu, s };
}
const noAi = (id) => db.prepare("UPDATE dq_assignments SET ai_tries = 10 WHERE student_id = ?").run(id);
const noHScroll = async (page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
const shot = async (page, name) => { fs.mkdirSync(shotDir, { recursive: true }); await page.screenshot({ path: path.join(shotDir, name + ".png"), fullPage: true }); };

test("学生首页：“每日练习”卡片随状态变化（没有安排 / 可以开始）；旧的“每日一题”入口仍在", async ({ page, playwright, baseURL }) => {
  const { stu, s } = await scenario(playwright, baseURL, { schedule: false });
  await login(page, stu.username);
  await page.goto("/apdemo?lang=zh");
  await expect(page.locator("#mod-progress #h-daily")).toHaveText("每日练习"); // 并入“进度和测试”卡片
  await expect(page.locator("#mod-daily")).toHaveCount(0);
  await expect(page.locator("#daily-line")).toHaveText("今天没有练习安排");
  await expect(page.locator("#daily-stat")).toHaveText("还没有安排");
  await expect(page.locator("#daily-go")).toHaveCount(0);
  await expect(page.locator("#daily-past")).toHaveText("所有练习");
  await expect(page.locator("#daily-past")).toHaveAttribute("href", /\/apdemo\/practice\?lang=zh#past/);
  // 家长给今天排了练习（现在在时段里），题库里有题
  const bk = seedBank(["p1.pdf", "p2.pdf", "p3.pdf"], { type: "mcq" });
  db.prepare("UPDATE bq_questions SET est_minutes = 5 WHERE bank_id = ?").run(bk.bankId);
  const lp = dailyMod.localParts("America/Vancouver", new Date()); const nm = Number(lp.hm.slice(0, 2)) * 60 + Number(lp.hm.slice(3));
  const hmOf = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
  const st = Math.max(0, nm - 5);
  db.prepare("INSERT INTO pr_days (student_id, day, start_hm, end_hm) VALUES (?, ?, ?, ?)").run(stu.id, lp.day, hmOf(st), hmOf(Math.min(1439, Math.max(st + 20, nm))));
  db.prepare("INSERT INTO pr_banks (student_id, week_start, bank_id) VALUES (?, ?, ?)").run(stu.id, dailyMod.addDays(lp.day, -((new Date(lp.day + "T12:00:00Z").getUTCDay() + 6) % 7)), bk.bankId);
  await s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: { time: "00:00", days: 127, paused: false, units: [] } });
  await page.goto("/apdemo?lang=zh");
  await expect(page.locator("#daily-line")).toHaveText(/现在可以开始练习了|正在为你选题/);
  await expect(page.locator("#daily-go")).toHaveText(/立即开始|查看/);
  // 安排一场测试，截图里能看到进度条和“每周一测”的内容
  const mk = await s.post("/api/supervisor/assessments", { headers: H, data: { studentIds: [stu.id], scheduledWall: "2031-03-15T15:00", subject: "AP Biology", unit: "Review", unitStartDate: "2026-11-01", questionFileIds: [(await uploadPdf(s, "t.pdf", "T")).id] } });
  expect(mk.status()).toBe(201);
  await page.goto("/apdemo?lang=zh");
  await expect(page.locator("#h-weekly")).toBeVisible();
  await expect(page.locator("#h-weekly")).toHaveText("每周一测");
  // 每日一题和每周一测版式一致：标签 / 大字 / 状态标记 / 按钮；两排按钮的位置对齐，高度一样
  const geo = await page.evaluate(() => {
    const q = (sel) => { const n = document.querySelector(sel); const b = n.getBoundingClientRect(); return { top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width) }; };
    return { l: q("#daily-block"), r: q("#progress-body .assessment:not(#daily-block)"), lb: q("#daily-block .assessment-actions"), rb: q("#progress-body .assessment:not(#daily-block) .assessment-actions"),
      lcls: [...document.querySelectorAll("#daily-block .box-head > *, #daily-block .kv-row > *, #daily-block .daily-body > *, #daily-block .daily-body .kv-row > *")].map((n) => n.className.split(" ")[0]).filter(Boolean) };
  });
  expect(geo.l.top).toBe(geo.r.top);
  expect(geo.l.h).toBe(geo.r.h);
  expect(Math.abs(geo.l.w - geo.r.w)).toBeLessThanOrEqual(1);
  expect(geo.lb.top).toBe(geo.rb.top);
  expect(geo.lcls).toEqual(expect.arrayContaining(["box-title", "kv-label", "assessment-time", "status-badge", "assessment-actions"]));
  await shot(page, "home-zh");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.locator("#daily-go")).toBeVisible();
  await shot(page, "home-mobile-zh");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/apdemo?lang=en");
  await expect(page.locator("#daily-line")).toHaveText(/You can start practising now|Picking your questions/);
  await expect(page.locator("#daily-go")).toHaveText(/Start now|View/);
  const t = await loginCtx(playwright, baseURL, stu.username);
  await t.get("/api/student/daily");   // 旧的每日一题：第一次打开时推出今天的题
  const id = db.prepare("SELECT id FROM dq_assignments WHERE student_id = ?").get(stu.id).id;
  noAi(stu.id);
  await t.put(`/api/student/daily/${id}/answer`, { headers: H, data: { text: "ans" } });
  await t.post(`/api/student/daily/${id}/submit`, { headers: H, data: {} });
  await s.put(`/api/supervisor/daily/assignments/${id}/grade`, { headers: H, data: { score: 4, comment: "", rubricReleased: false } });
  // “过往题目”按钮：进入每日一题页的过往题目列表，可以展开看以前的题
  await page.goto("/apdemo/daily?lang=zh#past");
  await expect(page.getByRole("heading", { name: "过往题目" })).toBeVisible();
  await expect(page.locator(".hist details").first().locator("summary")).toContainText("4 / 5");
  await page.locator(".hist details").first().locator("summary").click();
  await expect(page.locator(".hist details").first().locator(".mine-ans")).toContainText("ans");
  await shot(page, "past-zh");
  await page.goto("/apdemo?lang=en");
  await expect(page.locator("#daily-past")).toHaveText("All practice");
  await t.dispose(); await s.dispose();
});

test("每日一题页（中文）：打开题目、打字自动保存、提交确认、等评分、评分后看到分数和反馈；过往记录可展开", async ({ page, playwright, baseURL }) => {
  const { stu, s } = await scenario(playwright, baseURL);
  await login(page, stu.username);
  await page.goto("/apdemo/daily?lang=zh");
  noAi(stu.id);
  await expect(page.getByRole("heading", { name: "每日一题", level: 1 })).toBeVisible();
  await expect(page.locator(".q-title")).toContainText("EGFR 信号");
  await expect(page.locator(".q-meta .chip").first()).toHaveText("Unit 4");
  await expect(page.locator(".q-meta")).not.toContainText("信号转导"); // 做完之前不显示知识点
  const open = page.getByRole("link", { name: "在新标签页打开题目（PDF）" });
  expect(await open.getAttribute("href")).toMatch(/^\/api\/student\/daily\/files\/\d+$/);
  // 上面是题目 PDF，答题区在它下面（最下面）
  await expect(page.locator(".q-frame")).toHaveAttribute("src", /^\/api\/student\/daily\/files\/\d+$/);
  const pos = await page.evaluate(() => { const f = document.querySelector(".q-frame").getBoundingClientRect(), a = document.querySelector("#answer").getBoundingClientRect(); return { fBottom: f.bottom, aTop: a.top, fW: f.width, aW: a.width }; });
  expect(pos.aTop).toBeGreaterThan(pos.fBottom);
  expect(Math.abs(pos.fW - pos.aW)).toBeLessThanOrEqual(1);
  await expect(page.locator("#week")).toHaveText("本周做了 0 题");
  await expect(page.locator("#hist-empty")).toHaveText("还没有做过题。");
  // 空答案提交 → 提示
  await page.locator("#submit-btn").click();
  await page.locator("#confirm-ok").click();
  await expect(page.locator("#msg")).toHaveText("请先写下你的答案，或上传手写答案的 PDF。");
  // 打字 → 自动保存
  await page.getByLabel("我的答案").fill("EGFR 激活后通过 RAS–ERK 通路促进细胞周期，抑制剂降低 ERK 磷酸化。");
  await expect(page.locator("#save-state")).toHaveText("已自动保存");
  const id = db.prepare("SELECT id FROM dq_assignments WHERE student_id = ?").get(stu.id).id;
  expect(db.prepare("SELECT answer_text FROM dq_assignments WHERE id = ?").get(id).answer_text).toContain("RAS–ERK");
  await shot(page, "student-open-zh");
  // 提交：先出确认框，取消不提交
  await page.locator("#submit-btn").click();
  await page.locator("#confirm-cancel").click();
  expect(db.prepare("SELECT status FROM dq_assignments WHERE id = ?").get(id).status).toBe("open");
  await page.locator("#submit-btn").click();
  await page.locator("#confirm-ok").click();
  await expect(page.locator("#waiting")).toHaveText("已提交，正在等待评分……评分好了这里会自动出现。");
  await expect(page.locator("#today")).toContainText("考察的知识点");
  await expect(page.locator("#today")).toContainText("信号转导"); // 提交后显示知识点
  await expect(page.locator(".mine-ans")).toContainText("RAS–ERK");
  await expect(page.locator("#answer")).toHaveCount(0);
  await shot(page, "student-waiting-zh");
  // 督导者评分（并放开判分标准）→ 刷新后学生看到分数、评语、判分标准链接
  const g = await s.put(`/api/supervisor/daily/assignments/${id}/grade`, { headers: H, data: { score: 4, comment: "要点基本齐全，注意写出对照组。", rubricReleased: true } });
  expect(g.status()).toBe(200);
  await page.reload();
  await expect(page.locator(".score-big")).toHaveText("4");
  await expect(page.locator(".fb").first()).toHaveText("要点基本齐全，注意写出对照组。");
  await expect(page.getByRole("link", { name: "查看判分标准（参考答案）" })).toBeVisible();
  await expect(page.locator("#week")).toHaveText("本周做了 1 题，平均 4 分");
  // 过往记录：展开
  const item = page.locator(".hist details").first();
  await expect(item.locator("summary")).toContainText("EGFR 信号");
  await expect(item.locator("summary")).toContainText("4 / 5");
  await item.locator("summary").click();
  await expect(item.locator(".mine-ans")).toContainText("RAS–ERK");
  await shot(page, "student-graded-zh");
  await s.dispose();
});

test("每日一题页（English）和各种“今天没有题”的状态", async ({ page, playwright, baseURL }) => {
  const { stu, s } = await scenario(playwright, baseURL, { schedule: false });
  await login(page, stu.username);
  await page.goto("/apdemo/daily?lang=en");
  await expect(page.getByRole("heading", { name: "Daily Question", level: 1 })).toBeVisible();
  await expect(page.locator(".state-text")).toHaveText("Your parent has not set up Daily Question yet.");
  await expect(page.locator("#hist-empty")).toHaveText("No questions done yet.");
  const set = (data) => s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: Object.assign({ time: "00:00", days: 127, paused: false, units: [] }, data) });
  await set({ paused: true });
  await page.reload();
  await expect(page.locator(".state-text")).toHaveText("Daily Question is paused.");
  await set({ units: [7] });
  await page.reload();
  await expect(page.locator(".state-text")).toContainText("You have finished every question");
  await set({ units: [] });
  await page.reload();
  await expect(page.getByRole("link", { name: "Open the question (PDF)" })).toBeVisible();
  await expect(page.getByLabel("My answer")).toBeVisible();
  await expect(page.getByRole("button", { name: "Submit answer" })).toBeVisible();
  // 语言切换后保持
  await page.getByRole("button", { name: "中文" }).click();
  await expect(page.getByRole("heading", { name: "每日一题", level: 1 })).toBeVisible();
  await s.dispose();
});

test("手机竖屏（390px）：每日一题页无横向滚动，按钮够大，无障碍检查通过", async ({ page, playwright, baseURL }) => {
  const { stu, s } = await scenario(playwright, baseURL);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, stu.username);
  await page.goto("/apdemo?lang=zh");
  await noHScroll(page);
  await page.goto("/apdemo/daily?lang=zh");
  await expect(page.locator("#answer")).toBeVisible();
  noAi(stu.id);
  await noHScroll(page);
  for (const sel of ["#submit-btn", ".open-q", "#file-input", ".lang-btn"]) {
    const box = await page.locator(sel).first().boundingBox();
    expect(box.height, sel).toBeGreaterThanOrEqual(44 - 0.5);
  }
  const res = await new AxeBuilder({ page }).analyze();
  expect(res.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target.join(" ")).join(" | ")), "open").toEqual([]);
  await page.getByLabel("我的答案").fill("answer");
  await expect(page.locator("#save-state")).toHaveText("已自动保存");
  await page.locator("#submit-btn").click(); await page.locator("#confirm-ok").click();
  await expect(page.locator("#waiting")).toBeVisible();
  const res2 = await new AxeBuilder({ page }).analyze();
  expect(res2.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target.join(" ")).join(" | ")), "submitted").toEqual([]);
  await shot(page, "student-mobile-zh");
  await s.dispose();
});

test("学生上传手写答案 PDF：显示文件、可以删除；只收 PDF", async ({ page, playwright, baseURL }) => {
  const { stu, s } = await scenario(playwright, baseURL);
  await login(page, stu.username);
  await page.goto("/apdemo/daily?lang=zh");
  noAi(stu.id);
  await page.locator("#file-input").setInputFiles({ name: "手写.pdf", mimeType: "application/pdf", buffer: pdf("hand") });
  await expect(page.getByRole("link", { name: "已上传：手写.pdf" })).toBeVisible();
  await page.locator("#rm-file").click();
  await expect(page.locator("#file-input")).toBeVisible();
  await page.locator("#file-input").setInputFiles({ name: "bad.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a pdf") });
  await expect(page.locator("#msg")).toHaveText("这个文件不是有效的 PDF。");
  await page.locator("#file-input").setInputFiles({ name: "好.pdf", mimeType: "application/pdf", buffer: pdf("hand2") });
  await page.locator("#submit-btn").click(); await page.locator("#confirm-ok").click();
  await expect(page.getByRole("link", { name: "我上传的 PDF" })).toBeVisible();
  await s.dispose();
});

test("督导者面板：设置日程和范围、添加/编辑/停用题库、查看作答并评分、学生按钮上的待评分提示", async ({ page, playwright, baseURL }) => {
  const { sup, stu, s } = await scenario(playwright, baseURL, { nQuestions: 1, schedule: false });
  await login(page, sup.username);
  await page.goto("/supervisor?legacy=1");   // 旧的“每日一题”面板暂时隐藏，加 ?legacy=1 才显示
  await page.getByRole("button", { name: new RegExp(stu.username) }).click();
  await page.getByRole("tab", { name: "每日练习" }).click();
  await expect(page.locator("#daily-area")).toBeVisible();
  await expect(page.locator("#d-sched-sum")).toContainText("还没设置");
  // 设置
  await page.locator("#d-sched-panel > summary").click();
  await page.locator("#d-time").fill("00:00");
  await page.locator("#d-days-weekdays").click();
  await page.getByLabel("Unit 4", { exact: true }).check({ force: true });
  await page.locator("#d-sched-save").click();
  await expect(page.locator("#d-sched-msg")).toHaveText("已保存。");
  await expect(page.locator("#d-sched-sum")).toContainText("周一至周五 00:00");
  await expect(page.locator("#d-sched-sum")).toContainText("Unit 4");
  expect(db.prepare("SELECT days, units FROM dq_settings WHERE student_id = ?").get(stu.id)).toMatchObject({ days: 31, units: "4" });
  // 题库：添加
  await page.locator("#d-bank-panel > summary").click();
  await expect(page.locator("#d-questions")).toContainText("EGFR 信号 0");
  await page.locator("#d-q-save").click();
  await expect(page.locator("#d-q-msg")).toHaveText("请填写题目名称。");
  await page.locator("#d-q-title").fill("线粒体遗传");
  await page.locator("#d-q-unit").selectOption("5");
  await page.locator("#d-q-diff").selectOption("3");
  await page.locator("#d-q-tags").fill("线粒体, 母系遗传，异质性");
  await page.locator("#d-q-save").click();
  await expect(page.locator("#d-q-msg")).toHaveText("请选择题目 PDF。");
  await page.locator("#d-q-qfile").setInputFiles({ name: "q.pdf", mimeType: "application/pdf", buffer: pdf("q") });
  await page.locator("#d-q-rfile").setInputFiles({ name: "r.pdf", mimeType: "application/pdf", buffer: pdf("r") });
  await page.locator("#d-q-save").click();
  await expect(page.locator("#d-q-msg")).toHaveText("已添加。");
  const item = page.locator("#d-questions li", { hasText: "线粒体遗传" });
  await expect(item).toContainText("Unit 5 · 较难 · 线粒体、母系遗传、异质性 · 未推出");
  expect(await item.getByRole("link", { name: "题目 PDF：线粒体遗传" }).getAttribute("href")).toMatch(/^\/api\/supervisor\/daily\/files\/\d+$/);
  // 编辑
  await item.getByRole("button", { name: "编辑：线粒体遗传" }).click();
  await expect(page.locator("#d-q-files")).toBeHidden();
  await page.locator("#d-q-title").fill("线粒体遗传（母系）");
  await page.locator("#d-q-save").click();
  await expect(page.locator("#d-q-msg")).toHaveText("已保存修改。");
  const item2 = page.locator("#d-questions li", { hasText: "线粒体遗传（母系）" });
  await item2.getByRole("button", { name: "停用：线粒体遗传（母系）" }).click();
  await expect(item2).toContainText("已停用");
  await item2.getByRole("button", { name: "启用：线粒体遗传（母系）" }).click();
  await expect(item2).toContainText("未推出");
  await expect(page.locator("#d-bank-sum")).toContainText("共 2 道");
  // 学生作答 → 督导者评分
  const t = await loginCtx(playwright, baseURL, stu.username);
  db.prepare("UPDATE dq_settings SET days = 127, units = '' WHERE student_id = ?").run(stu.id);
  const d = await (await t.get("/api/student/daily")).json();
  noAi(stu.id);
  await t.put(`/api/student/daily/${d.current.id}/answer`, { headers: H, data: { text: "学生的答案 ABC" } });
  await t.post(`/api/student/daily/${d.current.id}/submit`, { headers: H, data: {} });
  await page.reload();
  const btn = page.getByRole("button", { name: new RegExp(stu.username) });
  await btn.click();
  await expect(btn).toContainText("每日一题待评分（1）");
  await page.locator("#d-records-panel > summary").click();
  await expect(page.locator("#d-records-sum")).toContainText("待评分 1");
  await page.getByRole("button", { name: /查看：/ }).first().click();
  await expect(page.locator("#d-dialog")).toBeVisible();
  await expect(page.locator("#d-dlg-body")).toContainText("学生的答案 ABC");
  await expect(page.locator("#d-dlg-body")).toContainText("还没有 AI 评分");
  await shot(page, "supervisor-dialog");
  await page.locator("#d-score").selectOption("5");
  await page.locator("#d-comment").fill("很好");
  await page.locator("#d-release").check();
  await page.locator("#d-dlg-save").click();
  await expect(page.locator("#d-dlg-msg")).toHaveText("已保存。");
  await page.locator("#d-dlg-close").click();
  await expect(btn).not.toContainText("每日一题待评分");
  await expect(page.locator("#d-records")).toContainText("5 / 5");
  expect(db.prepare("SELECT score, score_by, comment, rubric_released FROM dq_assignments WHERE id = ?").get(d.current.id)).toMatchObject({ score: 5, score_by: "supervisor", comment: "很好", rubric_released: 1 });
  await shot(page, "supervisor-panel");
  await t.dispose(); await s.dispose();
});

test("督导者面板（手机）：无横向滚动；写作学生不显示每日一题", async ({ page, playwright, baseURL }) => {
  const { sup, stu, s } = await scenario(playwright, baseURL, { nQuestions: 2 });
  const { makeWritingStudent } = require("./helpers");
  const w = await makeWritingStudent(); linkSupervisor(sup.id, w.id);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, sup.username);
  await page.goto("/supervisor?legacy=1");   // 旧的“每日一题”面板暂时隐藏，加 ?legacy=1 才显示
  await page.getByRole("button", { name: new RegExp(stu.username) }).click();
  await page.getByRole("tab", { name: "每日练习" }).click();
  await expect(page.locator("#daily-area")).toBeVisible();
  for (const p of ["#d-sched-panel", "#d-bank-panel", "#d-records-panel"]) await page.locator(p + " > summary").click();
  await noHScroll(page);
  await shot(page, "supervisor-mobile");
  const res = await new AxeBuilder({ page }).include("#daily-area").analyze();
  expect(res.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target.join(" ")).join(" | "))).toEqual([]);
  await page.getByRole("button", { name: new RegExp(w.username) }).click();
  await expect(page.locator("#daily-area")).toBeHidden();
  await s.dispose();
});
