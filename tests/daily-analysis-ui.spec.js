// 每日一题·第二步（督导者页面）：学习分析面板——热力图、选重点知识点、报告区域、手机、无障碍
const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;
const fs = require("fs");
const path = require("path");
const { ANON, H, PASSWORD, makeUser, linkSupervisor, loginCtx, uploadPdf } = require("./helpers");

test.use({ storageState: ANON });
const { db } = require("../server/db");
const shotDir = path.join(__dirname, "screenshots", "daily");
const shot = async (page, name) => { fs.mkdirSync(shotDir, { recursive: true }); await page.screenshot({ path: path.join(shotDir, name + ".png"), fullPage: true }); };

async function login(page, username) {
  await page.context().clearCookies();
  expect((await page.request.post("/api/login", { headers: H, data: { username, password: PASSWORD } })).status()).toBe(200);
}
async function scenario(playwright, baseURL) {
  const sup = await makeUser("supervisor", "anusup");
  const stu = await makeUser("student", "anustu", "AP Biology");
  linkSupervisor(sup.id, stu.id);
  const s = await loginCtx(playwright, baseURL, sup.username);
  let n = 0;
  const add = async (unit, tags, score) => {
    const q = await uploadPdf(s, "q.pdf", "Q"), r = await uploadPdf(s, "r.pdf", "R");
    await s.post(`/api/supervisor/daily/students/${stu.id}/questions`, { headers: H, data: { title: "题", unit, tags, difficulty: 2, questionFileId: q.id, rubricFileId: r.id } });
    if (score === undefined) return;
    const qid = db.prepare("SELECT MAX(id) AS id FROM dq_questions WHERE student_id = ?").get(stu.id).id;
    const d = new Date(Date.UTC(2026, 0, 1 + n++)).toISOString().slice(0, 10);
    db.prepare(`INSERT INTO dq_assignments (student_id, question_id, assigned_day, assigned_at, status, answer_text, submitted_at, ai_tries, score, score_by, graded_at)
      VALUES (?, ?, ?, ?, 'graded', 'x', ?, 10, ?, 'supervisor', ?)`).run(stu.id, qid, d, d + "T10:00:00Z", d + "T11:00:00Z", score, d + "T12:00:00Z");
  };
  return { sup, stu, s, add };
}
async function open(page, d) {
  await page.goto("/supervisor");
  await page.getByRole("button", { name: new RegExp(d.stu.username) }).click();
  await page.getByRole("tab", { name: "学习分析" }).click();
  await expect(page.locator("#daily-area")).toBeVisible();
  await page.locator("#d-analysis-panel > summary").click();
}
const cell = (page, tag) => page.locator("#d-heat .heat-cell", { hasText: tag }).first();

test("学习分析面板：还没有评分时的提示；有数据后显示按 Unit 分组的热力图，每个格子写明平均分、次数、强弱", async ({ page, playwright, baseURL }) => {
  const d = await scenario(playwright, baseURL);
  await login(page, d.sup.username);
  await open(page, d);
  await expect(page.locator("#d-analysis-empty")).toBeVisible();
  await expect(page.locator("#d-analysis-body")).toBeHidden();
  await d.add(1, ["Enzymes"], 2); await d.add(1, ["Enzymes"], 3); await d.add(2, ["Mitosis"], 5); await d.add(2, ["Mitosis"], 4); await d.add(2, ["Meiosis"], 4); await d.add(3, ["Photosynthesis"]);
  await page.reload();
  await open(page, d);
  await expect(page.locator("#d-analysis-sum")).toContainText("已评分 5 题");
  await expect(page.locator("#d-analysis-body")).toBeVisible();
  await expect(cell(page, "Enzymes")).toContainText("2.5 分 · 2 次 · 弱");
  await expect(cell(page, "Enzymes")).toHaveClass(/level-weak/);
  await expect(cell(page, "Mitosis")).toContainText("4.5 分 · 2 次 · 强");
  await expect(cell(page, "Meiosis")).toContainText("1 次 · 数据少");
  await expect(cell(page, "Photosynthesis")).toContainText("未做过");
  await expect(page.locator(".heat-unit-head").first()).toContainText("Unit 1");
  await expect(page.locator(".heat-unit-head").first()).toContainText("偏弱");
  await d.s.dispose();
});

test("选重点知识点：点格子选中/取消，保存后刷新还在；最多 12 个；报告区域在数据不足时说明原因", async ({ page, playwright, baseURL }) => {
  const d = await scenario(playwright, baseURL);
  await d.add(1, ["Enzymes"], 2); await d.add(2, ["Mitosis"], 5);
  await login(page, d.sup.username);
  await open(page, d);
  await expect(page.locator("#d-report")).toContainText("至少要有 3 道已评分的题");
  await expect(page.locator("#d-report-btn")).toBeDisabled();
  await expect(page.locator("#d-focus-save")).toBeDisabled();
  await cell(page, "Enzymes").click();
  await expect(cell(page, "Enzymes")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#d-focus-count")).toContainText("已选 1 / 12");
  await expect(page.locator("#d-focus-count")).toContainText("还没保存");
  await cell(page, "Enzymes").click();
  await expect(cell(page, "Enzymes")).toHaveAttribute("aria-pressed", "false");
  await cell(page, "Enzymes").click();
  await cell(page, "Mitosis").click();
  await page.locator("#d-focus-save").click();
  await expect(page.locator("#d-focus-msg")).toHaveText("已保存。");
  await expect(page.locator("#d-analysis-sum")).toContainText("重点 2 个");
  expect(db.prepare("SELECT tag FROM dq_focus WHERE student_id = ? ORDER BY tag").all(d.stu.id).map((r) => r.tag)).toEqual(["Enzymes", "Mitosis"]);
  await page.reload();
  await open(page, d);
  await expect(cell(page, "Enzymes")).toHaveAttribute("aria-pressed", "true");
  await expect(cell(page, "Mitosis")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#d-focus-count")).not.toContainText("还没保存");
  await d.s.dispose();
});

test("学习分析面板：触控区 ≥44px、axe 无严重问题、手机无横向滚动；截图", async ({ page, playwright, baseURL }) => {
  const d = await scenario(playwright, baseURL);
  const tags = ["Enzymes", "ATP", "Mitosis", "Meiosis", "Signal transduction", "Gene expression"];
  const scores = [2, 3, 5, 4, 2, 4];
  for (let i = 0; i < 6; i++) { await d.add(1 + (i % 3), [tags[i]], scores[i]); await d.add(1 + (i % 3), [tags[i]], scores[i] === 2 ? 1 : scores[i]); }
  await d.add(5, ["Evolution"]);
  // 手工放一份报告（AI 报告本身在 ai.spec.js 里测）
  const rep = { summary: "整体不错，酶和信号转导需要加强。", strengths: ["Mitosis 掌握得不错"], weaknesses: [{ tag: "Enzymes", reason: "平均 1.5 分。", suggestion: "多练习酶的活性位点。" }, { tag: "Signal transduction", reason: "两次都偏低。", suggestion: "画一遍通路。" }], nextSteps: "每天一题继续，下周重点看酶。" };
  db.prepare("INSERT INTO dq_reports (student_id, created_at, graded_count, model, content) VALUES (?, ?, 12, 'claude-test', ?)").run(d.stu.id, new Date().toISOString(), JSON.stringify(rep));
  await login(page, d.sup.username);
  await open(page, d);
  await expect(page.locator("#d-report")).toContainText("整体不错");
  await expect(page.getByRole("button", { name: "加入重点：Enzymes" })).toBeVisible();
  await page.getByRole("button", { name: "加入重点：Enzymes" }).click();
  await expect(page.getByRole("button", { name: "已是重点：Enzymes" })).toBeDisabled();
  await expect(cell(page, "Enzymes")).toHaveAttribute("aria-pressed", "true");
  await shot(page, "analysis-supervisor");
  const small = await page.locator("#d-analysis-panel button:visible").evaluateAll((a) => a.filter((b) => b.getBoundingClientRect().height < 44 - 0.5).map((b) => b.textContent));
  expect(small).toEqual([]);
  const res = await new AxeBuilder({ page }).include("#d-analysis-panel").analyze();
  expect(res.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target.join(" ")).join(" | "))).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await open(page, d);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(page, "analysis-supervisor-mobile");
  await d.s.dispose();
});
