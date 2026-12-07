/* 督导者页：AP 学生的“学习分析”——按知识点的掌握热力图、重点知识点、AI 分析报告。
   所有来自服务器的文字都用 textContent 显示。supervisor.js 选中学生时发出 sv:student，每日一题有变化时发出 sv:daily-count。 */
(function () {
  "use strict";

  var LEVEL = { weak: "弱", mid: "中", good: "强", few: "数据少", none: "未做过" };
  var UNIT_LEVEL = { weak: "偏弱", mid: "一般", good: "不错", few: "数据少" };
  var state = { id: null, data: null, sel: null, busy: false };

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function msg(id, text, kind) { var m = $(id); m.textContent = text || ""; m.className = "msg" + (kind ? " " + kind : ""); m.hidden = !text; }
  function key(t) { return String(t).trim().toLowerCase(); }

  function request(method, path, body) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        var err = new Error(data.message || "出错了，请稍后再试。"); err.code = data.error; throw err;
      });
    }, function () { throw new Error("网络有问题，请稍后再试。"); });
  }

  /* ---------- 加载 ---------- */
  function load(id) {
    state.id = id;
    return request("GET", "/api/supervisor/daily/students/" + id + "/analysis").then(function (data) {
      if (id !== state.id) return;
      apply(data);
    }, function (e) { if (id === state.id) { $("d-analysis-sum").textContent = ""; msg("d-focus-msg", e.message, "error"); } });
  }
  function apply(data) {
    state.data = data;
    state.sel = new Set(data.focus.map(key));
    var has = data.graded > 0 || data.knownTags.length > 0;
    $("d-analysis-empty").hidden = data.graded > 0;
    $("d-analysis-body").hidden = !has;
    var sum = $("d-analysis-sum"); clear(sum);
    if (data.graded > 0) sum.appendChild(el("span", "", "已评分 " + data.graded + " 题 · 平均 " + data.average));
    if (data.focus.length) sum.appendChild(el("span", "", "重点 " + data.focus.length + " 个"));
    renderHeat(); renderFocusCount(); renderReport();
  }

  /* ---------- 热力图 ---------- */
  function unitName(u) { return u === null ? "未分单元" : "Unit " + u; }
  function cell(tag, level, meta) {
    var b = el("button", "heat-cell level-" + level);
    b.type = "button"; b.setAttribute("data-key", key(tag));
    b.appendChild(el("span", "heat-tag", tag));
    b.appendChild(el("span", "heat-meta", meta));
    b.addEventListener("click", function () { toggle(key(tag)); });
    return b;
  }
  function renderHeat() {
    var host = $("d-heat"); clear(host);
    var d = state.data, seen = new Set();
    d.units.forEach(function (u) {
      var row = el("div", "heat-unit");
      var head = el("div", "heat-unit-head");
      head.appendChild(el("strong", "", unitName(u.unit)));
      head.appendChild(el("span", "muted", "平均 " + u.average + " · " + u.count + " 题 · " + UNIT_LEVEL[u.level]));
      row.appendChild(head);
      var cells = el("div", "heat-cells");
      if (!u.tags.length) cells.appendChild(el("span", "muted", "这些题没有填知识点标签"));
      u.tags.forEach(function (t) { seen.add(key(t.tag)); cells.appendChild(cell(t.tag, t.level, t.average + " 分 · " + t.count + " 次 · " + LEVEL[t.level])); });
      row.appendChild(cells); host.appendChild(row);
    });
    var rest = d.knownTags.filter(function (t) { return !seen.has(key(t)); });
    if (rest.length) {
      var row2 = el("div", "heat-unit");
      var h2 = el("div", "heat-unit-head"); h2.appendChild(el("strong", "", "还没做过的知识点")); row2.appendChild(h2);
      var c2 = el("div", "heat-cells");
      rest.forEach(function (t) { c2.appendChild(cell(t, "none", LEVEL.none)); });
      row2.appendChild(c2); host.appendChild(row2);
    }
    syncCells();
  }
  function syncCells() {
    Array.prototype.forEach.call($("d-heat").querySelectorAll(".heat-cell"), function (b) {
      var on = state.sel.has(b.getAttribute("data-key"));
      b.setAttribute("aria-pressed", on ? "true" : "false");
      b.classList.toggle("is-focus", on);
    });
  }
  function toggle(k) {
    if (state.sel.has(k)) state.sel.delete(k);
    else if (state.sel.size >= state.data.focusMax) { msg("d-focus-msg", "重点知识点最多 " + state.data.focusMax + " 个。", "error"); return; }
    else state.sel.add(k);
    msg("d-focus-msg", "");
    syncCells(); renderFocusCount();
  }
  function renderFocusCount() {
    var saved = state.data.focus.map(key).sort().join("|"), now = Array.from(state.sel).sort().join("|");
    $("d-focus-count").textContent = "已选 " + state.sel.size + " / " + state.data.focusMax + " 个重点知识点" + (saved === now ? "" : "（还没保存）");
    $("d-focus-save").disabled = saved === now;
  }
  function saveFocus() {
    var names = {}; state.data.knownTags.forEach(function (t) { names[key(t)] = t; });
    var tags = Array.from(state.sel).map(function (k) { return names[k] || k; });
    $("d-focus-save").disabled = true;
    request("PUT", "/api/supervisor/daily/students/" + state.id + "/focus", { tags: tags })
      .then(function (data) { apply(data); msg("d-focus-msg", "已保存。", "ok"); }, function (e) { msg("d-focus-msg", e.message, "error"); renderFocusCount(); });
  }

  /* ---------- AI 报告 ---------- */
  function fmtTime(iso) { var d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
  function renderReport() {
    var d = state.data, host = $("d-report"); clear(host);
    var btn = $("d-report-btn");
    btn.textContent = d.report ? "重新生成分析报告" : "生成分析报告";
    btn.disabled = state.busy || d.graded < d.minForReport || !d.aiConfigured;
    var hint = d.graded < d.minForReport ? "至少要有 " + d.minForReport + " 道已评分的题才能生成报告（现在 " + d.graded + " 道）。"
      : !d.aiConfigured ? "AI 还没有配置，请管理员在“AI 评分设置”里填写。" : "";
    if (!d.report) { if (hint) host.appendChild(el("p", "muted", hint)); else host.appendChild(el("p", "muted", "还没有报告。点下面的按钮，让 AI 根据孩子的作答情况做一份分析。")); return; }
    var c = d.report.content;
    if (d.reportStale) host.appendChild(el("p", "report-stale", "报告是根据 " + d.report.gradedCount + " 道题生成的，现在已有 " + d.graded + " 道，可以重新生成。"));
    host.appendChild(el("p", "report-summary", c.summary));
    if (c.strengths && c.strengths.length) {
      host.appendChild(el("h4", "report-h", "掌握得不错"));
      var ul = el("ul", "report-list"); c.strengths.forEach(function (s) { ul.appendChild(el("li", "", s)); }); host.appendChild(ul);
    }
    if (c.weaknesses && c.weaknesses.length) {
      host.appendChild(el("h4", "report-h", "需要加强"));
      var wl = el("ul", "report-weak");
      c.weaknesses.forEach(function (w) {
        var li = el("li", "");
        var top = el("div", "weak-top"); top.appendChild(el("strong", "", w.tag));
        var add = el("button", "btn small", state.sel.has(key(w.tag)) ? "已是重点" : "加入重点");
        add.type = "button"; add.setAttribute("aria-label", (state.sel.has(key(w.tag)) ? "已是重点：" : "加入重点：") + w.tag);
        add.disabled = state.sel.has(key(w.tag));
        add.addEventListener("click", function () { toggle(key(w.tag)); renderReport(); });
        top.appendChild(add); li.appendChild(top);
        if (w.reason) li.appendChild(el("p", "", w.reason));
        if (w.suggestion) li.appendChild(el("p", "muted", "建议：" + w.suggestion));
        wl.appendChild(li);
      });
      host.appendChild(wl);
    }
    if (c.nextSteps) { host.appendChild(el("h4", "report-h", "接下来")); host.appendChild(el("p", "", c.nextSteps)); }
    host.appendChild(el("p", "muted report-foot", "AI 生成于 " + fmtTime(d.report.createdAt) + (d.report.model ? " · " + d.report.model : "") + " · 仅供参考"));
  }
  function makeReport() {
    state.busy = true; renderReport(); msg("d-report-msg", "AI 分析中，可能要等一会儿……");
    var id = state.id;
    request("POST", "/api/supervisor/daily/students/" + id + "/report", {}).then(function (data) {
      state.busy = false;
      if (id !== state.id) return;
      var pending = state.sel; apply(data); state.sel = pending; syncCells(); renderFocusCount(); renderReport();
      msg("d-report-msg", "报告已生成。", "ok");
    }, function (e) { state.busy = false; if (id === state.id) { renderReport(); msg("d-report-msg", e.message, "error"); } });
  }

  function init() {
    $("d-focus-save").addEventListener("click", saveFocus);
    $("d-report-btn").addEventListener("click", makeReport);
    document.addEventListener("sv:student", function (e) {
      var s = e.detail.student, ap = !!s && s.direction === "apdemo";
      msg("d-focus-msg", ""); msg("d-report-msg", "");
      if (ap) load(s.id); else state.id = null;
    });
    document.addEventListener("sv:daily-count", function (e) { if (e.detail.id === state.id && !state.busy) load(state.id); });
  }
  init();
})();
