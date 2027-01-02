const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const MOCK = 'http://127.0.0.1:8776';

async function login(page) {
  await page.goto('/chat/login');
  await page.getByLabel('访问口令').fill('test-password');
  await page.getByRole('button', { name: '进入' }).click();
  await expect(page.getByRole('button', { name: '开始对话' })).toBeVisible();
}
async function checkA11y(page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([]);
  for (const b of await page.locator('button:visible, a.button:visible, select:visible, input:not([type=checkbox]):visible').all()) {
    expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('未登录：页面跳到口令页，接口拒绝，错误口令进不去', async ({ page, request }) => {
  expect((await request.get('/chat/api/files')).status()).toBe(401);
  expect((await request.post('/chat/api/login', { data: { password: 'test-password' } })).status()).toBe(403); // 缺请求头
  await page.goto('/chat');
  await expect(page).toHaveURL(/\/chat\/login$/);
  await page.getByLabel('访问口令').fill('wrong-password');
  await page.getByRole('button', { name: '进入' }).click();
  await expect(page.getByRole('alert')).toHaveText('口令不对。');
});

for (const [label, viewport] of [['手机窄屏', { width: 360, height: 740 }], ['iPad', { width: 820, height: 1180 }]]) {
  test(`无障碍与触控（${label}）`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/chat/login');
    await checkA11y(page);
    await login(page);
    await checkA11y(page);
    await page.getByRole('button', { name: '开始对话' }).click();
    await expect(page.locator('.msg')).toHaveCount(2);
    await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
    await checkA11y(page);
    await page.goto('/chat/edit');
    await page.getByRole('button', { name: '新建' }).click();
    await checkA11y(page);
  });
}

test('开场、回应、指定发言、保留上次选择和记录', async ({ page, request }) => {
  await login(page);
  await expect(page.getByLabel('你扮演').locator('option:checked')).toHaveText('曹操');
  await page.getByRole('button', { name: '开始对话' }).click();

  // 开场：按开场顺序，蔡瑁先说、贾诩后说；名字前缀被去掉；HTML 不被解释
  await expect(page.locator('.msg strong')).toHaveText(['蔡瑁', '贾诩']);
  await expect(page.locator('.msg p').first()).toHaveText('丞相容禀，此乃蔡瑁之言。<b>x</b>');
  await expect(page.locator('#chat-intro')).toContainText('建安十三年');

  await page.getByLabel('你的话（曹操）').fill('荆州水军几何？');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.msg strong')).toHaveText(['蔡瑁', '贾诩', '曹操', '贾诩']);
  await page.getByRole('button', { name: '请蔡瑁发言' }).click();
  await expect(page.locator('.msg')).toHaveCount(5);

  // 私下目的只发给本角色
  const calls = await (await request.get(`${MOCK}/__log`)).json();
  const last = calls.at(-1);
  expect(last.url).toBe('/chat/completions');
  expect(last.auth).toBe('Bearer test-key');
  expect(last.body.model).toBe('deepseek-flash');
  expect(last.body.messages[0].content).toContain('保全蔡氏一族');
  expect(last.body.messages[0].content).not.toContain('劝曹操不要急于东征');

  // 对话记录可继续打开
  await page.getByRole('button', { name: '返回选择' }).click();
  await page.locator('#sessions li').first().getByRole('button').first().click();
  await expect(page.locator('.msg')).toHaveCount(5);
});

test('AI 出错时显示原因，不留下半截回答', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: '开始对话' }).click();
  await expect(page.locator('.msg')).toHaveCount(2);
  await page.getByLabel('你的话（曹操）').fill('触发错误');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.getByRole('alert')).toContainText('余额不足');
  await expect(page.locator('.msg')).toHaveCount(3);
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
});

test('编辑提示语：新建、修改、删除，拒绝非法文件名', async ({ page }) => {
  await login(page);
  await page.goto('/chat/edit');
  await page.getByLabel('类型').selectOption('role');
  await page.getByRole('button', { name: '新建' }).click();
  await page.getByLabel(/^文件名/).fill('../坏名字');
  await page.getByRole('button', { name: '保存' }).click();
  await expect(page.getByRole('alert')).toContainText('文件名只能用');

  await page.getByLabel(/^文件名/).fill('三国历史-赤壁之战-荀攸');
  await page.getByLabel('内容（Markdown）').fill('# 荀攸\n\n## 公开身份\n谋士');
  await page.getByRole('button', { name: '保存' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存。');
  await page.getByLabel('内容（Markdown）').fill('# 荀攸\n\n## 公开身份\n尚书令');
  await page.getByRole('button', { name: '保存' }).click();
  await page.reload();
  await page.getByLabel('类型').selectOption('role');
  await page.getByLabel('文件', { exact: true }).selectOption('三国历史-赤壁之战-荀攸');
  await expect(page.getByLabel('内容（Markdown）')).toHaveValue(/尚书令/);

  page.on('dialog', (d) => d.accept());
  await page.getByRole('button', { name: '删除' }).click();
  await expect(page.getByRole('status')).toHaveText('已删除。');
  await expect(page.getByLabel('文件', { exact: true }).locator('option')).toHaveCount(4);
});
