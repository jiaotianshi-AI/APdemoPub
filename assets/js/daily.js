/* 每日一题（学生页）：今天的题、作答（打字或上传手写 PDF）、提交、评分和反馈、过往记录。
   中英文切换；所有来自服务器的文字都用 textContent 显示，不拼接 HTML。 */
(function () {
  "use strict";

  var TEXT = {
    zh: {
      title: "每日一题", back: "← 返回首页", lead: "每天一道题，慢慢来，一点一点进步。",
      todayTitle: "今天的题", open: "在新标签页打开题目（PDF）", pdfNote: "如果上面没有显示题目，请点下面的按钮在新标签页打开。", pdfLoading: "正在加载题目…", pdfFailed: "题目没能逐页显示，只能看到第一页，请用下面的按钮在新标签页打开。", pdfPage: "题目第 {n} / {total} 页", unit: "Unit {n}", diff: ["", "基础", "中等", "较难"],
      knowledge: "考察的知识点",
      ansLabel: "我的答案", ansPlaceholder: "在这里写下你的答案……", count: "{n} / {max}",
      saved: "已自动保存", saving: "保存中…", saveFail: "保存失败，请检查网络。",
      upload: "手写答案？上传 PDF", uploadHint: "也可以把手写的答案拍照、做成 PDF 上传（只收 PDF，最大 20MB）。",
      uploaded: "已上传：{name}", remove: "删除这个文件", uploading: "上传中…",
      submit: "提交答案", submitting: "提交中…", confirmSubmit: "提交后就不能再修改了。确定提交吗？", confirmOk: "确定提交", cancel: "取消",
      waiting: "已提交，正在等待评分……评分好了这里会自动出现。", waitingLong: "已提交。评分还没有出来，请稍后再来看。",
      yourAnswer: "我的答案", yourFile: "我上传的 PDF", score: "得分", scoreOf: "/ 5",
      feedback: "评分反馈", comment: "老师/家长的评语", rubric: "查看判分标准（参考答案）",
      states: {
        no_schedule: "家长还没有设置每日一题，请先让家长安排。",
        paused: "每日一题暂停了。",
        not_day: "今天不出题，好好休息！",
        not_started: "每日一题从 {date} 开始。",
        later: "今天的题会在 {time} 推出，到时候再来看看。",
        no_questions: "题库里还没有题，请让家长先准备。",
        exhausted: "题库里的题都做完了，真棒！请让家长补充新题。",
        done_today: "今天的题已经做完了，明天见！"
      },
      recent: "过往题目", week: "本周做了 {n} 题", weekAvg: "，平均 {avg} 分", histEmpty: "还没有做过题。",
      unscored: "待评分", loading: "加载中…",
      errors: { EMPTY_ANSWER: "请先写下你的答案，或上传手写答案的 PDF。", ANSWER_TOO_LONG: "答案太长了。", NOT_PDF: "这个文件不是有效的 PDF。", FILE_TOO_LARGE: "文件太大了（最大 20MB）。", ALREADY_SUBMITTED: "这道题已经提交了。", NETWORK: "网络有问题，请稍后再试。", DEFAULT: "出错了，请稍后再试。" }
    },
    en: {
      title: "Daily Question", back: "← Back to home", lead: "One question a day. Take it step by step.",
      todayTitle: "Today's question", open: "Open the question (PDF) in a new tab", pdfNote: "If the question does not show above, use the button below to open it in a new tab.", pdfLoading: "Loading the question…", pdfFailed: "Could not show every page here; use the button below to open the full PDF in a new tab.", pdfPage: "Question page {n} of {total}", unit: "Unit {n}", diff: ["", "Basic", "Medium", "Hard"],
      knowledge: "Topics tested",
      ansLabel: "My answer", ansPlaceholder: "Write your answer here…", count: "{n} / {max}",
      saved: "Saved automatically", saving: "Saving…", saveFail: "Could not save. Please check your connection.",
      upload: "Handwritten? Upload a PDF", uploadHint: "You can also photograph your handwritten answer, make a PDF, and upload it (PDF only, up to 20 MB).",
      uploaded: "Uploaded: {name}", remove: "Remove this file", uploading: "Uploading…",
      submit: "Submit answer", submitting: "Submitting…", confirmSubmit: "You cannot change your answer after submitting. Submit now?", confirmOk: "Yes, submit", cancel: "Cancel",
      waiting: "Submitted. Waiting for the score… it will appear here automatically.", waitingLong: "Submitted. The score is not ready yet — please check back later.",
      yourAnswer: "My answer", yourFile: "My uploaded PDF", score: "Score", scoreOf: "/ 5",
      feedback: "Feedback", comment: "Comment from your teacher/parent", rubric: "View the scoring guide (model answer)",
      states: {
        no_schedule: "Your parent has not set up Daily Question yet.",
        paused: "Daily Question is paused.",
        not_day: "No question today. Enjoy your break!",
        not_started: "Daily Question starts on {date}.",
        later: "Today's question will be ready at {time}. Please come back then.",
        no_questions: "There are no questions yet. Please ask your parent to add some.",
        exhausted: "You have finished every question in the bank. Great job! Please ask your parent to add more.",
        done_today: "You have finished today's question. See you tomorrow!"
      },
      recent: "Past questions", week: "This week: {n} done", weekAvg: ", average {avg}", histEmpty: "No questions done yet.",
      unscored: "Not scored", loading: "Loading…",
      errors: { EMPTY_ANSWER: "Please write your answer, or upload a PDF of your handwritten answer.", ANSWER_TOO_LONG: "Your answer is too long.", NOT_PDF: "This is not a valid PDF.", FILE_TOO_LARGE: "The file is too large (20 MB max).", ALREADY_SUBMITTED: "This question was already submitted.", NETWORK: "Network problem. Please try again.", DEFAULT: "Something went wrong. Please try again." }
    }
  };
  var STORAGE_KEY = "ap_lang";
  var MAX = 20000;
  var POLL_MS = 6000, POLL_MAX_MS = 10 * 60 * 1000;

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function fill(s, vars) { return String(s).replace(/\{(\w+)\}/g, function (m, k) { return vars && vars[k] !== undefined ? vars[k] : m; }); }
  function safeGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* 忽略 */ } }

  var state = { lang: "zh", data: null, saveTimer: null, saveState: "", poll: null, pollSince: 0, busy: false, msg: "", expanded: {} };
  function T() { return TEXT[state.lang]; }

  function request(method, path, body, raw, headers) {
    var opts = { method: method, credentials: "same-origin", headers: Object.assign({ "X-Requested-With": "apdemo" }, headers || {}) };
    if (raw !== undefined) opts.body = raw;
    else if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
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
  function chip(text, cls) { return el("li", "chip" + (cls ? " " + cls : ""), text); }
  function metaList(a, withTags) {
    var ul = el("ul", "q-meta");
    if (a.unit) ul.appendChild(chip(fill(T().unit, { n: a.unit })));
    ul.appendChild(chip(T().diff[a.difficulty] || "", "warn"));
    if (withTags) a.tags.forEach(function (t) { ul.appendChild(chip(t, "ok")); });
    return ul;
  }

  /* ---------- 今天的题 ---------- */
  function renderToday() {
    var host = $("today");
    var keepFocus = document.activeElement && document.activeElement.id === "answer";
    var caret = keepFocus ? document.activeElement.selectionStart : 0;
    clear(host);
    var d = state.data;
    if (!d) { host.appendChild(el("p", "muted", T().loading)); return; }
    var card = el("section", "card");
    card.setAttribute("aria-labelledby", "today-h");
    var h = el("h2", "", T().todayTitle); h.id = "today-h";
    card.appendChild(h);
    var a = d.current;
    if (!a) {
      card.appendChild(el("p", "state-text", fill(T().states[d.state] || "", { time: d.time || "", date: d.startDate || "" })));
      host.appendChild(card);
      return;
    }
    card.appendChild(el("p", "q-title", a.title));
    card.appendChild(metaList(a, false));
    // 题目 PDF 直接显示在上面，答题区在它下面；手机浏览器可能只显示第一页，所以保留“新标签页打开”的链接
    card.appendChild(window.PdfView.create(a.question.url, { frameCls: "q-frame", canvasCls: "q-frame", title: a.title, loading: T().pdfLoading, failed: T().pdfFailed, page: function (n, total) { return fill(T().pdfPage, { n: n, total: total }); } }));
    card.appendChild(el("p", "q-frame-note", T().pdfNote));
    var openLink = el("a", "open-q", T().open); openLink.href = a.question.url; openLink.target = "_blank"; openLink.rel = "noopener noreferrer";
    card.appendChild(openLink);
    if (a.status === "open") renderAnswerForm(card, a);
    else renderSubmitted(card, a);
    host.appendChild(card);
    if (keepFocus && $("answer")) { $("answer").focus(); try { $("answer").setSelectionRange(caret, caret); } catch (e) { /* 忽略 */ } }
  }

  function renderAnswerForm(card, a) {
    var lab = el("label", "ans-label", T().ansLabel); lab.setAttribute("for", "answer");
    var ta = el("textarea", "answer"); ta.id = "answer"; ta.rows = 10; ta.maxLength = MAX; ta.value = a.answerText; ta.placeholder = T().ansPlaceholder; ta.autocomplete = "off";
    var meta = el("div", "ans-meta");
    var st = el("span", "", state.saveState === "saving" ? T().saving : state.saveState === "fail" ? T().saveFail : state.saveState === "saved" ? T().saved : ""); st.id = "save-state";
    var cnt = el("span", "", fill(T().count, { n: Array.from(ta.value).length, max: MAX })); cnt.id = "count"; cnt.setAttribute("aria-hidden", "true");
    meta.appendChild(st); meta.appendChild(cnt);
    ta.addEventListener("input", function () { a.answerText = ta.value; if (state.msg) setMsg(""); cnt.textContent = fill(T().count, { n: Array.from(ta.value).length, max: MAX }); scheduleSave(a); });
    card.appendChild(lab); card.appendChild(ta); card.appendChild(meta);

    var up = el("div", "upload");
    up.appendChild(el("p", "hint", T().uploadHint));
    if (a.answerFile) {
      var line = el("div", "file-line");
      var link = el("a", "", fill(T().uploaded, { name: a.answerFile.name })); link.href = a.answerFile.url; link.target = "_blank"; link.rel = "noopener noreferrer";
      var rm = el("button", "btn", T().remove); rm.type = "button"; rm.id = "rm-file"; rm.disabled = state.busy;
      rm.addEventListener("click", function () { removeFile(a); });
      line.appendChild(link); line.appendChild(rm); up.appendChild(line);
    } else {
      var inp = el("input"); inp.type = "file"; inp.id = "file-input"; inp.accept = "application/pdf,.pdf"; inp.disabled = state.busy;
      var il = el("label", "sr-only", T().upload); il.setAttribute("for", "file-input");
      inp.addEventListener("change", function () { if (inp.files && inp.files[0]) uploadFile(a, inp.files[0]); });
      up.appendChild(il); up.appendChild(inp);
    }
    card.appendChild(up);

    var msg = el("p", "msg error", state.msg); msg.id = "msg"; msg.setAttribute("role", "status"); msg.hidden = !state.msg;
    card.appendChild(msg);
    var acts = el("div", "actions");
    var sub = el("button", "btn primary", state.busy === "submit" ? T().submitting : T().submit); sub.type = "button"; sub.id = "submit-btn"; sub.disabled = !!state.busy;
    sub.addEventListener("click", function () { confirmSubmit(a); });
    acts.appendChild(sub); card.appendChild(acts);
  }

  function renderSubmitted(card, a) { card.appendChild(resultBlock(a, true)); }
  // 提交之后（今天的题和过往记录共用）：分数、反馈、评语、我的答案、判分标准
  function resultBlock(a, live) {
    var box = el("div", "result-box");
    if (a.status === "graded") {
      var r = el("div", "result");
      var num = el("span", "score-big", String(a.score)); num.setAttribute("aria-label", T().score + " " + a.score + " " + T().scoreOf);
      r.appendChild(el("span", "score-of", T().score)); r.appendChild(num); r.appendChild(el("span", "score-of", T().scoreOf));
      box.appendChild(r);
      if (a.feedback) { box.appendChild(el("p", "fb-label", T().feedback)); box.appendChild(el("p", "fb", a.feedback)); }
      if (a.comment) { box.appendChild(el("p", "fb-label", T().comment)); box.appendChild(el("p", "fb", a.comment)); }
    } else {
      var w = el("p", "state-text", live && state.pollSince && Date.now() - state.pollSince > POLL_MAX_MS ? T().waitingLong : T().waiting); w.id = "waiting"; w.setAttribute("role", "status");
      box.appendChild(w);
    }
    if (a.tags && a.tags.length) { box.appendChild(el("p", "fb-label", T().knowledge)); var ul = el("ul", "q-meta"); a.tags.forEach(function (t) { ul.appendChild(chip(t, "ok")); }); box.appendChild(ul); }
    box.appendChild(el("p", "fb-label", T().yourAnswer));
    if (a.answerText) box.appendChild(el("p", "mine-ans", a.answerText));
    var links = el("ul", "links");
    if (a.answerFile) { var li = el("li"); var l1 = el("a", "", T().yourFile); l1.href = a.answerFile.url; l1.target = "_blank"; l1.rel = "noopener noreferrer"; li.appendChild(l1); links.appendChild(li); }
    if (a.rubric) { var li2 = el("li"); var l2 = el("a", "", T().rubric); l2.href = a.rubric.url; l2.target = "_blank"; l2.rel = "noopener noreferrer"; li2.appendChild(l2); links.appendChild(li2); }
    if (links.children.length) box.appendChild(links);
    return box;
  }

  /* ---------- 动作 ---------- */
  function setMsg(text) { state.msg = text || ""; var m = $("msg"); if (m) { m.textContent = state.msg; m.hidden = !state.msg; } }
  function scheduleSave(a) {
    state.saveState = "saving"; var s = $("save-state"); if (s) s.textContent = T().saving;
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(function () { saveNow(a); }, 800);
  }
  function saveNow(a) {
    clearTimeout(state.saveTimer); state.saveTimer = null;
    return request("PUT", "/api/student/daily/" + a.id + "/answer", { text: a.answerText }).then(function () { state.saveState = "saved"; }, function () { state.saveState = "fail"; }).then(function () { var s = $("save-state"); if (s) s.textContent = state.saveState === "saved" ? T().saved : T().saveFail; });
  }
  function replaceCurrent(assignment) { state.data.current = assignment; renderToday(); startPollIfNeeded(); }
  function uploadFile(a, file) {
    state.busy = "upload"; setMsg("");
    var p = state.saveTimer ? saveNow(a) : Promise.resolve();
    p.then(function () { return request("POST", "/api/student/daily/" + a.id + "/answer-file", undefined, file, { "Content-Type": "application/pdf", "X-File-Name": encodeURIComponent(file.name) }); })
      .then(function (d) { state.busy = false; replaceCurrent(d.assignment); }, function (e) { state.busy = false; renderToday(); setMsg(errText(e)); });
    renderToday();
  }
  function removeFile(a) {
    state.busy = "remove";
    request("DELETE", "/api/student/daily/" + a.id + "/answer-file").then(function (d) { state.busy = false; replaceCurrent(d.assignment); }, function (e) { state.busy = false; renderToday(); setMsg(errText(e)); });
  }
  function confirmSubmit(a) {
    var dlg = $("confirm-dialog");
    $("confirm-message").textContent = T().confirmSubmit;
    $("confirm-cancel").onclick = function () { dlg.close(); };
    $("confirm-ok").onclick = function () { dlg.close(); doSubmit(a); };
    dlg.showModal();
  }
  function doSubmit(a) {
    state.busy = "submit"; setMsg(""); renderToday();
    clearTimeout(state.saveTimer);
    request("POST", "/api/student/daily/" + a.id + "/submit", { text: a.answerText }).then(function (d) {
      state.busy = false; state.pollSince = Date.now(); replaceCurrent(d.assignment); reloadHistory();
    }, function (e) { state.busy = false; renderToday(); setMsg(errText(e)); });
  }

  /* ---------- 等评分：每几秒问一次 ---------- */
  function startPollIfNeeded() {
    var a = state.data && state.data.current;
    clearInterval(state.poll); state.poll = null;
    if (!a || a.status !== "submitted") return;
    if (!state.pollSince) state.pollSince = Date.now();
    state.poll = setInterval(function () {
      if (Date.now() - state.pollSince > POLL_MAX_MS) { clearInterval(state.poll); state.poll = null; renderToday(); return; }
      request("GET", "/api/student/daily/" + a.id).then(function (d) {
        if (d.assignment.status === "graded") { clearInterval(state.poll); state.poll = null; replaceCurrent(d.assignment); reloadHistory(); }
      }, function () { /* 下次再试 */ });
    }, POLL_MS);
  }

  /* ---------- 过往记录 ---------- */
  function reloadHistory() {
    return request("GET", "/api/student/daily").then(function (d) { state.data.history = d.history; state.data.week = d.week; renderHistory(); }, function () { /* 忽略 */ });
  }
  function renderHistory() {
    var d = state.data;
    var ul = $("hist"); clear(ul);
    if (!d) return;
    var wk = fill(T().week, { n: d.week.count }) + (d.week.average !== null ? fill(T().weekAvg, { avg: d.week.average }) : "");
    $("week").textContent = wk;
    $("hist-empty").hidden = d.history.length > 0;
    d.history.forEach(function (h) {
      var li = el("li");
      var det = el("details");
      det.open = !!state.expanded[h.id];
      var sum = el("summary");
      sum.appendChild(el("span", "h-day", fmtDay(h.day)));
      sum.appendChild(el("span", "h-title", h.title));
      sum.appendChild(el("span", "h-score" + (h.status === "graded" ? "" : " pending"), h.status === "graded" ? h.score + " " + T().scoreOf : T().unscored));
      det.appendChild(sum);
      var body = el("div", "detail");
      det.appendChild(body);
      function load() {
        request("GET", "/api/student/daily/" + h.id).then(function (r) {
          clear(body); body.appendChild(metaList(r.assignment, false)); body.appendChild(resultBlock(r.assignment, false));
        }, function (e) { clear(body); body.appendChild(el("p", "msg error", errText(e))); });
      }
      det.addEventListener("toggle", function () { state.expanded[h.id] = det.open; if (det.open && !body.firstChild) load(); });
      if (det.open) load();
      li.appendChild(det); ul.appendChild(li);
    });
  }

  /* ---------- 页面文字、加载 ---------- */
  function applyStatic() {
    var t = T();
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    document.title = t.title + " · FocusGo";
    $("title").textContent = t.title; $("lead").textContent = t.lead; $("back-link").textContent = t.back;
    $("recent-title").textContent = t.recent; $("hist-empty").textContent = t.histEmpty;
    $("confirm-cancel").textContent = t.cancel; $("confirm-ok").textContent = t.confirmOk;
    document.querySelectorAll(".lang-btn").forEach(function (b) { b.setAttribute("aria-pressed", b.getAttribute("data-lang") === state.lang ? "true" : "false"); });
    $("lang-group").setAttribute("aria-label", state.lang === "zh" ? "语言切换" : "Language");
    renderToday(); renderHistory();
  }
  function setLang(l) { state.lang = l; safeSet(STORAGE_KEY, l); applyStatic(); }
  function load() {
    return request("GET", "/api/student/daily").then(function (d) { state.data = d; applyStatic(); startPollIfNeeded(); }, function (e) {
      clear($("today")); var p = el("p", "msg error", errText(e)); $("today").appendChild(p);
    });
  }
  function init() {
    state.lang = resolveLang();
    document.querySelectorAll(".lang-btn").forEach(function (b) { b.addEventListener("click", function () { setLang(b.getAttribute("data-lang")); }); });
    applyStatic();
    load();
  }
  init();
})();
