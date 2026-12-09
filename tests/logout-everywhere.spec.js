// 每个登录后的页面都有“退出登录”按钮，点了回到登录页
const { test, expect } = require("@playwright/test");
const { ANON, H, PASSWORD, makeUser } = require("./helpers");
const { db } = require("../server/db");

test.use({ storageState: ANON });

async function login(page, username) {
  await page.context().clearCookies();
  const res = await page.request.post("/api/login", { headers: H, data: { username, password: PASSWORD } });
  expect(res.status()).toBe(200);
}

for (const [path, lang, text] of [
  ["/apdemo", "zh", /退出登录/], ["/apdemo/daily", "zh", /退出登录/], ["/apdemo/daily", "en", /Log out/],
  ["/apdemo/exam?id=1", "zh", /退出登录/], ["/apdemo/exam?id=1", "en", /Log out/], ["/note", "zh", /退出登录/], ["/note", "en", /Log out/]
]) {
  test(`学生页 ${path}（${lang}）有退出登录按钮，点击后回到登录页且会话失效`, async ({ page }) => {
    const stu = await makeUser("student", "lostu", "AP Biology");
    await login(page, stu.username);
    await page.goto(path + (path.includes("?") ? "&" : "?") + "lang=" + lang);
    const btn = page.locator("#logout-btn");
    await expect(btn).toBeVisible();
    await expect(btn).toHaveText(text);
    expect((await btn.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await btn.click();
    await page.waitForURL(/\/login/);
    expect((await page.request.get("/api/me")).status()).toBe(401);
  });
}

test("中英文切换后按钮文字跟着变", async ({ page }) => {
  const stu = await makeUser("student", "lostu", "AP Biology");
  await login(page, stu.username);
  await page.goto("/apdemo/daily?lang=zh");
  await expect(page.locator("#logout-btn")).toHaveText("退出登录");
  await page.locator('.lang-btn[data-lang="en"]').click();
  await expect(page.locator("#logout-btn")).toHaveText("Log out");
});

test("第一次登录的修改密码页也有退出登录", async ({ page }) => {
  const auth = require("../server/auth");
  const name = "lopw" + Date.now().toString(36);
  const hash = await auth.hashPassword(PASSWORD);
  db.prepare("INSERT INTO accounts (username, username_key, type, password_hash, must_change_password, created_at) VALUES (?, ?, 'student', ?, 1, ?)").run(name, name, hash, new Date().toISOString());
  await login(page, name);
  await page.goto("/change-password");
  await page.locator("#logout-btn").click();
  await page.waitForURL(/\/login/);
});

for (const [type, path] of [["supervisor", "/supervisor"], ["admin", "/admin"], ["admin", "/admin/notes"], ["admin", "/admin/ai"]]) {
  test(`${path} 已有退出登录`, async ({ page }) => {
    const u = await makeUser(type, "lo" + type.slice(0, 3));
    await login(page, u.username);
    await page.goto(path);
    await expect(page.locator("#logout-btn")).toBeVisible();
  });
}
