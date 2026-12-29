// 测试用的“假 AI 服务”：模拟 Anthropic（POST /v1/messages）和 OpenAI 兼容接口（/openai/v1、/deepseek、/custom/v1 下的 /chat/completions），并记录收到的请求供测试检查。只用于测试，不联网。
const http = require("http");
const PORT = Number(process.env.MOCK_AI_PORT || 8766);
const VALID_KEYS = new Set(["sk-ant-test-valid-key-0001", "sk-ant-test-valid-key-0002"]);
let requests = [];

function summarize(req, body) {
  const blocks = [];
  const msgs = (body && body.messages) || [];
  for (const m of msgs) {
    if (typeof m.content === "string") blocks.push({ type: "text", text: m.content });
    else for (const b of m.content || []) {
      if (b.type === "text") blocks.push({ type: "text", text: b.text });
      else if (b.type === "document") {
        const raw = Buffer.from((b.source && b.source.data) || "", "base64");
        blocks.push({ type: "document", media_type: b.source && b.source.media_type, bytes: raw.length, head: raw.subarray(0, 5).toString("latin1"), text: raw.toString("latin1").slice(0, 200), full: raw.toString("latin1").slice(0, 4000) });
      } else blocks.push({ type: b.type });
    }
  }
  return {
    path: req.url, key: req.headers["x-api-key"], version: req.headers["anthropic-version"],
    model: body && body.model, system: body && body.system, max_tokens: body && body.max_tokens,
    hasOutputConfig: !!(body && body.output_config), outputConfig: body && body.output_config,
    hasTemperature: !!(body && ("temperature" in body || "top_p" in body || "top_k" in body)),
    hasThinkingDisabled: !!(body && body.thinking && body.thinking.type === "disabled"),
    blocks, raw: JSON.stringify(body || {}).length
  };
}

// 写作板块的“请提建议”：按作文长度打分，从第 2 轮起写够 60 个词（或含 DONE）就判定 OK；含 NOQUESTIONS 返回没有问题（用来测试错误处理），含 FLAG 返回安全标记
function writingJson(allText) {
  const essay = (/<student_essay>\n([\s\S]*?)\n<\/student_essay>/.exec(allText) || [, ""])[1];
  const round = Number((/Round: (\d+) of/.exec(allText) || [, "1"])[1]);
  const w = (essay.match(/\S+/g) || []).length;
  const m = /SCORE=([1-5])/.exec(essay);
  const score = m ? Number(m[1]) : w < 8 ? 2 : w < 20 ? 3 : w < 40 ? 4 : 5;
  const done = round >= 2 && (essay.includes("DONE") || w >= 60);
  const first = (essay.split(/(?<=[.!?])\s+/)[0] || essay).slice(0, 120);
  const questions = done || allText.includes("NOQUESTIONS") ? [] : [
    { type: "Who", text: "Who was with you?", quote: first },
    { type: "Where", text: "Where did this happen?", quote: first },
    { type: "Why", text: "Why was it special to you?", quote: first }
  ].slice(0, round >= 3 ? 3 : 2);
  return JSON.stringify({ score, feedback: `Nice work! Round ${round}: your essay has ${w} words.`, done, questions, safety_flag: allText.includes("FLAG") });
}

// 每日一题的“学习分析报告”：从数据里取平均分最低的两个知识点作为薄弱点；含 INVENT 时再加一个数据里没有的知识点（应被服务器丢弃）；含 BADREPORT 返回没有 summary
function analysisJson(allText) {
  if (allText.includes("BADREPORT")) return JSON.stringify({ strengths: [], weaknesses: [], next_steps: "" });
  const rows = (/Knowledge points[^\n]*\n([\s\S]*?)\n\nOverall/.exec(allText) || [, ""])[1].split("\n").map((l) => l.split(" | ")).filter((c) => c.length === 5);
  const weak = rows.slice(0, 2).map((c) => ({ tag: c[0], reason: `平均 ${c[2]} 分（${c[1]} 次）`, suggestion: `多练习 ${c[0]}` }));
  if (allText.includes("INVENT")) weak.push({ tag: "Invented topic", reason: "x", suggestion: "y" });
  return JSON.stringify({ summary: `模拟分析：共 ${rows.length} 个知识点。`, strengths: rows.length > 2 ? [rows[rows.length - 1][0] + " 掌握得不错"] : [], weaknesses: weak, next_steps: "模拟建议：每天一题继续。" });
}

// 题库合并：判断两份 PDF 是不是同一道题。两份文字里都含 SAMEQ 就说是，否则不是
function bankPairJson(allText, sum) { const all = allText + (sum.blocks || []).map((b) => b.full || "").join("\n"); return JSON.stringify({ same: (all.match(/SAMEQ/g) || []).length >= 2, reason: "Mock verdict." }); }

// 对话导入（<administrator_message>）：消息里写 ACTIONS:[...] 就原样执行这些操作（缺的字段补默认值）；写 ASK 就只回复一句话不改东西
function bankChatJson(allText) {
  const msg = (/<administrator_message>\n([\s\S]*?)\n<\/administrator_message>/.exec(allText) || [, ""])[1];
  const m = /ACTIONS:(\[[\s\S]*\])/.exec(msg);
  let actions = [];
  try { actions = m ? JSON.parse(m[1]) : []; } catch (e) { actions = []; }
  actions = actions.map((a) => Object.assign({ op: "set_item", item: 0, file: 0, rubric_file: 0, year: 0, number: "", type: "", for_type: "" }, a));
  return JSON.stringify({ reply: m ? "好的，已按你说的处理。" : "我没看明白，能说具体一点吗？", actions });
}

// 题库导入：1) 整理 zip 里的文件（<zip_files>）：按文件名约定配对。
//   2019_Q1.pdf = FRQ 第 1 题；2019_Q1_scoring.pdf = 它的评分标准；2019_MCQ_07.pdf = 选择题第 7 题；2019_mcq_answers.pdf = 2019 年答案表；其他 = 忽略（含 BADORGANIZE 时返回乱七八糟的下标）
function bankOrganizeJson(allText) {
  const lines = [...allText.matchAll(/^\[(\d+)\] (.*?) \| text:/gm)].map((m) => ({ i: Number(m[1]), name: m[2] }));
  if (allText.includes("BADORGANIZE")) return JSON.stringify({ questions: [{ question_index: 999, rubric_index: -1, year: 2019, number: "1", type: "frq" }], answer_keys: [{ file_index: -5, year: 0 }], ignored: [] });
  const base = (n) => n.split("/").pop();
  const questions = [], keys = [], ignored = [];
  const used = new Set();
  for (const f of lines) {
    const b = base(f.name);
    let m = /^(\d{4})_Q(\d+)\.pdf$/i.exec(b);
    if (m) {
      const r = lines.find((x) => base(x.name).toLowerCase() === `${m[1]}_q${m[2]}_scoring.pdf`);
      questions.push({ question_index: f.i, rubric_index: r ? r.i : -1, year: Number(m[1]), number: m[2], type: "frq" }); used.add(f.i); if (r) used.add(r.i); continue;
    }
    m = /^(\d{4})_MCQ_(\d+)\.pdf$/i.exec(b);
    if (m) { questions.push({ question_index: f.i, rubric_index: -1, year: Number(m[1]), number: String(Number(m[2])), type: "mcq" }); used.add(f.i); continue; }
    m = /^(\d{4})_MCQ_Q(\d+)-Q(\d+)\.pdf$/i.exec(b);
    if (m) { questions.push({ question_index: f.i, rubric_index: -1, year: Number(m[1]), number: `${Number(m[2])}-${Number(m[3])}`, type: "mcq" }); used.add(f.i); continue; }
    m = /^(\d{4})_mcq_answers\.pdf$/i.exec(b);
    if (m) { keys.push({ file_index: f.i, year: Number(m[1]), for_type: "mcq" }); used.add(f.i); continue; }
    m = /^(\d{4})_frq_answers\.pdf$/i.exec(b);
    if (m) { keys.push({ file_index: f.i, year: Number(m[1]), for_type: "frq" }); used.add(f.i); }
  }
  for (const f of lines) if (!used.has(f.i)) ignored.push(f.i);
  return JSON.stringify({ questions, answer_keys: keys, ignored });
}
// 每日练习：1) 选题（<shortlist>）：按预算依次放入候选（含 PICKFAIL 时返回 500；含 PICKBAD 时返回不在候选里的编号）
//           2) 每日总结（<session day=）3) 每周总结（<week start=）
function practiceJson(allText) {
  if (allText.includes("<shortlist>")) {
    const budget = Number((/<budget_minutes>(\d+)<\/budget_minutes>/.exec(allText) || [, "30"])[1]);
    const rows = (/<shortlist>\n([\s\S]*?)\n<\/shortlist>/.exec(allText) || [, ""])[1].split("\n").map((l) => l.split(" | "));
    if (allText.includes("PICKBAD")) return JSON.stringify({ ids: [999999], reason: "bad" });
    if (allText.includes("PICKLOW")) return JSON.stringify({ ids: [Number(rows[0][0])], reason: "Mock: picks only one question." });
    const ids = []; let used = 0;
    for (const r of rows) { const m = Number(r[2]); if (used + m <= budget) { ids.push(Number(r[0])); used += m; } }
    return JSON.stringify({ ids, reason: `Mock pick: ${ids.length} questions, ${used} of ${budget} minutes.` });
  }
  if (allText.includes("<week start=")) {
    const tags = [...allText.matchAll(/^([^\n(]+) \(\d+\.\d\)$/gm)].map((m) => m[1]);
    return JSON.stringify({ summary: "Mock weekly summary.", progress: "Mock progress.", highlights: ["Mock highlight"], weaknesses: tags.slice(0, 1).map((t) => ({ tag: t, reason: "Mock weekly reason" })), plan_next_week: "Mock plan for next week." });
  }
  const tags = [...allText.matchAll(/tags: ([^|\n]+) \|/g)].flatMap((m) => m[1].split("; ")).filter((t) => t && t !== "-");
  return JSON.stringify({ summary: "Mock daily summary.", strengths: ["Mock strength"], weaknesses: tags.slice(0, 1).map((t) => ({ tag: t.trim(), reason: "Mock daily reason" })), focus_tags: tags.slice(0, 2).map((t) => t.trim()), next_steps: "Mock next steps." });
}
const isPractice = (t) => t.includes("<shortlist>") || t.includes("<session day=") || t.includes("<week start=");

// 3) 家长端“AI 评分试验”（<knowledge_point_list_of_this_question>）：回答里的 GSCORE=7 指定得分（默认 6）；GINVENT 额外编造一个知识点；选择题（<result>）返回 0 分由程序计算
function bankGradeJson(allText) {
  const tags = (/<knowledge_point_list_of_this_question>\n([\s\S]*?)\n<\/knowledge_point_list_of_this_question>/.exec(allText) || [, ""])[1].split("\n").filter((x) => x && x !== "(none)");
  const weak = tags.slice(0, 2).map((t) => ({ tag: t, reason: `Mock reason: the answer does not show ${t}` }));
  if (allText.includes("GINVENT")) weak.push({ tag: "Invented topic", reason: "x" });
  if (allText.includes("<result>")) return JSON.stringify({ score: 0, max_score: 0, feedback: "Mock: multiple-choice analysis.", criteria: [], weak_points: allText.includes("-> wrong") ? weak : [] });
  const gm = /GSCORE=(\d+(?:\.\d+)?)/.exec(allText);
  const am = /max score \(admin\): (\d+)/.exec(allText);
  return JSON.stringify({ score: gm ? Number(gm[1]) : 6, max_score: am ? Number(am[1]) : 9, feedback: "Mock: the answer is mostly complete.", criteria: [{ point: "States the experimental variable", earned: 1, max: 1, comment: "Stated" }, { point: "Explains the result", earned: 0, max: 2, comment: "Missing" }], weak_points: weak });
}
// 2) 分析一道题（<knowledge_point_list>）：文档文字里的标记 TAGS=4.3,6.4（知识点编号）、ANSWER=C（PDF 里找得到答案）、MAX=8（满分）、NOTAGS、INVENT（编造知识点）、ANALYZEFAIL（返回 500）
function bankAnalyzeJson(allText, docsText) {
  const hint = (k) => (new RegExp("^" + k + ": (.*)$", "m").exec(allText) || [, ""])[1].trim();
  const name = hint("file name");
  const list = (/<knowledge_point_list>\n([\s\S]*?)\n<\/knowledge_point_list>/.exec(allText) || [, ""])[1].split("\n").filter(Boolean);
  const mcq = /_MCQ_/i.test(name) || hint("type hint") === "mcq";
  const tm = /TAGS=([\d.,]+)/.exec(docsText);
  let tags = tm ? tm[1].split(",").map((c) => list.find((t) => t.startsWith(c + " ")) || c) : list.slice(0, 2);
  if (docsText.includes("NOTAGS")) tags = [];
  if (docsText.includes("INVENT")) tags = tags.concat(["Invented topic"]);
  const am = /ANSWER=([A-E])/.exec(docsText);
  const mx = /MAX=(\d+)/.exec(docsText);
  const pm = /PARTS=(\d+)/.exec(docsText);
  const em = /EST=(\d+)/.exec(docsText);
  const asm = /ANSWERS=([A-E,]+)/.exec(docsText);
  return JSON.stringify({ type: mcq ? "mcq" : "frq", year: 0, number: "", tags, answer: mcq ? (am ? am[1] : "B") : "", answers: asm ? asm[1].split(",") : [], part_count: pm ? Number(pm[1]) : 1, answer_found_in_pdf: !!(am || asm), max_score: !mcq && mx ? Number(mx[1]) : 0, est_minutes: em ? Number(em[1]) : 0 });
}
const docsOf = (blocks) => blocks.filter((b) => b.type === "document" || b.type === "file").map((b) => b.text || "").join("\n");

// DeepSeek 文件接口（POST /deepseek/files 上传并解析、DELETE /deepseek/files/:id 删除）：记录收到的字段顺序、purpose 和文件，聊天里用 file_id 引用
const dsFiles = new Map();
let dsNext = 1;
function parseMultipart(contentType, buf) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || "");
  if (!m) return [];
  const sep = Buffer.from("--" + (m[1] || m[2]));
  const parts = [];
  let pos = buf.indexOf(sep);
  while (pos >= 0) {
    const next = buf.indexOf(sep, pos + sep.length);
    if (next < 0) break;
    const chunk = buf.subarray(pos + sep.length + 2, next - 2); // 去掉前后的 CRLF
    const he = chunk.indexOf("\r\n\r\n");
    const head = chunk.subarray(0, he).toString("latin1");
    parts.push({ name: (/name="([^"]*)"/.exec(head) || [])[1], filename: (/filename="([^"]*)"/.exec(head) || [])[1], body: chunk.subarray(he + 4) });
    pos = next;
  }
  return parts;
}
function deepseekFiles(req, res) {
  const key = "sk-deepseek-test-key-0001";
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const buf = Buffer.concat(chunks);
    if (req.method === "DELETE") {
      const id = decodeURIComponent(req.url.split("/").pop());
      requests.push({ path: "/deepseek/files", method: "DELETE", id, auth: req.headers.authorization });
      if (req.headers.authorization !== "Bearer " + key) return reply(res, 401, { error: { message: "Authentication Fails" } });
      const had = dsFiles.delete(id);
      return reply(res, had ? 200 : 404, had ? { id, object: "file", deleted: true } : { error: { message: "not found" } });
    }
    const parts = parseMultipart(req.headers["content-type"], buf);
    const file = parts.find((p) => p.name === "file");
    const purpose = (parts.find((p) => p.name === "purpose") || { body: Buffer.alloc(0) }).body.toString();
    const rec = { path: "/deepseek/files", method: "POST", auth: req.headers.authorization, order: parts.map((p) => p.name), purpose, filename: file && file.filename, bytes: file ? file.body.length : 0 };
    requests.push(rec);
    if (req.headers.authorization !== "Bearer " + key) return reply(res, 401, { error: { message: "Authentication Fails" } });
    if (parts.map((p) => p.name).join() !== "purpose,file") return reply(res, 400, { error: { message: "purpose must be sent before file" } });
    if (!["text_recognition", "rich_layout_recognition"].includes(purpose)) return reply(res, 400, { error: { message: "invalid purpose for a document" } });
    if (file.body.subarray(0, 5).toString("latin1") !== "%PDF-") return reply(res, 400, { error: { message: "The file cannot be parsed" } });
    const text = file.body.toString("latin1");
    if (text.includes("HTTP504")) return reply(res, 504, { error: { message: "parsing timeout" } });
    const id = "file-api-" + String(dsNext++).padStart(16, "0");
    dsFiles.set(id, { name: file.filename, text });
    return reply(res, 200, { id, object: "file", bytes: file.body.length, created_at: 1762790000, filename: file.filename, purpose });
  });
}

const CHAT = {
  "/openai/v1/chat/completions": { name: "openai", key: "sk-openai-test-key-0001" },
  "/deepseek/chat/completions": { name: "deepseek", key: "sk-deepseek-test-key-0001" },
  "/custom/v1/chat/completions": { name: "custom", key: "custom-test-key-0001" }
};
// 把 chat completions 请求整理成便于测试检查的摘要：文字块、file 块（PDF）、整体是否是纯字符串
function summarizeChat(req, body) {
  const blocks = [];
  let plain = false;
  for (const m of (body && body.messages) || []) {
    if (m.role !== "user") continue;
    if (typeof m.content === "string") { plain = true; blocks.push({ type: "text", text: m.content }); } else for (const b of m.content || []) {
      if (b.type === "text") blocks.push({ type: "text", text: b.text });
      else if (b.type === "file" && b.file_id) {
        const f = dsFiles.get(b.file_id);
        blocks.push({ type: "file", file_id: b.file_id, known: !!f, filename: f && f.name, text: f ? f.text.slice(0, 200) : "" });
      } else if (b.type === "file") {
        const d = (b.file && b.file.file_data) || "";
        const raw = Buffer.from(d.replace(/^data:[^,]*,/, ""), "base64");
        blocks.push({ type: "file", filename: b.file && b.file.filename, prefix: d.slice(0, 28), bytes: raw.length, head: raw.subarray(0, 5).toString("latin1"), text: raw.toString("latin1").slice(0, 200) });
      } else blocks.push({ type: b.type });
    }
  }
  const sys = ((body && body.messages) || []).find((m) => m.role === "system");
  return {
    path: req.url, auth: req.headers.authorization, model: body && body.model, system: sys && sys.content,
    plain, blocks, hasResponseFormat: !!(body && body.response_format), responseFormat: body && body.response_format,
    maxTokens: body && body.max_tokens, maxCompletionTokens: body && body.max_completion_tokens, thinking: body && body.thinking
  };
}
function chatReply(req, res, body, cfg) {
  const sum = summarizeChat(req, body);
  requests.push(sum);
  if (req.headers.authorization !== "Bearer " + cfg.key) return reply(res, 401, { error: { message: "Incorrect API key provided", type: "invalid_request_error" } });
  if (body.model === "no-such-model") return reply(res, 404, { error: { message: "The model `no-such-model` does not exist" } });
  if (body.model === "model-no-schema" && body.response_format) return reply(res, 400, { error: { message: "response_format json_schema is not supported with this model" } });
  const allText = sum.blocks.map((b) => b.text || "").join("\n");
  const done = (message, finish, extra) => ({ id: "chatcmpl-test", object: "chat.completion", model: body.model, choices: [{ index: 0, message: Object.assign({ role: "assistant" }, message), finish_reason: finish || "stop" }], usage: { prompt_tokens: 900, completion_tokens: 120 } });
  if (/请只回复一个词/.test(allText)) return reply(res, 200, done({ content: "OK" }));
  const marker = (n) => allText.includes(n);
  if (marker("HTTP429")) return reply(res, 429, { error: { message: "rate limited" } });
  if (marker("HTTP500")) return reply(res, 500, { error: { message: "internal" } });
  if (marker("HTTP402")) return reply(res, 402, { error: { message: "Insufficient Balance" } });
  const delay = marker("SLOW") ? 1500 : 0;
  if (marker("BLANKJSON") && body.response_format) return reply(res, 200, done({ content: "   " }), delay); // DeepSeek JSON 模式可能返回空白
  if (sum.blocks.some((b) => b.type === "file" && b.file_id && !b.known)) return reply(res, 400, { error: { message: "file not found" } });
  if (marker("REFUSE")) return reply(res, 200, done({ content: null, refusal: "我无法协助" }), delay);
  if (marker("TRUNC")) return reply(res, 200, done({ content: '{"score": 4, "feedb' }, "length"), delay);
  if (marker("MALFORMED")) return reply(res, 200, done({ content: "我觉得大概是 4 分" }), delay);
  if (marker("BADSCORE")) return reply(res, 200, done({ content: JSON.stringify({ score: 9, feedback: "太高了" }) }), delay);
  if (allText.includes("WRITING_ROUND")) return reply(res, 200, done({ content: writingJson(allText) }), delay);
  if (allText.includes("PICKFAIL") && allText.includes("<shortlist>")) return reply(res, 500, { error: { message: "boom" } });
  if (isPractice(allText)) return reply(res, 200, done({ content: practiceJson(allText) }), delay);
  if (allText.includes("<daily_question_data>")) return reply(res, 200, done({ content: analysisJson(allText) }), delay);
  if (allText.includes("Question A") && allText.includes("Question B") && allText.includes("Year/number hints")) return reply(res, 200, done({ content: bankPairJson(allText, sum) }), delay);
  if (allText.includes("<administrator_message>")) return reply(res, 200, done({ content: bankChatJson(allText) }), delay);
  if (allText.includes("<zip_files>")) return reply(res, 200, done({ content: bankOrganizeJson(allText) }), delay);
  if (allText.includes("<knowledge_point_list_of_this_question>")) return reply(res, 200, done({ content: bankGradeJson(allText) }), delay);
  if (allText.includes("<knowledge_point_list>")) {
    if (docsOf(sum.blocks).includes("ANALYZEFAIL")) return reply(res, 500, { error: { message: "internal" } });
    return reply(res, 200, done({ content: bankAnalyzeJson(allText, docsOf(sum.blocks)) }), delay);
  }
  const m = /SCORE=([1-5])/.exec(allText);
  const score = m ? Number(m[1]) : 3;
  const text = JSON.stringify({ score, feedback: `（${cfg.name} 模拟反馈）得分点：要点齐全。评分 ${score}` });
  return reply(res, 200, done({ content: marker("FENCED") ? "```json\n" + text + "\n```" : text }), delay);
}

function reply(res, status, obj, delay) {
  setTimeout(() => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); }, delay || 0);
}
const err = (type, message) => ({ type: "error", error: { type, message } });

http.createServer((req, res) => {
  if (req.url === "/__health") return reply(res, 200, { ok: true });
  if (req.url === "/__requests" && req.method === "GET") return reply(res, 200, requests);
  if (req.url === "/__reset" && req.method === "POST") { requests = []; return reply(res, 200, { ok: true }); }
  if (req.url === "/deepseek/files" || req.url.startsWith("/deepseek/files/")) return deepseekFiles(req, res);
  const chat = CHAT[req.url];
  if ((req.url !== "/v1/messages" && !chat) || req.method !== "POST") return reply(res, 404, err("not_found_error", "not found"));
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) { return reply(res, 400, err("invalid_request_error", "bad json")); }
    if (chat) return chatReply(req, res, body, chat);
    const sum = summarize(req, body);
    requests.push(sum);
    if (requests.length > 400) requests = requests.slice(-200);
    if (!VALID_KEYS.has(req.headers["x-api-key"])) return reply(res, 401, err("authentication_error", "invalid x-api-key"));
    if (body.model === "no-such-model") return reply(res, 404, err("not_found_error", "model: no-such-model"));
    if (body.model === "model-no-structured" && body.output_config) return reply(res, 400, err("invalid_request_error", "output_config.format is not supported for this model"));

    const allText = sum.blocks.map((b) => b.text || "").join("\n");
    if (/请只回复一个词/.test(allText)) return reply(res, 200, { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } });

    const marker = (name) => allText.includes(name);
    if (marker("HTTP429")) return reply(res, 429, err("rate_limit_error", "rate limited"));
    if (marker("HTTP500")) return reply(res, 500, err("api_error", "internal"));
    const delay = marker("SLOW") ? 1500 : 0;
    const base = { id: "msg_test", type: "message", role: "assistant", model: body.model, stop_reason: "end_turn", usage: { input_tokens: 1200, output_tokens: 300 } };
    if (marker("REFUSE")) return reply(res, 200, Object.assign(base, { content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: null } }), delay);
    if (marker("TRUNC")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: '{"score": 4, "feedb' }], stop_reason: "max_tokens" }), delay);
    if (marker("MALFORMED")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: "我觉得大概是 4 分" }] }), delay);
    if (marker("BADSCORE")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: JSON.stringify({ score: 9, feedback: "太高了" }) }] }), delay);
    if (allText.includes("WRITING_ROUND")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: writingJson(allText) }] }), delay);
    if (allText.includes("PICKFAIL") && allText.includes("<shortlist>")) return reply(res, 500, { error: { message: "boom" } });
    if (isPractice(allText)) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: practiceJson(allText) }] }), delay);
    if (allText.includes("<daily_question_data>")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: analysisJson(allText) }] }), delay);
    if (allText.includes("Question A") && allText.includes("Question B") && allText.includes("Year/number hints")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: bankPairJson(allText, sum) }] }), delay);
    if (allText.includes("<administrator_message>")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: bankChatJson(allText) }] }), delay);
    if (allText.includes("<zip_files>")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: bankOrganizeJson(allText) }] }), delay);
    if (allText.includes("<knowledge_point_list_of_this_question>")) return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: bankGradeJson(allText) }] }), delay);
    if (allText.includes("<knowledge_point_list>")) {
      if (docsOf(sum.blocks).includes("ANALYZEFAIL")) return reply(res, 500, err("api_error", "internal"));
      return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: bankAnalyzeJson(allText, docsOf(sum.blocks)) }] }), delay);
    }
    const m = /SCORE=([1-5])/.exec(allText);
    const score = m ? Number(m[1]) : 3;
    const fenced = marker("FENCED"); // 模型把 JSON 包在 ``` 里的情况
    const text = JSON.stringify({ score, feedback: `得分点：要点齐全。失分点：略。（模拟反馈，评分 ${score}）` });
    return reply(res, 200, Object.assign(base, { content: [{ type: "text", text: fenced ? "```json\n" + text + "\n```" : text }] }), delay);
  });
}).listen(PORT, "127.0.0.1", () => console.log("mock AI on " + PORT));
