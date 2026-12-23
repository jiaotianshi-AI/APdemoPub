/* 家长/老师端：AI 评分试验（题库里选题 → 考生回答 → AI 评分与薄弱知识点）。结果不保存。 */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function setMsg(id, text, ok) { var n = $(id); n.textContent = text || ""; n.className = "status" + (text && !ok ? " error" : ""); }
  var PAGE = 30;
  var state = { banks: [], questions: [], total: 0, picked: null };

  function api(method, url, body, raw) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (raw) { opts.headers["Content-Type"] = "application/pdf"; opts.body = raw; }
    else if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (r) {
      if (r.status === 401) { window.location.href = "/login"; return new Promise(function () {}); }
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) { var e = new Error(d.message || "出错了，请稍后再试。"); e.code = d.code; throw e; }
        return d;
      });
    });
  }

  function typeName(t) { return t === "mcq" ? "选择题" : "FRQ"; }
  function fileLink(id, text) { var a = el("a", "btn", text); a.href = "/api/supervisor/bank/files/" + id; a.target = "_blank"; a.rel = "noopener noreferrer"; return a; }
  function curBank() { var id = Number($("f-bank").value); return state.banks.filter(function (b) { return b.id === id; })[0]; }

  /* ---------- 题库与题目 ---------- */
  function loadBanks() {
    return api("GET", "/api/supervisor/bank/banks").then(function (d) {
      state.banks = d.banks;
      var sel = $("f-bank"); clear(sel);
      d.banks.forEach(function (b) { var o = el("option", "", b.name + "（" + b.count + " 道题）"); o.value = String(b.id); sel.appendChild(o); });
      if (!d.banks.length) { setMsg("q-summary", "还没有题库，请联系管理员先导入题目。"); return; }
      drawTags();
      return loadQuestions(true);
    }).catch(function (e) { setMsg("q-summary", e.message); });
  }
  function drawTags() {
    var b = curBank(), sel = $("f-tag"); clear(sel);
    var a = el("option", "", "全部"); a.value = ""; sel.appendChild(a);
    (b ? b.tags : []).forEach(function (t) { var o = el("option", "", t); o.value = t; sel.appendChild(o); });
  }
  function query() {
    var p = new URLSearchParams();
    [["year", "f-year"], ["type", "f-type"], ["tag", "f-tag"]].forEach(function (x) { var v = $(x[1]).value; if (v) p.set(x[0], v); });
    return p;
  }
  function loadQuestions(reset) {
    var b = curBank(); if (!b) return Promise.resolve();
    var p = query(); p.set("limit", String(PAGE)); p.set("offset", reset ? "0" : String(state.questions.length));
    return api("GET", "/api/supervisor/bank/banks/" + b.id + "/questions?" + p.toString()).then(function (d) {
      state.total = d.total; state.questions = reset ? d.questions : state.questions.concat(d.questions);
      var ys = $("f-year"), cur = ys.value; clear(ys); var a = el("option", "", "全部"); a.value = ""; ys.appendChild(a);
      d.years.forEach(function (y) { var o = el("option", "", String(y)); o.value = String(y); ys.appendChild(o); }); ys.value = cur;
      drawQuestions();
    }).catch(function (e) { setMsg("q-summary", e.message); });
  }
  function drawQuestions() {
    var ul = $("q-list"); clear(ul);
    state.questions.forEach(function (q) {
      var li = el("li", "gt-q" + (state.picked && state.picked.id === q.id ? " is-picked" : ""));
      var head = el("div", "gt-q-head");
      head.appendChild(el("span", "gt-q-main", "#" + q.id + "　" + (q.year || "年度未知") + " · " + (q.number ? "第 " + q.number + " 题" : "题号未知") + " · " + typeName(q.type)));
      if (q.partCount > 1) head.appendChild(el("span", "gt-chip", q.partCount + " 个小问"));
      if (q.type === "frq") {
        head.appendChild(el("span", "gt-chip " + (q.hasRubric ? "ok" : "warn"), q.hasRubric ? "有评分标准" : "无评分标准"));
        if (q.maxScore) head.appendChild(el("span", "gt-chip", "满分 " + q.maxScore));
      } else head.appendChild(el("span", "gt-chip " + (q.answersKnown ? "ok" : "warn"), q.answersKnown ? "有标准答案" : "答案不全"));
      li.appendChild(head);
      var tags = el("div", "gt-tags"); q.tags.forEach(function (t) { tags.appendChild(el("span", "gt-tag", t)); }); li.appendChild(tags);
      var act = el("div", "gt-actions");
      q.questionFileIds.forEach(function (id, i) { act.appendChild(fileLink(id, "看题目 PDF" + (i ? " " + (i + 1) : ""))); });
      q.rubricFileIds.forEach(function (id, i) { act.appendChild(fileLink(id, "看评分标准" + (i ? " " + (i + 1) : ""))); });
      var pick = el("button", "btn primary", (state.picked && state.picked.id === q.id ? "已选中 #" : "选择 #") + q.id); pick.type = "button";
      pick.addEventListener("click", function () { choose(q); });
      act.appendChild(pick); li.appendChild(act);
      ul.appendChild(li);
    });
    $("q-more").hidden = state.questions.length >= state.total;
    setMsg("q-summary", state.total ? "共 " + state.total + " 道题，已显示 " + state.questions.length + " 道。" : "没有符合条件的题目。", true);
  }

  /* ---------- 回答 ---------- */
  function choose(q) {
    state.picked = q;
    drawQuestions();
    $("step2").hidden = false; $("result").hidden = true;
    var box = $("picked"); clear(box);
    box.appendChild(el("strong", "", "#" + q.id + "　" + (q.year || "") + " 第 " + (q.number || "?") + " 题（" + typeName(q.type) + "）"));
    box.appendChild(el("p", "muted", q.type === "frq" ? (q.hasRubric ? "会按这道题的官方评分标准打分。" : "这道题没有官方评分标准，AI 会按自己对 AP 评分方式的理解打分，仅供参考。") : "选择题由程序按标准答案判对错，AI 负责分析薄弱知识点。"));
    var mcq = q.type === "mcq";
    $("mode-box").hidden = mcq; $("pdf-box").hidden = true; $("text-box").hidden = false;
    document.querySelector('input[name="mode"][value="text"]').checked = true;
    $("a-text-label").textContent = mcq ? "考生选的选项" : "考生的回答";
    $("a-text").rows = mcq ? 2 : 9;
    $("a-text").value = "";
    $("a-text-hint").textContent = mcq ? (q.partCount > 1 ? "这道题有 " + q.partCount + " 个小问，请按顺序填 " + q.partCount + " 个选项，例如 C,A,D。" : "填 A–E 中的一个。") : "把考生的答案原文粘贴进来（最多 20000 字）。";
    setMsg("msg", "");
    $("step2").scrollIntoView({ block: "start" });
  }
  Array.prototype.forEach.call(document.querySelectorAll('input[name="mode"]'), function (r) {
    r.addEventListener("change", function () { var pdf = document.querySelector('input[name="mode"]:checked').value === "pdf"; $("text-box").hidden = pdf; $("pdf-box").hidden = !pdf; });
  });

  $("answer-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var q = state.picked; if (!q) return;
    var pdfMode = q.type === "frq" && document.querySelector('input[name="mode"]:checked').value === "pdf";
    var url = "/api/supervisor/bank/grade-test?question=" + q.id, req;
    if (pdfMode) {
      var f = $("a-pdf").files[0];
      if (!f) return setMsg("msg", "请选择考生回答的 PDF 文件。");
      req = api("POST", url, null, f);
    } else {
      var text = $("a-text").value.trim();
      if (!text) return setMsg("msg", q.type === "mcq" ? "请输入考生选的选项。" : "请输入考生的回答，或改为上传 PDF。");
      req = api("POST", url, { text: text });
    }
    $("go").disabled = true; setMsg("msg", "AI 正在评分，通常需要 10–30 秒…", true);
    req.then(function (d) { setMsg("msg", ""); showResult(d.result); })
      .catch(function (err) { setMsg("msg", err.message); })
      .then(function () { $("go").disabled = false; });
  });

  /* ---------- 结果（整块用英文显示） ---------- */
  function sec(title) { var s = el("div", "gt-sec"); s.appendChild(el("h3", "", title)); return s; }
  function table(heads, rows) {
    var t = el("table", "gt-table"), th = el("thead"), tr = el("tr");
    heads.forEach(function (c) { var h = el("th", "", c); h.scope = "col"; tr.appendChild(h); }); th.appendChild(tr); t.appendChild(th);
    var tb = el("tbody"); rows.forEach(function (r) { var row = el("tr"); r.forEach(function (c) { row.appendChild(el("td", "", String(c))); }); tb.appendChild(row); });
    t.appendChild(tb); var w = el("div", "gt-wrap"); w.appendChild(t); return w;
  }
  function qName(q) { return "#" + q.id + "  " + (q.year || "Year unknown") + " · " + (q.number ? "Q" + q.number : "Number unknown") + " · " + (q.type === "mcq" ? "Multiple choice" : "FRQ"); }
  function showResult(r) {
    var body = $("result-body"); clear(body);
    body.setAttribute("lang", "en");
    $("result").hidden = false;
    var score = el("div", "gt-score", r.maxScore ? r.score + " / " + r.maxScore : String(r.score));
    score.setAttribute("aria-label", "Score " + r.score + (r.maxScore ? " out of " + r.maxScore : ""));
    body.appendChild(score);
    body.appendChild(el("p", "muted gt-note", r.kind === "mcq" ? "Multiple choice: graded by the program against the answer key." : (r.official ? "Graded by the official scoring guideline." : "No official scoring guideline: for reference only (the AI graded by its own understanding of AP scoring).") + (r.maxScore ? "" : " Maximum score unknown.")));
    if (r.feedback) { var s0 = sec("Overall feedback"); s0.appendChild(el("p", "", r.feedback)); body.appendChild(s0); }
    if (r.parts && r.parts.length) {
      var s1 = sec("Each sub-question");
      s1.appendChild(table(["Sub-question", "Student's choice", "Correct answer", "Result"], r.parts.map(function (p) { return [p.part, p.given, p.correct, p.right ? "Correct" : "Wrong"]; })));
      body.appendChild(s1);
    }
    if (r.criteria && r.criteria.length) {
      var s2 = sec("Scoring points");
      s2.appendChild(table(["Scoring point", "Earned", "Comment"], r.criteria.map(function (c) { return [c.point, c.earned + " / " + c.max, c.comment]; })));
      body.appendChild(s2);
    }
    var s3 = sec("Weak knowledge points and reasons");
    if (r.weakPoints.length) {
      var ul = el("ul", "gt-weak");
      r.weakPoints.forEach(function (w) { var li = el("li"); li.appendChild(el("div", "t", w.tag)); li.appendChild(el("div", "", w.reason)); ul.appendChild(li); });
      s3.appendChild(ul);
    } else s3.appendChild(el("p", "muted", "No obvious weak knowledge points."));
    body.appendChild(s3);
    if (r.weakPoints.length) body.appendChild(recommendations(r.recommendations || []));
    body.appendChild(el("p", "muted gt-note", "AI grading is for reference only and may be wrong. This result was not saved."));
    $("result").scrollIntoView({ block: "start" });
  }
  function recommendations(recs) {
    var s = sec("Recommended practice from this question bank");
    recs.forEach(function (g) {
      var box = el("div", "gt-rec");
      box.appendChild(el("h4", "", g.tag));
      if (!g.questions.length) { box.appendChild(el("p", "muted", "No other question in this bank covers this knowledge point or its unit.")); s.appendChild(box); return; }
      var ul = el("ul", "gt-list");
      g.questions.forEach(function (q) {
        var li = el("li", "gt-q");
        var head = el("div", "gt-q-head");
        head.appendChild(el("span", "gt-q-main", qName(q)));
        if (q.partCount > 1) head.appendChild(el("span", "gt-chip", q.partCount + " sub-questions"));
        head.appendChild(el("span", "gt-chip " + (q.match === "tag" ? "ok" : "warn"), q.match === "tag" ? "Same knowledge point" : "Related (same unit)"));
        li.appendChild(head);
        var tags = el("div", "gt-tags"); q.tags.forEach(function (t) { tags.appendChild(el("span", "gt-tag", t)); }); li.appendChild(tags);
        var act = el("div", "gt-actions");
        q.questionFileIds.forEach(function (id, i) { var a = el("a", "btn", "View question PDF" + (i ? " " + (i + 1) : "")); a.href = "/api/supervisor/bank/files/" + id; a.target = "_blank"; a.rel = "noopener noreferrer"; act.appendChild(a); });
        var go = el("button", "btn primary", "Grade a student's answer to #" + q.id); go.type = "button";
        go.addEventListener("click", function () { choose(q); });
        act.appendChild(go); li.appendChild(act); ul.appendChild(li);
      });
      box.appendChild(ul); s.appendChild(box);
    });
    return s;
  }

  /* ---------- 事件 ---------- */
  $("f-bank").addEventListener("change", function () { state.picked = null; $("step2").hidden = true; $("result").hidden = true; $("f-year").value = ""; $("f-type").value = ""; drawTags(); loadQuestions(true); });
  ["f-year", "f-type", "f-tag"].forEach(function (id) { $(id).addEventListener("change", function () { loadQuestions(true); }); });
  $("filters").addEventListener("submit", function (e) { e.preventDefault(); });
  $("q-more").addEventListener("click", function () { loadQuestions(false); });
  api("GET", "/api/me").then(function (me) { $("whoami").textContent = "当前账号：" + me.username; }).catch(function () { /* 忽略 */ });
  loadBanks();
})();
