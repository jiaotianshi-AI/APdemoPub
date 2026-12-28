/* 每日练习（学生页）：显示今天的安排；到时间后一道一道做题（选择题点选项，FRQ 打字），提交后看每题评分和 AI 每日总结。
   中英文切换；服务器来的文字都用 textContent 显示。AI 的反馈和总结是英文，原样显示。 */
(function () {
  "use strict";

  var TEXT = {
    zh: {
      title: "每日练习", back: "← 返回首页", lead: "每天按家长安排的时间练习，系统会根据你的薄弱点选题。",
      today: "今天的练习", loading: "加载中…",
      q: "第 {n} 题", mcq: "选择题", frq: "FRQ", about: "约 {n} 分钟", parts: "第 {n} 小问", open: "在新标签页打开题目（PDF）",
      pdfLoading: "正在加载题目…", pdfFailed: "题目没能逐页显示，请用下面的链接在新标签页打开。", pdfPage: "题目第 {n} / {total} 页",
      ansLabel: "我的答案", ansPlaceholder: "在这里写下你的答案……", saved: "已自动保存", saving: "保存中…", saveFail: "保存失败，请检查网络。",
      elapsed: "这道题已用 {m} 分钟（今天累计 {t} 分钟）", exit: "保存并退出", carried: "上次没做完的题", extraTag: "加练", exitHint: "可以随时退出，退出后不计时；回来会从这里继续。", resumed: "欢迎回来，已回到上次做到的地方。", total: "今天共 {n} 题，建议用时约 {m} 分钟，时段 {start}–{end}",
      submit: "提交今天的练习", submitting: "提交中…", confirmSubmit: "提交后就不能再修改了。确定提交吗？", confirmOk: "确定提交", cancel: "取消",
      unanswered: "还有 {n} 题没有作答。",
      states: {
        no_plan: "今天没有安排练习，好好休息！", waiting: "练习 {start} 开始（到 {end} 结束）。", preparing: "正在为你挑选今天的题目……几秒钟后自动出现。",
        missed: "今天的练习时段已经过了。", no_bank: "家长还没有为这周选择练习题库，请让家长安排。", exhausted: "家长选的题库里，你的题都做完了！请让家长换一个题库。"
      },
      early: "提前开始", earlyHint: "可以不等到开始时间，现在就开始。", upcoming: "接下来的安排", legacy: "每日一题（旧）", detailLoad: "加载中…",
      next: "下一次练习：{day} {start}–{end}", nextCount: "，约 {n} 题", count: "，{n} 题", approxCount: "，预计约 {n} 题",
      grading: "已提交，正在评分……评分好了会自动出现。", done: "今天的练习已提交，辛苦了！",
      score: "得分", noAnswer: "没有作答", weak: "需要加强", summaryTitle: "今天的总结（AI，英文）", strengths: "做得好的地方", weaknesses: "需要加强", nextSteps: "接下来",
      gradeError: "这道题暂时没能评分，家长可以重新评分。",
      viewPdf: "看题目 PDF", yourAns: "你的答案", correctAns: "正确答案", partN: "第 {n} 小问", crit: "得分点", blank: "（空）",
      recent: "过往练习", histEmpty: "还没有做过练习。", histLine: "{n} 题，得分率 {p}%", histNoScore: "{n} 题",
      errors: { NETWORK: "网络有问题，请稍后再试。", NOT_ACTIVE: "现在不能作答了，请刷新页面。", ALREADY_SUBMITTED: "今天的练习已经提交了。", ANSWER_TOO_LONG: "答案太长了。", DEFAULT: "出错了，请稍后再试。" }
    },
    en: {
      title: "Daily Practice", back: "← Back to home", lead: "Practise at the time your parent set. Questions are chosen around your weak points.",
      today: "Today's practice", loading: "Loading…",
      q: "Question {n}", mcq: "Multiple choice", frq: "FRQ", about: "about {n} min", parts: "Part {n}", open: "Open the question (PDF) in a new tab",
      pdfLoading: "Loading the question…", pdfFailed: "Could not show every page here; use the link below to open the PDF in a new tab.", pdfPage: "Question page {n} of {total}",
      ansLabel: "My answer", ansPlaceholder: "Write your answer here…", saved: "Saved automatically", saving: "Saving…", saveFail: "Could not save. Please check your connection.",
      elapsed: "{m} min on this question ({t} min so far today)", exit: "Save and leave", carried: "Unfinished from last time", extraTag: "Extra practice", exitHint: "You can leave at any time. The timer stops while you are away, and you will continue from here.", resumed: "Welcome back. You are where you left off.", total: "{n} questions today, about {m} minutes, window {start}–{end}",
      submit: "Submit today's practice", submitting: "Submitting…", confirmSubmit: "You cannot change your answers after submitting. Submit now?", confirmOk: "Yes, submit", cancel: "Cancel",
      unanswered: "{n} question(s) are still unanswered.",
      states: {
        no_plan: "No practice today. Enjoy your break!", waiting: "Practice starts at {start} (until {end}).", preparing: "Picking today's questions for you… they will appear in a few seconds.",
        missed: "Today's practice window has passed.", no_bank: "Your parent has not chosen a question bank for this week yet.", exhausted: "You have finished every question in the chosen bank! Please ask your parent to pick another bank."
      },
      early: "Start early", earlyHint: "You do not have to wait for the start time. You can start now.", upcoming: "Coming up", legacy: "Daily Question (old)", detailLoad: "Loading…",
      next: "Next practice: {day} {start}–{end}", nextCount: ", about {n} questions", count: ", {n} questions", approxCount: ", about {n} questions",
      grading: "Submitted. Grading… results will appear here automatically.", done: "Today's practice is submitted. Well done!",
      score: "Score", noAnswer: "No answer", weak: "Needs work", summaryTitle: "Today's summary (AI)", strengths: "Strengths", weaknesses: "Needs work", nextSteps: "Next steps",
      gradeError: "This question could not be graded yet; your parent can regrade it.",
      viewPdf: "View question PDF", yourAns: "Your answer", correctAns: "Correct answer", partN: "Part {n}", crit: "Scoring points", blank: "(blank)",
      recent: "Past practice", histEmpty: "No practice yet.", histLine: "{n} questions, {p}% of points", histNoScore: "{n} questions",
      errors: { NETWORK: "Network problem. Please try again.", NOT_ACTIVE: "You cannot answer right now. Please refresh the page.", ALREADY_SUBMITTED: "Today's practice was already submitted.", ANSWER_TOO_LONG: "Your answer is too long.", DEFAULT: "Something went wrong. Please try again." }
    }
  };
  var STORAGE_KEY = "ap_lang";
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function fill(s, vars) { return String(s).replace(/\{(\w+)\}/g, function (m, k) { return vars && vars[k] !== undefined ? vars[k] : m; }); }
  function safeGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* 忽略 */ } }

  var state = { lang: "zh", data: null, cur: 0, answers: {}, seconds: {}, saveTimer: null, saveMsg: "", poll: null, tick: null, busy: false, msg: "", sessionId: null, dirty: {} };
  function T() { return TEXT[state.lang]; }

  function request(method, path, body, keep) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (keep) opts.keepalive = true;   // 关页面时请求也能发出去
    if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        var err = new Error(data.error || "DEFAULT"); err.code = data.error || "DEFAULT"; throw err;
      });
    }, function () { var e = new Error("NETWORK"); e.code = "NETWORK"; throw e; });
  }
  function errText(e) { return T().errors[e.code] || T().errors.DEFAULT; }
  function resolveLang() {
    var url = null;
    try { url = new URLSearchParams(window.location.search).get("lang"); } catch (e) { /* ignore */ }
    if (url === "zh" || url === "en") return url;
    var stored = safeGet(STORAGE_KEY);
    if (stored === "zh" || stored === "en") return stored;
    return (navigator.language || "").toLowerCase().indexOf("zh") === 0 ? "zh" : "en";
  }
  function fmtDay(day) {
    try { return new Intl.DateTimeFormat(state.lang === "zh" ? "zh-CN" : "en-US", { timeZone: "UTC", month: "short", day: "numeric", weekday: "short" }).format(new Date(day + "T12:00:00Z")); } catch (e) { return day; }
  }

  /* ---------- 加载 ---------- */
  function load() {
    return request("GET", "/api/student/practice").then(function (d) {
      var s = d.session && d.session.status === "open" && d.state === "ready";
      if (!state.data || state.sessionId !== (d.session && d.session.id) || !s) {   // 作答中不要用服务器的旧答案覆盖正在输入的内容
        state.answers = {}; state.seconds = {};
        if (d.session) d.session.items.forEach(function (it) { state.answers[it.id] = it.answer; state.seconds[it.id] = it.seconds; });
        if (state.sessionId !== (d.session && d.session.id)) state.cur = d.session && d.session.pos < d.session.items.length ? d.session.pos : 0;
      }
      state.sessionId = d.session ? d.session.id : null;
      state.data = d; render(); schedulePoll();
    }, function (e) { state.msg = errText(e); render(); });
  }
  function schedulePoll() {
    clearTimeout(state.poll);
    var d = state.data; if (!d) return;
    var ms = 0;
    if (d.state === "preparing") ms = 3000;
    else if (d.state === "waiting") ms = 20000;
    else if (d.state === "submitted" && d.session && d.session.grading > 0) ms = 4000;
    else if (d.state === "no_plan" || d.state === "no_bank") ms = 0;
    if (ms) state.poll = setTimeout(load, ms);
  }

  /* ---------- 渲染 ---------- */
  function render() {
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    document.title = T().title;
    $("title").textContent = T().title; $("lead").textContent = T().lead; $("back-link").textContent = T().back;
    $("back-link").href = "/apdemo?lang=" + state.lang;
    $("recent-title").textContent = T().recent;
    Array.prototype.forEach.call(document.querySelectorAll(".lang-btn"), function (b) { b.setAttribute("aria-pressed", b.getAttribute("data-lang") === state.lang ? "true" : "false"); });
    renderToday(); renderHistory();
  }

  function renderToday() {
    var host = $("today"); var d = state.data;
    var keep = document.activeElement && document.activeElement.id === "answer" ? document.activeElement.selectionStart : null;
    clear(host);
    var card = el("section", "card"); card.setAttribute("aria-labelledby", "today-h");
    var h = el("h2", "", T().today); h.id = "today-h"; card.appendChild(h);
    host.appendChild(card);
    if (!d) { card.appendChild(el("p", "muted", state.msg || T().loading)); return; }
    var line = fill(T().states[d.state] || "", { start: d.start || "", end: d.end || "" });
    if (d.state === "waiting" && d.count !== null) line += " " + fill(d.approx ? T().approxCount : T().count, { n: d.count }).replace(/^[，, ]+/, "");
    if (d.state === "no_plan" || d.state === "missed") {
      card.appendChild(el("p", "state-text", line));
      if (d.next) card.appendChild(el("p", "q-frame-note", fill(T().next, { day: fmtDay(d.next.day), start: d.next.start, end: d.next.end }) + (d.next.count ? fill(T().nextCount, { n: d.next.count }) : "")));
      return;
    }
    if (d.state === "preparing" || d.state === "waiting" || d.state === "no_bank" || d.state === "exhausted") {
      card.appendChild(el("p", "state-text", line));
      if (d.state === "waiting" || d.state === "preparing") {
        card.appendChild(el("p", "q-frame-note", T().earlyHint));
        var eb = el("button", "btn primary", T().early); eb.type = "button"; eb.id = "early-btn"; eb.disabled = state.busy;
        eb.addEventListener("click", startEarly); var acts0 = el("div", "actions"); acts0.appendChild(eb); card.appendChild(acts0);
      }
      return;
    }
    var s = d.session; if (!s) return;
    if (d.state === "submitted") { renderResults(card, d); return; }
    renderSession(card, d, s, keep);
  }

  function renderSession(card, d, s, keep) {
    var total = s.items.reduce(function (n, it) { return n + (it.estMinutes || 0); }, 0);
    card.appendChild(el("p", "q-frame-note", fill(T().total, { n: s.items.length, m: total, start: d.start, end: d.end })));
    var nav = el("ul", "nav"); nav.setAttribute("aria-label", T().today);
    s.items.forEach(function (it, i) {
      var li = el("li"); var b = el("button", answered(it) ? "done" : "", String(i + 1)); b.type = "button";
      b.setAttribute("aria-label", fill(T().q, { n: i + 1 }) + (answered(it) ? " ✓" : "")); if (i === state.cur) b.setAttribute("aria-current", "true");
      b.addEventListener("click", function () { flush().then(function () { state.cur = i; request("PUT", "/api/student/practice/position", { index: i }).catch(function () {}); renderToday(); }); }); li.appendChild(b); nav.appendChild(li);
    });
    card.appendChild(nav);
    var it = s.items[state.cur];
    var qh = el("p", "q-title", fill(T().q, { n: state.cur + 1 })); card.appendChild(qh);
    var meta = el("ul", "q-meta");
    meta.appendChild(el("li", "chip", it.type === "mcq" ? T().mcq : T().frq));
    if (it.estMinutes) meta.appendChild(el("li", "chip warn", fill(T().about, { n: it.estMinutes })));
    if (it.carried) meta.appendChild(el("li", "chip", T().carried));
    if (it.extra) meta.appendChild(el("li", "chip warn", T().extraTag));
    card.appendChild(meta);
    var url = it.files[0];
    card.appendChild(window.PdfView.create(url, { frameCls: "q-frame", canvasCls: "q-frame", title: fill(T().q, { n: state.cur + 1 }), loading: T().pdfLoading, failed: T().pdfFailed, page: function (n, tot) { return fill(T().pdfPage, { n: n, total: tot }); } }));
    it.files.forEach(function (u, i) { var a = el("a", "open-q", T().open + (it.files.length > 1 ? " (" + (i + 1) + ")" : "")); a.href = u; a.target = "_blank"; a.rel = "noopener noreferrer"; card.appendChild(a); });
    if (it.type === "mcq") renderChoices(card, it);
    else renderText(card, it, keep);
    var tm = el("p", "timer", ""); tm.id = "timer"; card.appendChild(tm); updateTimer();
    var acts = el("div", "actions"); var sb = el("button", "btn primary", state.busy ? T().submitting : T().submit); sb.type = "button"; sb.id = "submit-btn"; sb.disabled = state.busy;
    sb.addEventListener("click", askSubmit); acts.appendChild(sb);
    var xb = el("button", "btn", T().exit); xb.type = "button"; xb.id = "exit-btn";
    xb.addEventListener("click", function () { clearInterval(state.tick); state.tick = null; flush().then(function () { return request("PUT", "/api/student/practice/position", { index: state.cur }).catch(function () {}); }).then(function () { window.location.href = "/apdemo?lang=" + state.lang; }); });
    acts.appendChild(xb); card.appendChild(acts);
    card.appendChild(el("p", "q-frame-note", T().exitHint));
    var m = el("p", "msg" + (state.msg ? " error" : ""), state.msg); m.setAttribute("role", "status"); m.id = "msg"; card.appendChild(m);
    startTick();
  }
  function answered(it) { var a = state.answers[it.id] || ""; return it.type === "mcq" ? /[A-E]/.test(a) : !!a.trim(); }

  function renderChoices(card, it) {
    var box = el("div", "parts"); var cur = (state.answers[it.id] || "").split(",");
    for (var p = 0; p < it.partCount; p++) (function (p) {
      var fs = el("fieldset", "part"); var lg = el("legend", "", it.partCount > 1 ? fill(T().parts, { n: p + 1 }) : T().ansLabel); fs.appendChild(lg);
      var row = el("div", "choices");
      "ABCDE".split("").forEach(function (c) {
        var lab = el("label"); var r = el("input"); r.type = "radio"; r.name = "c-" + it.id + "-" + p; r.value = c; r.checked = cur[p] === c;
        r.addEventListener("change", function () {
          var arr = (state.answers[it.id] || "").split(","); while (arr.length < it.partCount) arr.push(""); arr[p] = c;
          state.answers[it.id] = arr.slice(0, it.partCount).join(","); queueSave(it, true);
          var b = document.querySelectorAll(".nav button")[state.cur]; if (b) b.classList.add("done");
        });
        lab.appendChild(r); lab.appendChild(document.createTextNode(c)); row.appendChild(lab);
      });
      fs.appendChild(row); box.appendChild(fs);
    })(p);
    card.appendChild(box);
    var sv = el("p", "ans-meta", state.saveMsg); sv.id = "save-state"; card.appendChild(sv);
  }
  function renderText(card, it, keep) {
    var lab = el("label", "ans-label", T().ansLabel); lab.setAttribute("for", "answer"); card.appendChild(lab);
    var ta = el("textarea", "answer"); ta.id = "answer"; ta.placeholder = T().ansPlaceholder; ta.value = state.answers[it.id] || ""; ta.maxLength = 20000;
    ta.addEventListener("input", function () { state.answers[it.id] = ta.value; queueSave(it, false); var b = document.querySelectorAll(".nav button")[state.cur]; if (b) b.classList.toggle("done", !!ta.value.trim()); });
    card.appendChild(ta);
    var sv = el("p", "ans-meta", state.saveMsg); sv.id = "save-state"; card.appendChild(sv);
    if (keep !== null) { ta.focus(); try { ta.setSelectionRange(keep, keep); } catch (e) { /* 忽略 */ } }
  }

  /* ---------- 保存和计时 ---------- */
  function curItem() { var s = state.data && state.data.session; return s && s.status === "open" ? s.items[state.cur] : null; }
  function queueSave(it, now) {
    state.dirty[it.id] = true; state.saveMsg = T().saving; setSave();
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(function () { flush(); }, now ? 200 : 900);
  }
  function setSave() { var n = $("save-state"); if (n) n.textContent = state.saveMsg; }
  function flush() {
    clearTimeout(state.saveTimer);
    var s = state.data && state.data.session; if (!s || s.status !== "open") return Promise.resolve();
    var jobs = s.items.filter(function (it) { return state.dirty[it.id]; }).map(function (it) {
      state.dirty[it.id] = false;
      var body = { answer: state.answers[it.id] || "", seconds: Math.floor(state.seconds[it.id] || 0) };
      return request("PUT", "/api/student/practice/items/" + it.id, body, true);
    });
    return Promise.all(jobs).then(function () { state.saveMsg = T().saved; setSave(); }, function () { state.saveMsg = T().saveFail; setSave(); });
  }
  function totalSeconds() { var s = state.data && state.data.session; return s ? s.items.reduce(function (n, it) { return n + (state.seconds[it.id] || 0); }, 0) : 0; }
  function updateTimer() { var it = curItem(), n = $("timer"); if (it && n) n.textContent = fill(T().elapsed, { m: Math.floor((state.seconds[it.id] || 0) / 60), t: Math.floor(totalSeconds() / 60) }); }
  function startTick() {
    if (state.tick) return;
    var n = 0;
    state.tick = setInterval(function () {
      var it = curItem();
      if (!it) { clearInterval(state.tick); state.tick = null; return; }
      if (document.visibilityState === "visible") { state.seconds[it.id] = (state.seconds[it.id] || 0) + 1; state.dirty[it.id] = true; updateTimer(); }
      if (++n % 30 === 0) flush();
    }, 1000);
  }

  function startEarly() {
    state.busy = true; renderToday();
    request("POST", "/api/student/practice/start-early").then(function (d) { state.busy = false; state.data = d; state.sessionId = null; state.answers = {}; state.seconds = {}; if (d.session) d.session.items.forEach(function (it) { state.answers[it.id] = it.answer; state.seconds[it.id] = it.seconds; }); state.sessionId = d.session ? d.session.id : null; render(); schedulePoll(); },
      function (e) { state.busy = false; state.msg = errText(e); render(); });
  }

  /* ---------- 提交 ---------- */
  function askSubmit() {
    var s = state.data.session; var missing = s.items.filter(function (it) { return !answered(it); }).length;
    $("confirm-message").textContent = (missing ? fill(T().unanswered, { n: missing }) + " " : "") + T().confirmSubmit;
    $("confirm-cancel").textContent = T().cancel; $("confirm-ok").textContent = T().confirmOk;
    $("confirm-dialog").showModal();
  }
  function doSubmit() {
    $("confirm-dialog").close(); state.busy = true; state.msg = ""; renderToday();
    flush().then(function () { return request("POST", "/api/student/practice/submit"); }).then(function (d) {
      state.busy = false; clearInterval(state.tick); state.tick = null; state.data = d; state.sessionId = d.session ? d.session.id : null; render(); schedulePoll();
      try { window.scrollTo(0, 0); var rb = document.querySelector(".res-item"); if (rb) rb.scrollIntoView(); } catch (e2) { /* 忽略 */ }   // 提交后马上看到结果
    }, function (e) { state.busy = false; state.msg = errText(e); renderToday(); });
  }

  /* ---------- 提交后：每题结果和总结 ---------- */
  function chips(list) { var ul = el("ul", "q-meta"); list.forEach(function (t) { ul.appendChild(el("li", "chip ok", t)); }); return ul; }
  // 一道题做完后的结果：题目 PDF、你的答案、正确答案（选择题）、AI 评分和反馈
  function resultBox(it, i) {
    var box = el("div", "res-item"); box.appendChild(el("h3", "", fill(T().q, { n: i + 1 }) + " · " + (it.type === "mcq" ? T().mcq : T().frq)));
    var links = el("p", "res-links");
    (it.files || []).forEach(function (u, k) { var a = el("a", "btn", T().viewPdf + ((it.files.length > 1) ? " " + (k + 1) : "")); a.href = u; a.target = "_blank"; a.rel = "noopener noreferrer"; links.appendChild(a); });
    box.appendChild(links);
    var r = it.result;
    if (it.type === "mcq" && r && r.parts && r.parts.length) {
      var ul = el("ul", "res-parts");
      r.parts.forEach(function (p) {
        var li = el("li", p.right ? "ok" : "bad", (r.parts.length > 1 ? fill(T().partN, { n: p.part }) + "：" : "") + T().yourAns + " " + (p.given && p.given !== "-" ? p.given : T().blank) + "　" + T().correctAns + " " + (p.correct || "?") + (p.right ? " ✓" : " ✗"));
        ul.appendChild(li);
      });
      box.appendChild(ul);
    } else {
      box.appendChild(el("p", "res-label", T().yourAns));
      box.appendChild(it.answer ? el("pre", "res-ans", it.answer) : el("p", "muted", T().noAnswer));
    }
    if (r) {
      box.appendChild(el("p", "res-score", r.noAnswer ? T().noAnswer : T().score + ": " + r.score + (r.maxScore ? " / " + r.maxScore : "")));
      if (r.criteria && r.criteria.length) {
        box.appendChild(el("p", "res-label", T().crit));
        var cl = el("ul", "res-crit"); r.criteria.forEach(function (c) { cl.appendChild(el("li", "", c.point + " — " + c.earned + "/" + c.max + (c.comment ? "：" + c.comment : ""))); }); box.appendChild(cl);
      }
      if (r.feedback) box.appendChild(el("p", "fb", r.feedback));
      if (r.weakPoints && r.weakPoints.length) { box.appendChild(el("p", "fb-label", T().weak)); box.appendChild(chips(r.weakPoints.map(function (p) { return p.tag; }))); }
    } else if (it.status === "error") box.appendChild(el("p", "msg error", T().gradeError));
    else box.appendChild(el("p", "muted", T().loading));
    return box;
  }

  function renderResults(card, d) {
    var s = d.session;
    card.appendChild(el("p", "state-text", s.grading > 0 ? T().grading : T().done));
    s.items.forEach(function (it, i) { card.appendChild(resultBox(it, i)); });
    var sm = d.summary;
    if (sm) {
      var b = el("div", "summary"); b.appendChild(el("h3", "", T().summaryTitle)); b.appendChild(el("p", "", sm.summary));
      if (sm.strengths && sm.strengths.length) { b.appendChild(el("h3", "", T().strengths)); var ul = el("ul"); sm.strengths.forEach(function (x) { ul.appendChild(el("li", "", x)); }); b.appendChild(ul); }
      if (sm.weaknesses && sm.weaknesses.length) { b.appendChild(el("h3", "", T().weaknesses)); var ul2 = el("ul"); sm.weaknesses.forEach(function (w) { ul2.appendChild(el("li", "", w.tag + " — " + w.reason)); }); b.appendChild(ul2); }
      if (sm.nextSteps) { b.appendChild(el("h3", "", T().nextSteps)); b.appendChild(el("p", "", sm.nextSteps)); }
      card.appendChild(b);
    }
  }

  function renderHistory() {
    var ul = $("hist"); clear(ul); var d = state.data; var h = d ? d.history : [];
    $("hist-empty").hidden = !d || h.length > 0 || (d.upcoming || []).length > 0; $("hist-empty").textContent = T().histEmpty;
    if (d && d.upcoming && d.upcoming.length) {
      var uh = el("li", "hist-head", T().upcoming); ul.appendChild(uh);
      d.upcoming.forEach(function (x) { ul.appendChild(el("li", "hist-up", fmtDay(x.day) + "　" + x.start + "–" + x.end)); });
    }
    h.forEach(function (x) {
      var li = el("li"); var det = el("details");
      det.appendChild(el("summary", "", fmtDay(x.day) + "　" + (x.score === null ? fill(T().histNoScore, { n: x.questions }) : fill(T().histLine, { n: x.questions, p: x.score }))));
      var body = el("div", "hist-body"); det.appendChild(body);
      det.addEventListener("toggle", function () {
        if (!det.open || body.firstChild) return;
        body.appendChild(el("p", "muted", T().detailLoad));
        request("GET", "/api/student/practice/sessions/" + x.id).then(function (r) {
          clear(body);
          r.items.forEach(function (it, i) { body.appendChild(resultBox(it, i)); });
          if (r.summary && r.summary.summary) { var sb = el("div", "summary"); sb.appendChild(el("h3", "", T().summaryTitle)); sb.appendChild(el("p", "", r.summary.summary)); body.appendChild(sb); }
        }, function (e) { clear(body); body.appendChild(el("p", "msg error", errText(e))); });
      });
      li.appendChild(det); ul.appendChild(li);
    });
    if (!$("legacy-link")) { var p = el("p", "q-frame-note"); var a = el("a", "", T().legacy); a.id = "legacy-link"; a.href = "/apdemo/daily?lang=" + state.lang; p.appendChild(a); $("past").appendChild(p); }
    else { $("legacy-link").textContent = T().legacy; $("legacy-link").href = "/apdemo/daily?lang=" + state.lang; }
  }

  function init() {
    state.lang = resolveLang();
    Array.prototype.forEach.call(document.querySelectorAll(".lang-btn"), function (b) {
      b.addEventListener("click", function () { state.lang = b.getAttribute("data-lang"); safeSet(STORAGE_KEY, state.lang); render(); });
    });
    $("confirm-cancel").addEventListener("click", function () { $("confirm-dialog").close(); });
    $("confirm-ok").addEventListener("click", doSubmit);
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flush(); });
    window.addEventListener("pagehide", function () { flush(); });
    render();
    load().then(function () {
      var early = false; try { early = new URLSearchParams(window.location.search).get("early") === "1"; } catch (e) { /* ignore */ }
      if (state.data && early && (state.data.state === "waiting" || state.data.state === "preparing")) startEarly();
      else if (state.data && state.data.state === "ready") request("POST", "/api/student/practice/start").catch(function () {});
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
