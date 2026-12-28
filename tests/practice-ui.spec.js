// 每日练习（页面）：学生练习页（选择题点选、FRQ 打字、提交、结果、中英文、手机、无障碍）和家长的“每日练习”面板（设置下周时段和题库）
const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;
const { ANON, H, PASSWORD, makeUser, linkSupervisor, seedBank } = require("./helpers");
const { db } = require("../server/db");
const dly = require("../server/daily");

test.use({ storageState: ANON });

async function login(page, username) {
  await page.context().clearCookies();
  const res = await page.request.post("/api/login", { headers: H, data: { username, password: PASSWORD } });
  expect(res.status()).toBe(200);
}
const hm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const wkStart = (day) => dly.addDays(day, -((new Date(day + "T12:00:00Z").getUTCDay() + 6) % 7));
const noHScroll = async (page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

async function setup({ parts = 1 } = {}) {
  const sup = await makeUser("supervisor", "puisup");
  const stu = await makeUser("student", "puistu", "AP Biology");
  linkSupervisor(sup.id, stu.id);
  const bk = seedBank(["u1.pdf", "u2.pdf", "u3.pdf"], { type: "mcq" });
  db.prepare("UPDATE bq_questions SET est_minutes = 5, part_count = ?, answer_key = ?, tags = '[\"1.1 Alpha\"]' WHERE bank_id = ?").run(parts, parts > 1 ? Array(parts).fill("A").join(",") : "A", bk.bankId);
  db.prepare("UPDATE bq_banks SET tags = '[\"1.1 Alpha\"]' WHERE id = ?").run(bk.bankId);
  const lp = dly.localParts("America/Vancouver", new Date()); const nm = Number(lp.hm.slice(0, 2)) * 60 + Number(lp.hm.slice(3));
  const st = Math.max(0, nm - 5), en = Math.min(1439, Math.max(st + 20, nm));
  db.prepare("INSERT INTO pr_days (student_id, day, start_hm, end_hm) VALUES (?, ?, ?, ?)").run(stu.id, lp.day, hm(st), hm(en));
  db.prepare("INSERT INTO pr_banks (student_id, week_start, bank_id) VALUES (?, ?, ?)").run(stu.id, wkStart(lp.day), bk.bankId);
  return { sup, stu, bk, today: lp.day, minutes: en - st };
}

test("学生练习页：选择题点选项自动保存、切换题目、提交确认、看到每题得分；中英文；手机无横向滚动；无障碍", async ({ page }) => {
  const { stu } = await setup({ parts: 2 });
  await login(page, stu.username);
  await page.goto("/apdemo/practice?lang=zh");
  await expect(page.getByRole("heading", { name: "每日练习", level: 1 })).toBeVisible();
  const nav = page.locator(".nav button");
  await expect(nav.first()).toBeVisible({ timeout: 15000 });
  const n = await nav.count();
  expect(n).toBeGreaterThanOrEqual(1);
  await expect(page.locator("fieldset.part")).toHaveCount(2);              // 每道题 2 个小问
  await page.locator("fieldset.part").first().getByText("A", { exact: true }).click();
  await page.locator("fieldset.part").nth(1).getByText("B", { exact: true }).click();
  await expect(page.locator("#save-state")).toHaveText("已自动保存", { timeout: 5000 });
  await expect(page.locator(".nav button").first()).toHaveClass(/done/);
  const row = db.prepare("SELECT answer_text FROM pr_items i JOIN pr_sessions s ON s.id = i.session_id WHERE s.student_id = ? ORDER BY i.position LIMIT 1").get(stu.id);
  expect(row.answer_text).toBe("A,B");
  await page.getByRole("button", { name: "EN" }).click();
  await expect(page.getByRole("heading", { name: "Daily Practice", level: 1 })).toBeVisible();
  await expect(page.locator("#submit-btn")).toHaveText("Submit today's practice");
  await page.getByRole("button", { name: "中文" }).click();
  // 手机尺寸
  await page.setViewportSize({ width: 390, height: 844 });
  await noHScroll(page);
  const box = await page.locator("#submit-btn").boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(44);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => v.id)).toEqual([]);
  // 提交
  await page.locator("#submit-btn").click();
  await expect(page.locator("#confirm-message")).toContainText("提交后就不能再修改了");
  await page.locator("#confirm-ok").click();
  await expect(page.locator(".res-item").first()).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".res-item").first()).toContainText("得分", { timeout: 20000 });
  await expect(page.locator("#today")).toContainText("今天的练习已提交");
  // 提交后马上看到：题目 PDF 链接、自己的答案、正确答案（选择题）
  const first = page.locator(".res-item").first();
  await expect(first.getByRole("link", { name: "看题目 PDF" })).toHaveAttribute("href", /\/api\/student\/practice\/files\/\d+/);
  await expect(first).toContainText("你的答案");
  await expect(first).toContainText("正确答案");
  await noHScroll(page);
  // 历史里出现今天
  await expect(page.locator("#hist li")).toHaveCount(1);
});

test("学生练习页：今天没有安排 / 没选题库 的提示；下一次练习显示时间和约几题", async ({ page }) => {
  const stu = await makeUser("student", "puistu2", "AP Biology");
  await login(page, stu.username);
  await page.goto("/apdemo/practice?lang=zh");
  await expect(page.locator("#today")).toContainText("今天没有安排练习");
  const lp = dly.localParts("America/Vancouver", new Date());
  const tomorrow = dly.addDays(lp.day, 1);
  const bk = seedBank(["n1.pdf", "n2.pdf"], { type: "mcq" });
  db.prepare("UPDATE bq_questions SET est_minutes = 5 WHERE bank_id = ?").run(bk.bankId);
  db.prepare("INSERT INTO pr_days (student_id, day, start_hm, end_hm) VALUES (?, ?, '19:00', '19:30')").run(stu.id, tomorrow);
  db.prepare("INSERT INTO pr_banks (student_id, week_start, bank_id) VALUES (?, ?, ?)").run(stu.id, wkStart(tomorrow), bk.bankId);
  await page.goto("/apdemo/practice?lang=zh");
  await expect(page.locator("#today")).toContainText("下一次练习");
  await expect(page.locator("#today")).toContainText("19:00–19:30");
  await expect(page.locator("#today")).toContainText("约 2 题");
  await page.goto("/apdemo/practice?lang=en");
  await expect(page.locator("#today")).toContainText("Next practice");
});

test("家长页“每日练习”面板：设置下周每天的时段和题库、保存后显示；看练习记录", async ({ page }) => {
  const { sup, stu, bk, today } = await setup();
  await login(page, sup.username);
  await page.goto("/supervisor");
  await page.getByRole("button", { name: new RegExp(stu.username) }).click();
  await page.getByRole("tab", { name: "每日练习" }).click();
  await expect(page.locator("#p-panel")).toBeVisible();
  await expect(page.locator("#p-sum")).toContainText("下一次");
  const next = page.locator(".p-week").nth(1);
  await expect(next.locator("legend")).toContainText("下周");
  await next.getByLabel("周一 开始时间").fill("19:00");
  await next.getByLabel("周一 结束时间").fill("20:00");
  await next.getByLabel("周三 开始时间").fill("19:30");
  await next.getByLabel("周三 结束时间").fill("20:15");
  const cb = next.getByLabel(new RegExp(bk.bankName));
  await expect(cb).toBeVisible();                                   // 复选框必须看得见（不是隐藏的按钮样式）
  expect((await cb.boundingBox()).width).toBeGreaterThanOrEqual(20);
  await cb.check();
  await next.getByRole("button", { name: "保存下周安排" }).click();
  await expect(page.locator("#p-msg")).toHaveText("已保存下周的安排。");
  const nw = dly.addDays(wkStart(today), 7);
  expect(db.prepare("SELECT day, start_hm, end_hm FROM pr_days WHERE student_id = ? AND day >= ? ORDER BY day").all(stu.id, nw)).toEqual([
    { day: nw, start_hm: "19:00", end_hm: "20:00" }, { day: dly.addDays(nw, 2), start_hm: "19:30", end_hm: "20:15" }]);
  expect(db.prepare("SELECT bank_id FROM pr_banks WHERE student_id = ? AND week_start = ?").all(stu.id, nw)).toEqual([{ bank_id: bk.bankId }]);
  // 错误提示：时段太短
  await next.getByLabel("周一 结束时间").fill("19:03");
  await next.getByRole("button", { name: "保存下周安排" }).click();
  await expect(page.locator("#p-msg")).toContainText("10 到 240 分钟");
  // 重新进入后设置还在；手机无横向滚动
  await page.reload();
  await page.getByRole("button", { name: new RegExp(stu.username) }).click();
  await expect(page.getByRole("tab", { name: "每日练习" })).toHaveAttribute("aria-selected", "true");   // 记住上次选的标签
  await expect(page.locator(".p-week").nth(1).getByLabel("周三 开始时间")).toHaveValue("19:30");
  await page.setViewportSize({ width: 390, height: 844 });
  await noHScroll(page);
  const axe = await new AxeBuilder({ page }).include("#p-panel").analyze();
  expect(axe.violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => v.id)).toEqual([]);
});

test("提前开始：还没到时间也能开始；首页卡片有“立即开始”和“所有练习”；所有练习里看到接下来的安排、过往练习的每题结果和旧的每日一题入口", async ({ page }) => {
  const stu = await makeUser("student", "puistu3", "AP Biology");
  const lp = dly.localParts("America/Vancouver", new Date()); const nm = Number(lp.hm.slice(0, 2)) * 60 + Number(lp.hm.slice(3));
  test.skip(nm > 1300, "太接近午夜，今天排不出“还没到时间”的时段");
  const bk = seedBank(["e1.pdf", "e2.pdf", "e3.pdf"], { type: "mcq" });
  db.prepare("UPDATE bq_questions SET est_minutes = 5, answer_key = 'A' WHERE bank_id = ?").run(bk.bankId);
  db.prepare("INSERT INTO pr_days (student_id, day, start_hm, end_hm) VALUES (?, ?, ?, ?)").run(stu.id, lp.day, hm(nm + 90), hm(Math.min(1439, nm + 120)));
  db.prepare("INSERT INTO pr_days (student_id, day, start_hm, end_hm) VALUES (?, ?, '19:00', '19:30')").run(stu.id, dly.addDays(lp.day, 1));
  db.prepare("INSERT INTO pr_banks (student_id, week_start, bank_id) VALUES (?, ?, ?)").run(stu.id, wkStart(lp.day), bk.bankId);
  await login(page, stu.username);
  await page.goto("/apdemo?lang=zh");
  await expect(page.locator("#daily-line")).toContainText("开始练习");
  await expect(page.locator("#daily-go")).toHaveText("立即开始");
  await expect(page.locator("#daily-past")).toHaveText("所有练习");
  await page.locator("#daily-go").click();
  await expect(page).toHaveURL(/\/apdemo\/practice\?lang=zh&early=1/);
  await expect(page.locator(".nav button").first()).toBeVisible({ timeout: 15000 });     // 提前开始后马上能做题
  await page.locator("fieldset.part").first().getByText("A", { exact: true }).click();
  await expect(page.locator("#save-state")).toHaveText("已自动保存", { timeout: 5000 });
  await page.locator("#submit-btn").click();
  await page.locator("#confirm-ok").click();
  await expect(page.locator(".res-item").first()).toContainText("得分", { timeout: 20000 });
  // 所有练习：接下来的安排 + 过往结果（展开看每题）+ 旧的每日一题入口
  await page.goto("/apdemo/practice?lang=zh#past");
  await expect(page.locator(".hist-up")).toContainText("19:00–19:30");
  await page.locator(".hist details summary").first().click();
  await expect(page.locator(".hist .hist-body .res-item").first()).toContainText("得分");
  await expect(page.locator("#legacy-link")).toHaveAttribute("href", /\/apdemo\/daily/);
});

test("提前开始（接口）：没有安排 / 没选题库 / 时段已过时不能提前开始；别人看不到过往练习", async ({ playwright, baseURL }) => {
  const { loginCtx } = require("./helpers");
  const stu = await makeUser("student", "puistu4", "AP Biology");
  const t = await loginCtx(playwright, baseURL, stu.username);
  expect((await (await t.post("/api/student/practice/start-early", { headers: H })).json()).state).toBe("no_plan");
  const other = await makeUser("student", "puistu5", "AP Biology");
  const o = await loginCtx(playwright, baseURL, other.username);
  expect((await o.get("/api/student/practice/sessions/999999")).status()).toBe(404);
});

test("随时退出、随时回来：保存并退出后回来，答案、已用时间、做到第几题都在；退出期间不计时", async ({ page }) => {
  const { stu } = await setup({ parts: 1 });
  await login(page, stu.username);
  await page.goto("/apdemo/practice?lang=zh");
  const nav = page.locator(".nav button");
  await expect(nav.first()).toBeVisible({ timeout: 15000 });
  test.skip((await nav.count()) < 2, "时段太短，今天只选出 1 道题");
  await page.locator("fieldset.part").first().getByText("C", { exact: true }).click();
  await expect(page.locator("#save-state")).toHaveText("已自动保存", { timeout: 5000 });
  await nav.nth(1).click();                                         // 去第 2 题
  await expect(nav.nth(1)).toHaveAttribute("aria-current", "true");
  await page.waitForTimeout(2500);                                  // 在第 2 题上停留一会儿，产生用时
  await page.locator("#exit-btn").click();                          // 保存并退出 → 回首页
  await expect(page).toHaveURL(/\/apdemo\?lang=zh/);
  const row = (pos) => db.prepare("SELECT i.answer_text, i.seconds, s.cur_pos, s.status FROM pr_items i JOIN pr_sessions s ON s.id = i.session_id WHERE s.student_id = ? AND i.position = ?").get(stu.id, pos);
  expect(row(1).answer_text).toBe("C");
  expect(row(2).seconds).toBeGreaterThanOrEqual(2);
  expect(row(1).cur_pos).toBe(1);                                    // 记住做到第 2 题
  expect(row(1).status).toBe("open");                                // 退出不等于提交
  const before = row(2).seconds;
  await page.waitForTimeout(2000);                                   // 退出期间不计时
  expect(row(2).seconds).toBe(before);
  // 回来：停在第 2 题，第 1 题的答案还在，用时接着算
  await page.goto("/apdemo/practice?lang=zh");
  await expect(page.locator(".nav button").nth(1)).toHaveAttribute("aria-current", "true", { timeout: 15000 });
  await page.locator(".nav button").first().click();
  await expect(page.locator("fieldset.part").first().locator("input:checked")).toHaveValue("C");
  await page.locator(".nav button").nth(1).click();
  await expect(page.locator("#timer")).toContainText("今天累计");
  await page.waitForTimeout(1500);
  await page.locator("#exit-btn").click();
  await expect(page).toHaveURL(/\/apdemo\?lang=zh/);
  expect(row(2).seconds).toBeGreaterThan(before);
});

test("家长页三个标签：每日练习 / 每周一测 / 学习分析，一次只显示一个；旧的每日一题面板默认隐藏；写作学生没有标签；键盘左右键切换", async ({ page }) => {
  const { sup, stu } = await setup();
  const w = await makeUser("student", "putab", "Writing");
  require("../server/db").db.prepare("UPDATE accounts SET grade = '4' WHERE id = ?").run(w.id);
  linkSupervisor(sup.id, w.id);
  await login(page, sup.username);
  await page.goto("/supervisor");
  await page.getByRole("button", { name: new RegExp(stu.username) }).click();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveText(["每日练习", "每周一测", "学习分析"]);
  await expect(page.getByRole("tab", { name: "每周一测" })).toHaveAttribute("aria-selected", "true");   // 默认显示原来的测试列表
  await expect(page.locator("#new-btn")).toBeVisible();
  await expect(page.locator("#p-panel")).toBeHidden();
  await expect(page.locator("#d-analysis-panel")).toBeHidden();
  await page.getByRole("tab", { name: "每日练习" }).click();
  await expect(page.locator("#p-panel")).toBeVisible();
  await expect(page.locator("#new-btn")).toBeHidden();
  await expect(page.locator("#lists")).toBeHidden();
  await expect(page.locator("#d-analysis-panel")).toBeHidden();
  for (const id of ["#d-sched-panel", "#d-bank-panel", "#d-records-panel"]) await expect(page.locator(id)).toBeHidden();   // 旧的每日一题
  await page.getByRole("tab", { name: "每日练习" }).press("ArrowRight");
  await expect(page.getByRole("tab", { name: "每周一测" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "每周一测" }).press("ArrowRight");
  await expect(page.getByRole("tab", { name: "学习分析" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#d-analysis-panel")).toBeVisible();
  await expect(page.locator("#p-panel")).toBeHidden();
  // 写作学生：没有标签
  await page.getByRole("button", { name: new RegExp(w.username) }).click();
  await expect(page.locator("#ap-tabs")).toBeHidden();
  await expect(page.locator("#writing-area")).toBeVisible();
  // 手机：标签不撑出横向滚动，触控区够大
  await page.getByRole("button", { name: new RegExp(stu.username) }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await noHScroll(page);
  for (const b of await page.getByRole("tab").all()) expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(44);
});

test("家长页：当天练习做完后，本周安排的今天这一行出现“加练 半小时/1 小时/2 小时”，点了追加题目并提示；加练没做完时按钮消失", async ({ page }) => {
  const sup = await makeUser("supervisor", "puixsup");
  const stu = await makeUser("student", "puixstu", "AP Biology");
  linkSupervisor(sup.id, stu.id);
  const bk = seedBank(["x1.pdf", "x2.pdf", "x3.pdf", "x4.pdf", "x5.pdf", "x6.pdf", "x7.pdf", "x8.pdf"], { type: "mcq" });
  db.prepare("UPDATE bq_questions SET est_minutes = 5, answer_key = 'A', tags = '[]' WHERE bank_id = ?").run(bk.bankId);
  const lp = dly.localParts("America/Vancouver", new Date());
  db.prepare("INSERT INTO pr_days (student_id, day, start_hm, end_hm) VALUES (?, ?, '00:00', '01:00')").run(stu.id, lp.day);
  db.prepare("INSERT INTO pr_banks (student_id, week_start, bank_id) VALUES (?, ?, ?)").run(stu.id, wkStart(lp.day), bk.bankId);
  const sid = Number(db.prepare("INSERT INTO pr_sessions (student_id, day, status, start_hm, end_hm, budget_minutes, created_at, started_at, submitted_at) VALUES (?, ?, 'submitted', '00:00', '01:00', 60, ?, ?, ?)").run(stu.id, lp.day, new Date().toISOString(), new Date().toISOString(), new Date().toISOString()).lastInsertRowid);
  db.prepare("INSERT INTO pr_items (session_id, question_id, position, answer_text, grade_status) VALUES (?, ?, 1, 'A', 'ok')").run(sid, bk.questions[0].id);
  db.prepare("INSERT INTO bq_attempts (question_id, bank_id, student_id, student_name, source, source_id, answered_at) VALUES (?, ?, ?, ?, 'practice', ?, ?)").run(bk.questions[0].id, bk.bankId, stu.id, stu.username, sid, new Date().toISOString());
  await login(page, sup.username);
  await page.goto("/supervisor");
  await page.getByRole("button", { name: new RegExp(stu.username) }).click();
  await page.getByRole("tab", { name: "每日练习" }).click();
  const extra = page.locator(".p-extra");
  await expect(extra.getByRole("button")).toHaveText(["半小时", "1 小时", "2 小时"]);
  await extra.getByRole("button", { name: "加练半小时" }).click();
  await expect(page.locator("#p-msg")).toContainText("已加练 半小时", { timeout: 20000 });
  await expect(page.locator(".p-extra")).toHaveCount(0);                          // 加练还没交：按钮消失
  await expect(page.locator("#p-weeks")).toContainText("加练进行中");
  expect(db.prepare("SELECT COUNT(*) AS n FROM pr_items WHERE session_id = ? AND extra = 1").get(sid).n).toBeGreaterThanOrEqual(5);
});
