/* 题库评分结果的显示（整块英文）：AI 评分试验页和“学生答题”里的 AI 自动评分共用。
   BankResult.render(host, result, { onPractice: function (question) {} })  —— 有 onPractice 才显示“Grade a student's answer”按钮 */
(function () {
  "use strict";
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function sec(title) { var s = el("div", "gt-sec"); s.appendChild(el("h3", "", title)); return s; }
  function table(heads, rows) {
    var t = el("table", "gt-table"), th = el("thead"), tr = el("tr");
    heads.forEach(function (c) { var h = el("th", "", c); h.scope = "col"; tr.appendChild(h); }); th.appendChild(tr); t.appendChild(th);
    var tb = el("tbody"); rows.forEach(function (r) { var row = el("tr"); r.forEach(function (c) { row.appendChild(el("td", "", String(c))); }); tb.appendChild(row); });
    t.appendChild(tb); var w = el("div", "gt-wrap"); w.appendChild(t); return w;
  }
  function qName(q) { return "#" + q.id + "  " + (q.year || "Year unknown") + " · " + (q.number ? "Q" + q.number : "Number unknown") + " · " + (q.type === "mcq" ? "Multiple choice" : "FRQ"); }
  function recommendations(recs, onPractice) {
    var s = sec("Recommended practice from this question bank");
    (recs || []).forEach(function (g) {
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
        if (onPractice) {
          var go = el("button", "btn primary", "Grade a student's answer to #" + q.id); go.type = "button";
          go.addEventListener("click", function () { onPractice(q); });
          act.appendChild(go);
        }
        li.appendChild(act); ul.appendChild(li);
      });
      box.appendChild(ul); s.appendChild(box);
    });
    return s;
  }
  function render(body, r, opts) {
    opts = opts || {};
    clear(body);
    body.setAttribute("lang", "en");
    var score = el("div", "gt-score", r.maxScore ? r.score + " / " + r.maxScore : String(r.score));
    score.setAttribute("aria-label", "Score " + r.score + (r.maxScore ? " out of " + r.maxScore : ""));
    body.appendChild(score);
    body.appendChild(el("p", "muted gt-note", r.noAnswer ? "No answer was submitted." : r.kind === "mcq" ? "Multiple choice: graded by the program against the answer key." : (r.official ? "Graded by the official scoring guideline." : "No official scoring guideline: for reference only (the AI graded by its own understanding of AP scoring).") + (r.maxScore ? "" : " Maximum score unknown.")));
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
    if (r.weakPoints && r.weakPoints.length) {
      var ul = el("ul", "gt-weak");
      r.weakPoints.forEach(function (w) { var li = el("li"); li.appendChild(el("div", "t", w.tag)); li.appendChild(el("div", "", w.reason)); ul.appendChild(li); });
      s3.appendChild(ul);
    } else s3.appendChild(el("p", "muted", "No obvious weak knowledge points."));
    body.appendChild(s3);
    if (r.weakPoints && r.weakPoints.length) body.appendChild(recommendations(r.recommendations, opts.onPractice));
    body.appendChild(el("p", "muted gt-note", opts.note || "AI grading is for reference only and may be wrong."));
  }
  window.BankResult = { render: render };
})();
