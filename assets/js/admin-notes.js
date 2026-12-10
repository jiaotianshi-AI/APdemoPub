/* 后台：意见与计划。所有文字都用 textContent 显示。 */
(function () {
  "use strict";
  var STATUS = [["new", "新"], ["planned", "计划中"], ["doing", "进行中"], ["done", "已完成"], ["wontdo", "不做"]];
  var ROLE = { admin: "管理员", supervisor: "督导者", student: "学生", support: "客服" };
  var DIR = { apdemo: "AP 自学", writing: "写作" };
  var PAGE = 50;

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function api(method, path, body) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        var err = new Error(data.message || "出错了，请稍后再试。");
        err.code = data.error;
        throw err;
      });
    }, function () { throw new Error("网络有问题，请稍后再试。"); });
  }

  var state = { status: "", notes: [], total: 0, counts: {}, tz: "America/Vancouver", loading: false, confirmId: null, open: {} };

  function fmtTime(iso) {
    try { return new Intl.DateTimeFormat("zh-CN", { timeZone: state.tz, dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)); } catch (e) { return iso; }
  }
  function setStatus(text, error) { var s = $("summary"); s.textContent = text || ""; s.className = "status" + (error ? " error" : ""); }

  // 当前筛选条件 → 查询字符串（列表和导出共用）
  function query() {
    var p = new URLSearchParams();
    if (state.status) p.set("status", state.status);
    if ($("account").value) p.set("account", $("account").value);
    if ($("q").value.trim()) p.set("q", $("q").value.trim());
    if ($("from").value) p.set("from", $("from").value);
    if ($("to").value) p.set("to", $("to").value);
    return p;
  }

  function drawTabs() {
    var host = $("status-tabs");
    clear(host);
    var all = Object.keys(state.counts).reduce(function (n, k) { return n + state.counts[k]; }, 0);
    [["", "全部", all]].concat(STATUS.map(function (s) { return [s[0], s[1], state.counts[s[0]] || 0]; })).forEach(function (t) {
      var b = el("button", "tab", t[1] + " " + t[2]);
      b.type = "button";
      b.setAttribute("data-status", t[0]);
      b.setAttribute("aria-pressed", state.status === t[0] ? "true" : "false");
      b.addEventListener("click", function () { state.status = t[0]; load(true); });
      host.appendChild(b);
    });
  }

  // 每条意见默认折叠，只显示意见内容（最多两行）；点开才看到账号、时间、状态、备注
  function card(n) {
    var li = el("li", "note-card");
    li.setAttribute("data-id", String(n.id));
    var open = !!state.open[n.id];
    var bodyId = "nc-body-" + n.id;
    var toggle = el("button", "nc-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.setAttribute("aria-controls", bodyId);
    toggle.appendChild(el("span", "nc-preview", n.text));
    var chev = el("span", "nc-chev");
    chev.setAttribute("aria-hidden", "true");
    toggle.appendChild(chev);
    li.appendChild(toggle);
    li.classList.toggle("is-open", open);

    var detail = el("div", "nc-body");
    detail.id = bodyId;
    detail.hidden = !open;
    li.appendChild(detail);
    toggle.addEventListener("click", function () {
      var now = detail.hidden;
      detail.hidden = !now;
      state.open[n.id] = now;
      toggle.setAttribute("aria-expanded", now ? "true" : "false");
      li.classList.toggle("is-open", now);
    });

    var head = el("div", "nc-head");
    var who = el("span", "nc-who", n.username + (n.accountDeleted ? "（账号已删除）" : ""));
    head.appendChild(who);
    head.appendChild(el("span", "nc-role", ROLE[n.role] || n.role));
    if (n.direction && DIR[n.direction]) head.appendChild(el("span", "nc-role", DIR[n.direction]));
    detail.appendChild(head);
    var meta = el("div", "nc-meta");
    meta.appendChild(el("span", "", fmtTime(n.createdAt)));
    if (n.source) meta.appendChild(el("span", "", "来自 " + n.source));
    meta.appendChild(el("span", "", "#" + n.id));
    detail.appendChild(meta);
    var textP = el("p", "nc-text", n.text);
    detail.appendChild(textP);
    // 修改意见内容：点“编辑内容”后原文变成输入框，保存或取消后恢复
    var editBox = el("div", "nc-edit");
    editBox.hidden = true;
    var tl = el("label", "nc-label", "意见内容");
    var tarea = el("textarea", "nc-edit-input nc-edit-text");
    tarea.rows = 5;
    tarea.maxLength = 2000;
    tl.appendChild(tarea);
    editBox.appendChild(tl);
    var erow = el("div", "nc-actions");
    var esave = el("button", "btn small primary", "保存内容");
    esave.type = "button";
    var ecancel = el("button", "btn small", "取消");
    ecancel.type = "button";
    var emsg = el("span", "nc-emsg");
    emsg.setAttribute("role", "status");
    erow.appendChild(esave); erow.appendChild(ecancel); erow.appendChild(emsg);
    editBox.appendChild(erow);
    detail.appendChild(editBox);

    var ctl = el("div", "nc-ctl");
    var sl = el("label", "nc-label", "状态");
    var sel = el("select", "nc-status");
    sel.setAttribute("aria-label", "状态：" + n.text.slice(0, 20));
    STATUS.forEach(function (s) { var o = el("option", "", s[1]); o.value = s[0]; if (s[0] === n.status) o.selected = true; sel.appendChild(o); });
    sl.appendChild(sel);
    ctl.appendChild(sl);
    detail.appendChild(ctl);

    var rl = el("label", "nc-label nc-reply-label", "备注（提意见的人能看到）");
    var ta = el("textarea", "nc-reply");
    ta.rows = 2;
    ta.maxLength = 1000;
    ta.value = n.adminReply;
    rl.appendChild(ta);
    detail.appendChild(rl);
    var row = el("div", "nc-actions");
    var save = el("button", "btn small", "保存");
    save.type = "button";
    save.setAttribute("aria-label", "保存状态和备注：" + n.text.slice(0, 20));
    var msg = el("span", "nc-msg");
    msg.setAttribute("role", "status");
    var edit = el("button", "btn small nc-edit-btn", "编辑内容");
    edit.type = "button";
    edit.setAttribute("aria-label", "编辑内容：" + n.text.slice(0, 20));
    var del = el("button", "btn danger small", "删除");
    del.type = "button";
    del.setAttribute("aria-label", "删除：" + n.text.slice(0, 20));
    row.appendChild(save); row.appendChild(edit); row.appendChild(del); row.appendChild(msg);
    detail.appendChild(row);

    function patch(data) {
      save.disabled = true; msg.textContent = "";
      return api("PATCH", "/api/admin/notes/" + n.id, data).then(function (d) {
        Object.assign(n, { status: d.note.status, adminReply: d.note.adminReply });
        msg.textContent = "已保存";
        refreshCounts();
      }).catch(function (e) { msg.textContent = e.message; })
        .then(function () { save.disabled = false; });
    }
    save.addEventListener("click", function () { patch({ status: sel.value, adminReply: ta.value }); });
    sel.addEventListener("change", function () { patch({ status: sel.value }); }); // 改状态立即保存
    del.addEventListener("click", function () { askDelete(n); });
    function showEdit(on) {
      editBox.hidden = !on; textP.hidden = on; edit.disabled = on;
      if (on) { tarea.value = n.text; emsg.textContent = ""; tarea.focus(); } else edit.focus();
    }
    edit.addEventListener("click", function () { showEdit(true); });
    ecancel.addEventListener("click", function () { showEdit(false); });
    esave.addEventListener("click", function () {
      esave.disabled = true; emsg.textContent = "";
      api("PATCH", "/api/admin/notes/" + n.id, { text: tarea.value }).then(function (d) {
        n.text = d.note.text;
        textP.textContent = n.text;
        li.querySelector(".nc-preview").textContent = n.text;
        showEdit(false);
        msg.textContent = "内容已保存";
      }).catch(function (e) { emsg.textContent = e.message; })
        .then(function () { esave.disabled = false; });
    });
    return li;
  }

  function drawList() {
    var ul = $("list");
    clear(ul);
    state.notes.forEach(function (n) { ul.appendChild(card(n)); });
    $("more-btn").hidden = state.notes.length >= state.total;
    setStatus(state.total ? "共 " + state.total + " 条，已显示 " + state.notes.length + " 条。" : "没有符合条件的记录。");
    drawTabs();
  }

  function refreshCounts() {
    api("GET", "/api/admin/notes?limit=1").then(function (d) { state.counts = d.counts; drawTabs(); }).catch(function () { /* 忽略 */ });
  }

  function load(reset) {
    if (state.loading) return;
    state.loading = true;
    var p = query();
    p.set("limit", String(PAGE));
    p.set("offset", reset ? "0" : String(state.notes.length));
    api("GET", "/api/admin/notes?" + p.toString()).then(function (d) {
      state.tz = d.timezone || state.tz;
      state.total = d.total;
      state.counts = d.counts;
      state.notes = reset ? d.notes : state.notes.concat(d.notes);
      drawList();
    }).catch(function (e) { setStatus(e.message, true); })
      .then(function () { state.loading = false; });
  }

  /* ---------- 删除 ---------- */
  function askDelete(n) {
    state.confirmId = n.id;
    $("confirm-message").textContent = "删除 " + n.username + " 的这条意见？删除后不能恢复。";
    var d = $("confirm-dialog");
    if (d.showModal) d.showModal(); else d.setAttribute("open", "");
  }
  function closeConfirm() { var d = $("confirm-dialog"); if (d.close) d.close(); else d.removeAttribute("open"); }
  $("confirm-cancel").addEventListener("click", closeConfirm);
  $("confirm-ok").addEventListener("click", function () {
    var id = state.confirmId;
    closeConfirm();
    api("DELETE", "/api/admin/notes/" + id).then(function () { load(true); loadAccounts(); }).catch(function (e) { setStatus(e.message, true); });
  });

  /* ---------- 导出 ---------- */
  $("export-btn").addEventListener("click", function () {
    var from = $("from").value, to = $("to").value;
    if (from && to && from > to) { setStatus("开始日期不能晚于结束日期。", true); return; }
    window.location.href = "/api/admin/notes/export?" + query().toString(); // 浏览器直接下载（登录状态由 cookie 带上）
  });

  /* ---------- 账号下拉选单：列出提过意见的账号 ---------- */
  function loadAccounts() {
    return api("GET", "/api/admin/notes/accounts").then(function (d) {
      var sel = $("account"), cur = sel.value;
      clear(sel);
      var all = el("option", "", "全部账号");
      all.value = "";
      sel.appendChild(all);
      d.accounts.forEach(function (a) { var o = el("option", "", a.username + "（" + a.count + "）"); o.value = a.username; sel.appendChild(o); });
      sel.value = d.accounts.some(function (a) { return a.username === cur; }) ? cur : "";
      if (sel.value !== cur) load(true); // 选中的账号已经没有意见了（被删光）：回到“全部账号”
    }).catch(function () { /* 下拉选单加载失败不影响列表 */ });
  }

  /* ---------- 筛选 ---------- */
  // 折叠时只有“按账号筛选”和“更多筛选”按钮并排；点“更多筛选”才展开关键词、角色、日期和导出。
  // 展开区里有条件时，按钮上显示条数，免得折叠后忘了还有筛选在生效
  function moreCount() { return ["q", "from", "to"].filter(function (id) { return !!$(id).value; }).length; }
  function updateMoreBadge() {
    var n = moreCount();
    $("more-n").hidden = n === 0;
    $("more-num").textContent = String(n); // 数字给眼睛看；读屏软件读“更多筛选 n 项已选”，名称包含可见文字
  }
  $("filter-toggle").addEventListener("click", function () {
    var open = $("more-panel").hidden;
    $("more-panel").hidden = !open;
    $("filter-toggle").setAttribute("aria-expanded", open ? "true" : "false");
    $("filter-toggle").classList.toggle("on", open);
  });
  var timer = null;
  function onFilter() { updateMoreBadge(); clearTimeout(timer); timer = setTimeout(function () { load(true); }, 250); }
  $("q").addEventListener("input", onFilter);
  ["account", "from", "to"].forEach(function (id) { $(id).addEventListener("change", onFilter); });
  $("filters").addEventListener("submit", function (e) { e.preventDefault(); load(true); });
  $("clear-btn").addEventListener("click", function () {
    ["account", "q", "from", "to"].forEach(function (id) { $(id).value = ""; });
    updateMoreBadge();
    load(true);
  });
  $("more-btn").addEventListener("click", function () { load(false); });

  api("GET", "/api/me").then(function (me) { $("whoami").textContent = "当前管理员：" + me.username + "（" + me.tzLabel.zh.replace("，", "，时区：") + "）"; }).catch(function () { /* 忽略 */ });
  load(true);
  loadAccounts();
})();
