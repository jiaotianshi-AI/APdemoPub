// iPad / iPhone 上题目 PDF 要逐页显示（内嵌预览只会显示第一页）；其他浏览器仍用 iframe
const { test, expect } = require("@playwright/test");
const { ANON, H, PASSWORD, makeUser, linkSupervisor, loginCtx } = require("./helpers");

test.use({ storageState: ANON });

// 生成一个真正的多页 PDF（每页一行字）
function multiPagePdf(pages) {
  const objs = [];
  const add = (s) => { objs.push(s); return objs.length; };
  add("<< /Type /Catalog /Pages 2 0 R >>");
  const kids = [];
  add("PAGES");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (let i = 0; i < pages; i++) {
    const content = `BT /F1 36 Tf 72 700 Td (Page ${i + 1}) Tj ET`;
    const c = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${c} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`));
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => k + " 0 R").join(" ")}] /Count ${pages} >>`;
  let out = "%PDF-1.4\n"; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const IPAD_UA = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

async function setup(playwright, baseURL) {
  const sup = await makeUser("supervisor", "pvsup");
  const stu = await makeUser("student", "pvstu", "AP Biology");
  linkSupervisor(sup.id, stu.id);
  const s = await loginCtx(playwright, baseURL, sup.username);
  const up = async (name) => {
    const r = await s.post("/api/supervisor/files", { headers: { ...H, "Content-Type": "application/pdf", "X-File-Name": encodeURIComponent(name) }, data: multiPagePdf(3) });
    expect(r.status()).toBe(201);
    return (await r.json()).file;
  };
  const q = await up("q.pdf"), r = await up("r.pdf");
  expect((await s.post(`/api/supervisor/daily/students/${stu.id}/questions`, { headers: H, data: { title: "多页题目", unit: 4, tags: ["信号转导"], difficulty: 2, questionFileId: q.id, rubricFileId: r.id } })).status()).toBe(200);
  expect((await s.put(`/api/supervisor/daily/students/${stu.id}/settings`, { headers: H, data: { time: "00:00", days: 127, paused: false, units: [] } })).status()).toBe(200);
  return stu;
}
async function login(page, username) {
  await page.context().clearCookies();
  expect((await page.request.post("/api/login", { headers: H, data: { username, password: PASSWORD } })).status()).toBe(200);
}

test("iPad：每日一题的题目 PDF 逐页画出来（3 页都在），不用 iframe", async ({ browser, playwright, baseURL }) => {
  const stu = await setup(playwright, baseURL);
  const ctx = await browser.newContext({ userAgent: IPAD_UA, viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await login(page, stu.username);
  await page.goto("/apdemo/daily?lang=zh");
  await expect(page.locator(".pdf-pages canvas.pdf-page")).toHaveCount(3, { timeout: 15000 });
  await expect(page.locator("iframe.q-frame")).toHaveCount(0);
  await expect(page.locator(".pdf-pages canvas").first()).toHaveAttribute("aria-label", "题目第 1 / 3 页");
  const box = await page.locator(".pdf-pages").evaluate((n) => ({ sh: n.scrollHeight, ch: n.clientHeight, ov: getComputedStyle(n).overflowY }));
  expect(box.ov).toBe("auto");
  expect(box.sh).toBeGreaterThan(box.ch);            // 多页，需要滚动
  // 画出来的页面不是空白（有深色像素：文字）
  const dark = await page.locator(".pdf-pages canvas").first().evaluate((c) => { const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 100) n++; return n; });
  expect(dark).toBeGreaterThan(50);
  expect(errors.filter((e) => !/favicon/i.test(e))).toEqual([]);
  await ctx.close();
});

test("桌面浏览器：仍然用 iframe 显示题目 PDF", async ({ page, playwright, baseURL }) => {
  const stu = await setup(playwright, baseURL);
  await login(page, stu.username);
  await page.goto("/apdemo/daily?lang=zh");
  await expect(page.locator("iframe.q-frame")).toHaveCount(1);
  await expect(page.locator(".pdf-pages")).toHaveCount(0);
});
