// 意见与计划：提建议页面（手机为主、语音输入）、各首页右下角的悬浮按钮、后台“意见与计划”页面（筛选、改状态、导出）
const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;
const { ANON, H, PASSWORD, uid, makeUser, makeWritingStudent, linkSupervisor, loginCtx } = require("./helpers");

test.use({ storageState: ANON, viewport: { width: 390, height: 844 } });

const now = () => new Date().toISOString();
async function login(page, username) {
  await page.context().clearCookies();
  const res = await page.request.post("/api/login", { headers: H, data: { username, password: PASSWORD } });
  expect(res.status()).toBe(200);
}
async function stubThumbs(page) {
  const GIF = Buffer.from("R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=", "base64");
  await page.route("https://i.ytimg.com/**", (r) => r.fulfill({ contentType: "image/gif", body: GIF }));
}
// 假的浏览器语音识别：start() 后，测试里调用 window.__say(文字, 是否最终) 模拟识别结果
async function fakeSpeech(page, { fail } = {}) {
  await page.addInitScript((failCode) => {
    window.SpeechRecognition = class {
      constructor() { window.__rec = this; this.started = false; }
      start() { if (failCode) { setTimeout(() => this.onerror && this.onerror({ error: failCode }), 20); setTimeout(() => this.onend && this.onend(), 40); return; } this.started = true; }
      stop() { this.started = false; setTimeout(() => this.onend && this.onend(), 0); }
    };
    window.__say = (text, isFinal) => {
      const r = window.__rec;
      const res = Object.assign([{ transcript: text }], { isFinal });
      r.onresult({ resultIndex: 0, results: [res] });
    };
  }, fail || null);
}

test("提建议页：写意见并提交 → 出现在“我提过的意见”里（账号、时间由服务器记录）；删除有确认；草稿刷新后还在", async ({ page }) => {
  const { db } = require("../server/db");
  const u = await makeUser("student", "nuiw", "AP Biology");
  await login(page, u.username);
  await page.goto("/note?lang=zh&from=/apdemo");
  await expect(page.locator("h1")).toHaveText("提建议");
  await expect(page.locator("#back-link")).toHaveAttribute("href", "/apdemo");
  await expect(page.locator("#privacy")).toContainText("不要在这里写你的真实姓名");
  await expect(page.locator("#empty")).toBeVisible();
  // 空内容
  await page.click("#send-btn");
  await expect(page.locator("#msg")).toHaveText("请先写点什么。");
  // 草稿：写了没提交，刷新后还在
  await page.fill("#text", "首页的字再大一点");
  await expect(page.locator("#count")).toHaveText("8 / 2000");
  await page.reload();
  await expect(page.locator("#text")).toHaveValue("首页的字再大一点");
  // 提交
  await page.click("#send-btn");
  await expect(page.locator("#msg")).toHaveText("已提交，谢谢你！");
  await expect(page.locator("#text")).toHaveValue("");
  const item = page.locator("#notes .note-item").first();
  await expect(item.locator(".note-text")).toHaveText("首页的字再大一点");
  await expect(item.locator(".note-status")).toHaveText("已提交");
  const row = db.prepare("SELECT * FROM notes WHERE account_id = ?").get(u.id);
  expect([row.username, row.role, row.direction, row.source, row.status]).toEqual([u.username, "student", "apdemo", "/apdemo", "new"]);
  // 草稿被清掉了
  await page.reload();
  await expect(page.locator("#text")).toHaveValue("");
  await expect(page.locator("#notes .note-item")).toHaveCount(1);
  // 管理员回复和状态：作者能看到
  db.prepare("UPDATE notes SET status = 'planned', admin_reply = '好建议，已排进计划' WHERE id = ?").run(row.id);
  await page.reload();
  await expect(page.locator(".note-status").first()).toHaveText("计划中");
  await expect(page.locator(".note-reply-text").first()).toHaveText("好建议，已排进计划");
  // 删除：取消不删，确认才删
  await page.getByRole("button", { name: /^删除：/ }).click();
  await expect(page.locator("#confirm-dialog")).toBeVisible();
  await page.click("#confirm-cancel");
  await expect(page.locator("#notes .note-item")).toHaveCount(1);
  await page.getByRole("button", { name: /^删除：/ }).click();
  await page.click("#confirm-ok");
  await expect(page.locator("#notes .note-item")).toHaveCount(0);
  await expect(page.locator("#empty")).toBeVisible();
});

test("语音输入：点“说话”→ 识别出的文字进入输入框；点“停止”结束；提交前自动停止；选择说话的语言", async ({ page }) => {
  await fakeSpeech(page);
  const u = await makeUser("supervisor", "nuiv");
  await login(page, u.username);
  await page.goto("/note?lang=zh");
  const mic = page.locator("#mic-btn");
  await expect(mic).toBeVisible();
  await expect(page.locator("#mic-lang")).toHaveValue("zh-CN");
  await expect(page.locator("#privacy")).toBeHidden(); // 只有学生看到“不要写个人信息”的提示
  await page.fill("#text", "已有内容。");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#mic-label")).toHaveText("停止");
  expect(await page.evaluate(() => window.__rec.lang)).toBe("zh-CN");
  await expect(page.locator("#live")).toHaveText("正在听……");
  await page.evaluate(() => window.__say("导出功能要加上", false)); // 识别中（还没定稿）：只在提示条里显示
  await expect(page.locator("#live")).toContainText("导出功能要加上");
  await expect(page.locator("#text")).toHaveValue("已有内容。");
  await page.evaluate(() => window.__say("导出功能要加上日期范围", true)); // 定稿：写进输入框，接在原来内容后面
  await expect(page.locator("#text")).toHaveValue("已有内容。导出功能要加上日期范围");
  await expect(page.locator("#count")).toHaveText("16 / 2000");
  await mic.click(); // 停止
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#mic-label")).toHaveText("说话");
  // 英文：说话的语言可以单独选；英文单词之间补空格
  await page.fill("#text", "Hello");
  await page.selectOption("#mic-lang", "en-US");
  await mic.click();
  expect(await page.evaluate(() => window.__rec.lang)).toBe("en-US");
  await page.evaluate(() => window.__say("world", true));
  await expect(page.locator("#text")).toHaveValue("Hello world");
  // 说话中直接点“提交”：先停止再提交
  await page.click("#send-btn");
  await expect(page.locator("#msg")).toHaveText("已提交，谢谢你！");
  expect(await page.evaluate(() => window.__rec.started)).toBe(false);
  await expect(page.locator("#notes .note-text").first()).toHaveText("Hello world");
});

test("语音输入：浏览器不支持时没有“说话”按钮，提示用手机键盘上的话筒；没有权限时给出说明", async ({ page }) => {
  const u = await makeUser("support", "nuin");
  await login(page, u.username);
  await page.addInitScript(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; });
  await page.goto("/note?lang=zh");
  await expect(page.locator("#mic-btn")).toBeHidden();
  await expect(page.locator("#mic-lang")).toBeHidden();
  await expect(page.locator("#voice-hint")).toContainText("这个浏览器没有“说话”按钮，请点手机键盘上的话筒按钮");
  // 没有麦克风权限
  const p2 = await page.context().newPage();
  await fakeSpeech(p2, { fail: "not-allowed" });
  await p2.goto("/note?lang=zh");
  await p2.locator("#mic-btn").click();
  await expect(p2.locator("#msg")).toContainText("没有麦克风权限");
  await expect(p2.locator("#mic-btn")).toHaveAttribute("aria-pressed", "false");
  await p2.goto("/note?lang=en");
  await p2.locator("#mic-btn").click();
  await expect(p2.locator("#msg")).toContainText("No microphone permission");
});

test("语言：学生按页面语言（?lang / 已选的语言），其他角色默认中文；时间按账号时区显示；返回首页按角色", async ({ page }) => {
  const homes = { admin: "/admin", supervisor: "/supervisor", support: "/pending" };
  for (const [type, home] of Object.entries(homes)) {
    const u = await makeUser(type, "nuil");
    await login(page, u.username);
    await page.goto("/note");
    await expect(page.locator("h1")).toHaveText("提建议");
    await expect(page.locator("#back-link")).toHaveAttribute("href", home);
  }
  const w = await makeWritingStudent();
  await login(page, w.username);
  await page.goto("/note?lang=en&from=/writing");
  await expect(page.locator("h1")).toHaveText("Feedback");
  await expect(page.locator("#back-link")).toHaveAttribute("href", "/writing");
  await expect(page.locator("#privacy")).toContainText("Please do not write your real name");
  await page.fill("#text", "More topics please");
  await page.click("#send-btn");
  await expect(page.locator("#msg")).toHaveText("Sent. Thank you!");
  await expect(page.locator(".note-status").first()).toHaveText("Sent");
  await expect(page.locator(".note-time").first()).toContainText(/\d{4}/);
  // 切换语言：中文
  await page.getByRole("button", { name: "中文" }).click();
  await expect(page.locator("h1")).toHaveText("提建议");
  await expect(page.locator(".note-status").first()).toHaveText("已提交");
  await page.reload();
  await expect(page.locator("h1")).toHaveText("提建议"); // 记住了
});

test("悬浮按钮：各个首页都有“提建议”，点了进入 /note 并记录来源页面；测试页、写作页、登录页没有", async ({ page }) => {
  const { db } = require("../server/db");
  await stubThumbs(page);
  const cases = [];
  const ap = await makeUser("student", "nufa", "AP Biology");
  const wr = await makeWritingStudent();
  const sup = await makeUser("supervisor", "nufs");
  const adm = "e2e_admin";
  const spt = await makeUser("support", "nufp");
  cases.push([ap.username, "/apdemo"], [wr.username, "/writing"], [sup.username, "/supervisor"], [adm, "/admin"], [adm, "/admin/ai"], [adm, "/admin/writing"], [spt.username, "/pending"]);
  for (const [user, path] of cases) {
    await login(page, user);
    await page.goto(path);
    const fab = page.locator("#note-fab");
    await expect(fab, path).toBeVisible();
    await expect(fab, path).toHaveAttribute("href", new RegExp("^/note\\?from=" + encodeURIComponent(path).replace(/\//g, "%2F") + "&lang="));
    const box = await fab.boundingBox();
    expect(box.height, path).toBeGreaterThanOrEqual(44);
    const vp = page.viewportSize();
    expect(box.x + box.width, path).toBeLessThanOrEqual(vp.width); // 不超出屏幕
    expect(box.y + box.height, path).toBeLessThanOrEqual(vp.height);
  }
  // 不显示的页面：登录、改密码、写作页（孩子正在写）、测试页
  const anon = await page.context().newPage();
  await anon.context().clearCookies();
  await anon.goto("/login");
  await expect(anon.locator("#note-fab")).toHaveCount(0);
  await login(page, wr.username);
  await page.goto("/writing/write");
  await expect(page.locator("#today")).not.toBeEmpty();
  await expect(page.locator("#note-fab")).toHaveCount(0);
  await login(page, ap.username);
  await page.goto("/apdemo/exam?id=1");
  await page.waitForLoadState("networkidle");
  await expect(page.locator("#note-fab")).toHaveCount(0);
  // 点击：进入 /note，提交后记录“从哪个页面”
  await page.goto("/apdemo?lang=en");
  await expect(page.locator("#note-fab")).toContainText("Feedback");
  await page.locator("#note-fab").click();
  await expect(page).toHaveURL(/\/note\?from=%2Fapdemo&lang=en$/);
  await expect(page.locator("h1")).toHaveText("Feedback");
  await page.fill("#text", "from the AP page");
  await page.click("#send-btn");
  await expect(page.locator("#msg")).toHaveText("Sent. Thank you!");
  expect(db.prepare("SELECT source FROM notes WHERE account_id = ?").get(ap.id).source).toBe("/apdemo");
  // 语言跟着页面切换
  await page.goto("/apdemo?lang=zh");
  await expect(page.locator("#note-fab")).toContainText("提建议");
  await page.getByRole("button", { name: "EN", exact: true }).click();
  await expect(page.locator("#note-fab")).toContainText("Feedback");
});

test("悬浮按钮：管理员页面上的红点 = 新意见条数；其他角色没有红点", async ({ page }) => {
  const { db } = require("../server/db");
  const u = await makeUser("student", "nudot", "AP Biology");
  const t = now();
  const ins = db.prepare("INSERT INTO notes (account_id, username, role, body, created_at, updated_at) VALUES (?, ?, 'student', 'x', ?, ?)");
  ins.run(u.id, u.username, t, t); ins.run(u.id, u.username, t, t);
  await login(page, "e2e_admin");
  await page.goto("/admin");
  // 其他测试同时也在增删“新”意见，所以不比较确切数字：红点上有数字，而且不小于刚刚加的 2 条
  await expect(page.locator("#note-fab .note-fab-num")).toHaveText(/^\d+\+?$/);
  const shown = parseInt(await page.locator("#note-fab .note-fab-num").textContent(), 10);
  expect(shown).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("link", { name: /提建议.*条新意见/ })).toBeVisible(); // 读屏软件的名称包含可见文字
  await login(page, u.username);
  await page.goto("/apdemo");
  await expect(page.locator("#note-fab")).toBeVisible();
  await expect(page.locator("#note-fab .note-fab-dot")).toBeHidden();
});

test("提建议页：手机竖屏无横向滚动；无障碍（axe）；触控目标 ≥ 44px", async ({ page }) => {
  await fakeSpeech(page);
  const u = await makeUser("student", "nua11y", "AP Biology");
  await login(page, u.username);
  const { db } = require("../server/db");
  db.prepare("INSERT INTO notes (account_id, username, role, direction, body, status, admin_reply, created_at, updated_at) VALUES (?, ?, 'student', 'apdemo', ?, 'done', '谢谢', ?, ?)").run(u.id, u.username, "一条很长的意见 ".repeat(30), now(), now());
  for (const lang of ["zh", "en"]) {
    await page.goto("/note?lang=" + lang);
    await expect(page.locator("#notes .note-item")).toHaveCount(1);
    const sw = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    expect(sw[0], lang).toBeLessThanOrEqual(sw[1]);
    const res = await new AxeBuilder({ page }).analyze();
    expect(res.violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => lang + " " + v.id + ": " + v.nodes.map((n) => n.target.join(" ")).join(" | "))).toEqual([]);
    const small = await page.evaluate(() => Array.from(document.querySelectorAll("button, a[href], input, select, textarea")).filter((e) => e.offsetParent !== null)
      .map((e) => { const b = e.getBoundingClientRect(); return { n: e.tagName + "#" + (e.id || e.textContent.trim().slice(0, 12)), w: Math.round(b.width), h: Math.round(b.height) }; })
      .filter((x) => x.h < 44 || x.w < 44));
    expect(small, lang).toEqual([]);
  }
});

// ---------------- 后台 ----------------
async function seedNotes(prefix) {
  const { db } = require("../server/db");
  const u1 = await makeUser("student", prefix + "a", "AP Biology"), u2 = await makeUser("supervisor", prefix + "b");
  const ins = db.prepare("INSERT INTO notes (account_id, username, role, direction, body, source, status, admin_reply, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)");
  const t = (iso) => new Date(iso).toISOString();
  ins.run(u1.id, u1.username, "student", "apdemo", `${prefix} 按钮太小`, "/apdemo", "new", t("2032-03-10T20:00:00Z"), t("2032-03-10T20:00:00Z"));
  ins.run(u1.id, u1.username, "student", "apdemo", `${prefix} 想要深色模式`, "/apdemo", "planned", t("2032-03-11T20:00:00Z"), t("2032-03-11T20:00:00Z"));
  ins.run(u2.id, u2.username, "supervisor", "", `${prefix} 能不能导出`, "/supervisor", "new", t("2032-03-12T20:00:00Z"), t("2032-03-12T20:00:00Z"));
  return { u1, u2 };
}

test("后台“意见与计划”：列表（账号、角色、时间、来源）、按状态/角色/搜索/日期筛选、改状态和备注、删除", async ({ page }) => {
  const { db } = require("../server/db");
  const prefix = uid("BK");
  const { u1 } = await seedNotes(prefix);
  await login(page, "e2e_admin");
  await page.goto("/admin/notes");
  // 折叠时只有“按账号筛选”（下拉选单）和“更多筛选”并排；其他筛选项都收起来；没有“角色”筛选
  await expect(page.locator("#account")).toBeVisible();
  expect(await page.locator("#account").evaluate((e) => e.tagName)).toBe("SELECT");
  await expect(page.locator("#account option").first()).toHaveText("全部账号");
  await expect(page.locator("#account option", { hasText: u1.username })).toHaveCount(1); // 提过意见的账号都在选单里，后面带条数
  await expect(page.locator("#account option", { hasText: u1.username })).toHaveText(`${u1.username}（2）`);
  await expect(page.locator("#filter-toggle")).toBeVisible();
  await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-expanded", "false");
  for (const sel of ["#q", "#from", "#to", "#export-btn", "#clear-btn"]) await expect(page.locator(sel), sel).toBeHidden();
  await expect(page.locator("#role")).toHaveCount(0);
  const rowTops = await page.evaluate(() => ["account", "filter-toggle"].map((id) => Math.round(document.getElementById(id).getBoundingClientRect().top)));
  expect(Math.abs(rowTops[0] - rowTops[1])).toBeLessThan(20); // 并排（同一行）
  // 其他测试也在往同一个数据库里加意见：用“关键词”缩小到这三条，再收起
  await page.click("#filter-toggle");
  await page.fill("#q", prefix);
  await page.click("#filter-toggle");
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  await expect(page.locator("#summary")).toContainText("共 3 条");
  const first = page.locator("#list .note-card").first(); // 最新的在前
  // 默认折叠：只看得到意见内容，账号、时间、状态、备注都收起来
  await expect(first.locator(".nc-preview")).toHaveText(`${prefix} 能不能导出`);
  await expect(first.locator(".nc-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(first.locator(".nc-body")).toBeHidden();
  for (const sel of [".nc-who", ".nc-meta", ".nc-status", ".nc-reply"]) await expect(first.locator(sel), sel).toBeHidden();
  await expect(first.locator(".nc-toggle")).toBeVisible();
  // 展开：账号、角色、时间、来源、状态、备注
  await first.locator(".nc-toggle").click();
  await expect(first.locator(".nc-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(first.locator(".nc-text")).toHaveText(`${prefix} 能不能导出`);
  await expect(first.locator(".nc-role").first()).toHaveText("督导者");
  await expect(first.locator(".nc-meta")).toContainText("来自 /supervisor");
  await expect(first.locator(".nc-status")).toBeVisible();
  await first.locator(".nc-toggle").click(); // 再点收起
  await expect(first.locator(".nc-body")).toBeHidden();
  const second = page.locator("#list .note-card").nth(1);
  await second.locator(".nc-toggle").click();
  await expect(second.locator(".nc-who")).toHaveText(u1.username);
  await expect(second.locator(".nc-role")).toHaveText(["学生", "AP 自学"]);
  // 状态页签
  await page.getByRole("button", { name: /^计划中/ }).click();
  await expect(page.locator("#list .note-card")).toHaveCount(1);
  await page.getByRole("button", { name: /^全部/ }).click();
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  // 账号筛选（下拉选单）：只有这一个账号的两条；选回“全部账号”恢复
  await page.selectOption("#account", u1.username);
  await expect(page.locator("#list .note-card")).toHaveCount(2);
  await page.selectOption("#account", "");
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  // 更多筛选：点开才看到关键词、日期和导出；有条件时按钮上显示条数（关键词已经设了 1 项）
  await page.click("#filter-toggle");
  await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-expanded", "true");
  for (const sel of ["#q", "#from", "#to", "#export-btn", "#clear-btn"]) await expect(page.locator(sel), sel).toBeVisible();
  await expect(page.locator("#role")).toHaveCount(0);
  await expect(page.locator("#more-num")).toHaveText("1");
  await page.fill("#q", `${prefix} 想要深色`); // 含本次的标记，免得撞上其他测试的数据
  await expect(page.locator("#list .note-card")).toHaveCount(1);
  await page.fill("#q", prefix);
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  // 日期范围（按管理员时区）：2032-03-11 当天只有一条
  await page.fill("#from", "2032-03-11"); await page.fill("#to", "2032-03-11");
  await expect(page.locator("#list .note-card")).toHaveCount(1);
  await expect(page.locator("#list .nc-text")).toHaveText(`${prefix} 想要深色模式`);
  await expect(page.locator("#more-num")).toHaveText("3"); // 关键词 + 两个日期
  await page.fill("#from", ""); await page.fill("#to", "");
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  // 收起后筛选条件仍然生效，按钮上的条数提示还在；“清除筛选”全部清掉
  await page.selectOption("#account", u1.username);
  await expect(page.locator("#list .note-card")).toHaveCount(2);
  await page.click("#filter-toggle");
  await expect(page.locator("#q")).toBeHidden();
  await expect(page.locator("#more-num")).toHaveText("1");
  await expect(page.locator("#list .note-card")).toHaveCount(2);
  await page.click("#filter-toggle");
  await page.click("#clear-btn");
  await expect(page.locator("#account")).toHaveValue("");
  await expect(page.locator("#q")).toHaveValue("");
  await expect(page.locator("#more-n")).toBeHidden();
  await page.fill("#q", prefix);
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  await page.click("#filter-toggle"); // 收起，后面的步骤不再用展开区
  // 改状态：选择后立即保存；写备注点保存
  const card = page.locator("#list .note-card", { hasText: `${prefix} 按钮太小` });
  await card.locator(".nc-toggle").click();
  await card.locator(".nc-status").selectOption("doing");
  await expect(card.locator(".nc-msg")).toHaveText("已保存");
  await card.locator(".nc-reply").fill("下周改");
  await card.getByRole("button", { name: /^保存状态和备注/ }).click();
  await expect(card.locator(".nc-msg")).toHaveText("已保存");
  const row = db.prepare("SELECT status, admin_reply FROM notes WHERE body = ?").get(`${prefix} 按钮太小`);
  expect(row).toEqual({ status: "doing", admin_reply: "下周改" });
  // 删除（有确认）
  await expect(card.locator(".nc-toggle")).toHaveAttribute("aria-expanded", "true"); // 保存之后仍然展开
  await card.getByRole("button", { name: /^删除：/ }).click();
  await expect(page.locator("#confirm-message")).toContainText(u1.username);
  await page.click("#confirm-cancel");
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  await card.getByRole("button", { name: /^删除：/ }).click();
  await page.click("#confirm-ok");
  await expect(page.locator("#list .note-card")).toHaveCount(2);
  expect(db.prepare("SELECT COUNT(*) AS n FROM notes WHERE body = ?").get(`${prefix} 按钮太小`).n).toBe(0);
  // 写一条：进入 /note，管理员页里有指向全部意见的链接
  await page.click("#write-btn");
  await expect(page).toHaveURL(/\/note\?from=%2Fadmin%2Fnotes|\/note\?from=\/admin\/notes/);
  await expect(page.locator("#admin-link")).toBeVisible();
  await expect(page.locator("#admin-link-a")).toHaveAttribute("href", "/admin/notes");
});

test("后台：导出 CSV——按当前筛选（日期范围、状态）下载；文件名带日期；只有表头也能导出", async ({ page }) => {
  const prefix = uid("EX");
  await seedNotes(prefix);
  await login(page, "e2e_admin");
  await page.goto("/admin/notes");
  await page.click("#filter-toggle"); // 关键词、日期和导出在“更多筛选”里
  await page.fill("#q", prefix);
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  await page.fill("#from", "2032-03-10"); await page.fill("#to", "2032-03-11");
  await expect(page.locator("#list .note-card")).toHaveCount(2);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#export-btn")]);
  expect(dl.suggestedFilename()).toBe("focusgo-notes-20320310-20320311.csv");
  const fs = require("fs");
  const text = fs.readFileSync(await dl.path(), "utf8");
  expect(text.charCodeAt(0)).toBe(0xfeff);
  const lines = text.slice(1).trim().split("\r\n");
  expect(lines[0]).toBe("编号,提交时间,账号,角色,板块,提交页面,状态,内容,管理员备注,最后更新");
  expect(lines.length).toBe(3);
  expect(text).toContain(`${prefix} 按钮太小`);
  expect(text).toContain(`${prefix} 想要深色模式`);
  expect(text).not.toContain(`${prefix} 能不能导出`);
  // 日期反了：页面上提示，不下载
  await page.fill("#from", "2032-03-12"); await page.fill("#to", "2032-03-10");
  await page.click("#export-btn");
  await expect(page.locator("#summary")).toContainText("开始日期不能晚于结束日期");
});

test("后台页面：手机竖屏无横向滚动；无障碍（axe）；触控目标 ≥ 44px；非管理员进不了", async ({ page, playwright, baseURL }) => {
  const prefix = uid("AX");
  await seedNotes(prefix);
  await login(page, "e2e_admin");
  await page.goto("/admin/notes");
  await page.click("#filter-toggle"); // 展开的和折叠的都要检查
  await page.fill("#q", prefix);
  await expect(page.locator("#list .note-card")).toHaveCount(3);
  await page.locator("#list .note-card").first().locator(".nc-toggle").click(); // 一条展开、其余折叠，两种状态都检查
  const sw = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(sw[0]).toBeLessThanOrEqual(sw[1]);
  const res = await new AxeBuilder({ page }).analyze();
  expect(res.violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => v.id + ": " + v.nodes.map((n) => n.target.join(" ")).join(" | "))).toEqual([]);
  const small = await page.evaluate(() => Array.from(document.querySelectorAll("main button, main a[href], main input, main select, main textarea")).filter((e) => e.offsetParent !== null)
    .map((e) => { const b = e.getBoundingClientRect(); return { n: e.tagName + "#" + (e.id || e.textContent.trim().slice(0, 12)), w: Math.round(b.width), h: Math.round(b.height) }; })
    .filter((x) => x.h < 44 || x.w < 44));
  expect(small).toEqual([]);
  for (const type of ["student", "supervisor", "support"]) {
    const c = await loginCtx(playwright, baseURL, (await makeUser(type, "nuno", type === "student" ? "AP Biology" : undefined)).username);
    expect((await c.get("/admin/notes", { maxRedirects: 0 })).status(), type).toBe(302);
    expect((await c.get("/assets/js/admin-notes.js")).status(), type).toBe(403);
    expect((await c.get("/note", { maxRedirects: 0 })).status(), type).toBe(200);
    await c.dispose();
  }
  const anon = await playwright.request.newContext({ baseURL });
  expect((await anon.get("/note", { maxRedirects: 0 })).status()).toBe(302);
  await anon.dispose();
  void linkSupervisor;
});

test("后台：管理员可以修改意见内容（保存、取消、不能为空、超长被拒），提意见的人看到新内容，审计日志不含内容", async ({ page, playwright, baseURL }) => {
  const { db } = require("../server/db");
  const prefix = uid("ED");
  const { u1 } = await seedNotes(prefix);
  await login(page, "e2e_admin");
  await page.goto("/admin/notes");
  await page.click("#filter-toggle");
  await page.fill("#q", prefix);
  await page.click("#filter-toggle");
  await expect(page.locator("#summary")).toContainText("共 3 条"); // 等筛选后的列表刷新完，免得编辑到一半被重画
  const card = page.locator("#list .note-card", { hasText: `${prefix} 按钮太小` });
  await card.locator(".nc-toggle").click();
  // 取消：原文不变
  await card.getByRole("button", { name: /^编辑内容/ }).click();
  await expect(card.locator(".nc-edit-text")).toHaveValue(`${prefix} 按钮太小`);
  await card.locator(".nc-edit-text").fill("乱写的");
  await card.getByRole("button", { name: "取消" }).click();
  await expect(card.locator(".nc-text")).toHaveText(`${prefix} 按钮太小`);
  // 空内容被拒
  await card.getByRole("button", { name: /^编辑内容/ }).click();
  await card.locator(".nc-edit-text").fill("   ");
  await card.getByRole("button", { name: "保存内容" }).click();
  await expect(card.locator(".nc-edit .nc-emsg")).toContainText("请先写点什么");
  // 保存：详情和折叠时的预览都更新
  await card.locator(".nc-edit-text").fill(`${prefix} 按钮太小，希望加大一点`);
  await card.getByRole("button", { name: "保存内容" }).click();
  await expect(card.locator(".nc-text")).toHaveText(`${prefix} 按钮太小，希望加大一点`);
  await expect(card.locator(".nc-preview")).toHaveText(`${prefix} 按钮太小，希望加大一点`);
  await expect(card.locator(".nc-edit")).toBeHidden();
  // 刷新后仍是新内容；提意见的人看到新内容；审计日志记录了编辑但不含内容
  await page.reload();
  await page.click("#filter-toggle"); await page.fill("#q", prefix); await page.click("#filter-toggle");
  await expect(page.locator("#summary")).toContainText("共 3 条");
  await expect(page.locator("#list .nc-preview", { hasText: "希望加大一点" })).toHaveCount(1);
  const owner = await loginCtx(playwright, baseURL, u1.username);
  const mine = (await (await owner.get("/api/notes/mine")).json()).notes;
  expect(mine.map((n) => n.text)).toContain(`${prefix} 按钮太小，希望加大一点`);
  const log = db.prepare("SELECT * FROM audit_log WHERE action = 'note_edit' AND target_name = ?").all(u1.username);
  expect(log.length).toBeGreaterThan(0);
  expect(JSON.stringify(log)).not.toContain("希望加大");
  // 接口：超长被拒，非法字段仍被拒
  const admin = await loginCtx(playwright, baseURL, "e2e_admin");
  const id = db.prepare("SELECT id FROM notes WHERE body LIKE ?").get(prefix + " 按钮太小%").id;
  expect((await admin.patch("/api/admin/notes/" + id, { headers: H, data: { text: "x".repeat(2001) } })).status()).toBe(422);
  expect((await admin.patch("/api/admin/notes/" + id, { headers: H, data: { username: "x" } })).status()).toBe(400);
  expect((await owner.patch("/api/admin/notes/" + id, { headers: H, data: { text: "改" } })).status()).toBe(403);
});
