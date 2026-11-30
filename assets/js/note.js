/* 提建议（Note）页面：写意见（可以语音输入）、看自己提过的意见和管理员的回复。
   中英文切换；所有来自服务器的文字都用 textContent 显示，不拼接 HTML。 */
(function () {
  "use strict";

  var TEXT = {
    zh: {
      title: "提建议", back: "← 返回首页",
      lead: "写下你的意见或想法，管理员会看到。可以直接说话，点“说话”按钮。",
      leadAdmin: "写下意见、想法或后续要改的计划。可以直接说话，点“说话”按钮。",
      privacy: "请不要在这里写你的真实姓名、电话、住址等个人信息。",
      adminLink: "查看全部意见与计划", adminLinkNew: "（{n} 条新）",
      textLabel: "你的意见或想法", placeholder: "在这里写，或者点“说话”……",
      count: "{n} / {max}", send: "提交", sending: "提交中…",
      mic: "说话", micStop: "停止", micLang: "说话的语言",
      hintVoice: "也可以点手机键盘上的话筒按钮来说话。",
      hintNoVoice: "这个浏览器没有“说话”按钮，请点手机键盘上的话筒按钮来说话。",
      listening: "正在听……", liveLabel: "识别中：",
      sent: "已提交，谢谢你！", minePrefix: "我提过的意见", empty: "还没有提过意见。",
      replyLabel: "管理员回复", del: "删除", delConfirm: "删除这条意见？删除后不能恢复。", cancel: "取消",
      status: { new: "已提交", planned: "计划中", doing: "进行中", done: "已完成", wontdo: "暂不做" },
      errors: { EMPTY: "请先写点什么。", TOO_LONG: "太长了，最多 {max} 个字。", TOO_MANY_NOTES: "今天提交得有点多了，请明天再来。", NETWORK: "网络有问题，请稍后再试。", DEFAULT: "出错了，请稍后再试。" },
      micErrors: { denied: "没有麦克风权限。请在浏览器设置里允许使用麦克风，或者点手机键盘上的话筒按钮。", network: "说话功能需要联网，请检查网络，或者点手机键盘上的话筒按钮。", nomic: "没有找到麦克风。", other: "说话功能出错了，请点手机键盘上的话筒按钮试试。" }
    },
    en: {
      title: "Feedback", back: "← Back to home",
      lead: "Write your ideas or suggestions — the admin will read them. You can also speak: tap the Speak button.",
      leadAdmin: "Write feedback, ideas, or plans for what to change next. You can also speak: tap the Speak button.",
      privacy: "Please do not write your real name, phone number or address here.",
      adminLink: "View all feedback and plans", adminLinkNew: " ({n} new)",
      textLabel: "Your feedback or idea", placeholder: "Write here, or tap Speak…",
      count: "{n} / {max}", send: "Send", sending: "Sending…",
      mic: "Speak", micStop: "Stop", micLang: "Language to speak",
      hintVoice: "You can also tap the microphone button on your phone keyboard to speak.",
      hintNoVoice: "This browser has no Speak button. Tap the microphone button on your phone keyboard to speak.",
      listening: "Listening…", liveLabel: "Hearing: ",
      sent: "Sent. Thank you!", minePrefix: "My feedback", empty: "You have not sent any feedback yet.",
      replyLabel: "Reply from the admin", del: "Delete", delConfirm: "Delete this feedback? This cannot be undone.", cancel: "Cancel",
      status: { new: "Sent", planned: "Planned", doing: "In progress", done: "Done", wontdo: "Not planned" },
      errors: { EMPTY: "Please write something first.", TOO_LONG: "Too long. The limit is {max} characters.", TOO_MANY_NOTES: "You have sent a lot today. Please come back tomorrow.", NETWORK: "Network problem. Please try again.", DEFAULT: "Something went wrong. Please try again." },
      micErrors: { denied: "No microphone permission. Please allow the microphone in your browser settings, or use the microphone button on your keyboard.", network: "Speaking needs an internet connection. Please check it, or use the microphone button on your keyboard.", nomic: "No microphone was found.", other: "Speaking did not work. Please try the microphone button on your keyboard." }
    }
  };
  var STORAGE_KEY = "ap_lang"; // 和学生首页共用，切换一次，各页都记得
  var MAX = 2000;

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function fill(s, vars) { return String(s).replace(/\{(\w+)\}/g, function (m, k) { return vars && vars[k] !== undefined ? vars[k] : m; }); }
  function safeGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* 存储不可用时忽略 */ } }
  function safeDel(k) { try { window.localStorage.removeItem(k); } catch (e) { /* 忽略 */ } }

  var state = { lang: "zh", me: null, notes: [], sending: false, rec: null, listening: false, base: "", finalText: "" };
  function T() { return TEXT[state.lang]; }

  function request(method, path, body) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        var err = new Error(data.error || "DEFAULT");
        err.code = data.error || "DEFAULT";
        throw err;
      });
    }, function () { var e = new Error("NETWORK"); e.code = "NETWORK"; throw e; });
  }
  function errText(e) { var m = T().errors[e.code] || T().errors.DEFAULT; return fill(m, { max: MAX }); }

  function resolveLang(me) {
    var url = null;
    try { url = new URLSearchParams(window.location.search).get("lang"); } catch (e) { /* ignore */ }
    if (url === "zh" || url === "en") return url;
    var stored = safeGet(STORAGE_KEY);
    if (stored === "zh" || stored === "en") return stored;
    if (me && me.type !== "student") return "zh"; // 管理员、督导者、客服默认中文
    return (navigator.language || "").toLowerCase().indexOf("zh") === 0 ? "zh" : "en";
  }
  function homeOf(me) {
    if (me.type === "admin") return "/admin";
    if (me.type === "supervisor") return "/supervisor";
    if (me.type === "support") return "/pending";
    return me.direction === "writing" ? "/writing" : "/apdemo";
  }
  function fmtTime(iso) {
    try {
      return new Intl.DateTimeFormat(state.lang === "zh" ? "zh-CN" : "en-US", { timeZone: state.me.timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
    } catch (e) { return iso; }
  }

  /* ---------- 静态文字 ---------- */
  function applyStatic() {
    var t = T();
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    document.title = t.title + " · FocusGo";
    $("title").textContent = t.title;
    $("back-link").textContent = t.back;
    var admin = state.me && state.me.type === "admin";
    $("lead").textContent = admin ? t.leadAdmin : t.lead;
    $("privacy").textContent = t.privacy;
    $("privacy").hidden = !(state.me && state.me.type === "student");
    $("text-label").textContent = t.textLabel;
    $("text").placeholder = t.placeholder;
    $("send-btn").textContent = state.sending ? t.sending : t.send;
    $("mic-label").textContent = state.listening ? t.micStop : t.mic;
    $("mic-lang-label").textContent = t.micLang;
    $("voice-hint").textContent = speechSupported() ? t.hintVoice : t.hintNoVoice;
    $("mine-title").textContent = t.minePrefix;
    $("empty").textContent = t.empty;
    $("confirm-cancel").textContent = t.cancel;
    $("confirm-ok").textContent = t.del;
    document.querySelectorAll(".lang-btn").forEach(function (b) { b.setAttribute("aria-pressed", b.getAttribute("data-lang") === state.lang ? "true" : "false"); });
    $("lang-group").setAttribute("aria-label", state.lang === "zh" ? "语言切换" : "Language");
    updateCount();
    renderList();
    renderAdminLink();
    if (state.listening) $("live").textContent = t.listening;
  }
  function updateCount() { $("count").textContent = fill(T().count, { n: Array.from($("text").value).length, max: MAX }); }

  /* ---------- 提交 ---------- */
  function showMsg(text, kind) {
    var m = $("msg");
    m.textContent = text || "";
    m.className = "msg" + (kind ? " " + kind : "");
    m.hidden = !text;
  }
  function draftKey() { return "note_draft_" + (state.me ? state.me.id : ""); }
  function send() {
    if (state.sending) return;
    stopListening();
    var text = $("text").value;
    if (!text.trim()) { showMsg(T().errors.EMPTY, "error"); $("text").focus(); return; }
    state.sending = true;
    $("send-btn").disabled = true;
    $("send-btn").textContent = T().sending;
    showMsg("");
    var from = "";
    try { from = new URLSearchParams(window.location.search).get("from") || ""; } catch (e) { /* ignore */ }
    request("POST", "/api/notes", { text: text, source: from }).then(function (d) {
      state.notes.unshift(d.note);
      $("text").value = "";
      safeDel(draftKey());
      updateCount();
      renderList();
      showMsg(T().sent, "ok");
    }).catch(function (e) { showMsg(errText(e), "error"); })
      .then(function () { state.sending = false; $("send-btn").disabled = false; $("send-btn").textContent = T().send; });
  }

  /* ---------- 我提过的 ---------- */
  var confirmId = null;
  function renderList() {
    var ul = $("notes");
    clear(ul);
    $("empty").hidden = state.notes.length > 0;
    state.notes.forEach(function (n) {
      var li = el("li", "note-item");
      var head = el("div", "note-head");
      head.appendChild(el("span", "note-time", fmtTime(n.createdAt)));
      head.appendChild(el("span", "note-status st-" + n.status, T().status[n.status] || n.status));
      li.appendChild(head);
      li.appendChild(el("p", "note-text", n.text));
      if (n.adminReply) {
        var r = el("div", "note-reply");
        r.appendChild(el("p", "note-reply-label", T().replyLabel));
        r.appendChild(el("p", "note-reply-text", n.adminReply));
        li.appendChild(r);
      }
      var del = el("button", "btn danger small", T().del);
      del.type = "button";
      del.setAttribute("aria-label", T().del + "：" + n.text.slice(0, 20));
      del.addEventListener("click", function () { askDelete(n.id); });
      li.appendChild(del);
      ul.appendChild(li);
    });
  }
  function askDelete(id) {
    confirmId = id;
    $("confirm-message").textContent = T().delConfirm;
    var d = $("confirm-dialog");
    if (d.showModal) d.showModal(); else d.setAttribute("open", "");
  }
  function closeConfirm() { var d = $("confirm-dialog"); if (d.close) d.close(); else d.removeAttribute("open"); }
  function doDelete() {
    var id = confirmId;
    closeConfirm();
    request("DELETE", "/api/notes/" + id).then(function () {
      state.notes = state.notes.filter(function (n) { return n.id !== id; });
      renderList();
    }).catch(function (e) { showMsg(errText(e), "error"); });
  }

  function renderAdminLink() {
    var admin = state.me && state.me.type === "admin";
    $("admin-link").hidden = !admin;
    if (!admin) return;
    var n = state.newCount || 0;
    $("admin-link-a").textContent = T().adminLink + (n > 0 ? fill(T().adminLinkNew, { n: n }) : "");
  }

  /* ---------- 语音输入（浏览器的语音识别；不支持时只显示提示，用键盘上的话筒键） ---------- */
  function speechCtor() { return window.SpeechRecognition || window.webkitSpeechRecognition || null; }
  function speechSupported() { return !!speechCtor(); }

  function appendText(extra) {
    var ta = $("text");
    var base = state.base;
    var joiner = base && extra && !/\s$/.test(base) && !/^[\s，。！？、,.!?]/.test(extra) && /[A-Za-z0-9]$/.test(base) ? " " : "";
    ta.value = base + joiner + extra;
    updateCount();
    safeSet(draftKey(), ta.value);
  }
  function startListening() {
    var C = speechCtor();
    if (!C || state.listening) return;
    var rec;
    try { rec = new C(); } catch (e) { showMsg(T().micErrors.other, "error"); return; }
    rec.lang = $("mic-lang").value;
    rec.continuous = true;
    rec.interimResults = true;
    state.base = $("text").value;
    state.finalText = "";
    rec.onresult = function (e) {
      var interim = "";
      for (var i = e.resultIndex; i < e.results.length; i++) {
        var r = e.results[i];
        if (r.isFinal) state.finalText += r[0].transcript; else interim += r[0].transcript;
      }
      appendText(state.finalText);
      var live = $("live");
      live.hidden = !interim;
      live.textContent = interim ? T().liveLabel + interim : "";
    };
    rec.onerror = function (e) {
      var code = e && e.error;
      if (code === "no-speech" || code === "aborted") return;
      var m = T().micErrors;
      showMsg(code === "not-allowed" || code === "service-not-allowed" ? m.denied : code === "network" ? m.network : code === "audio-capture" ? m.nomic : m.other, "error");
    };
    rec.onend = function () { finishListening(); };
    state.rec = rec;
    showMsg("");
    try { rec.start(); } catch (e) { state.rec = null; showMsg(T().micErrors.other, "error"); return; }
    state.listening = true;
    $("mic-btn").setAttribute("aria-pressed", "true");
    $("mic-btn").classList.add("on");
    $("mic-label").textContent = T().micStop;
    $("live").hidden = false;
    $("live").textContent = T().listening;
  }
  function stopListening() { if (state.rec && state.listening) { try { state.rec.stop(); } catch (e) { /* ignore */ } } finishListening(); }
  function finishListening() {
    if (!state.listening && !state.rec) return;
    state.listening = false;
    state.rec = null;
    $("mic-btn").setAttribute("aria-pressed", "false");
    $("mic-btn").classList.remove("on");
    $("mic-label").textContent = T().mic;
    $("live").hidden = true;
    $("live").textContent = "";
  }

  /* ---------- 启动 ---------- */
  function setLang(lang) {
    state.lang = lang;
    safeSet(STORAGE_KEY, lang);
    // 地址栏里的 lang 也跟着改，免得刷新后又回到进来时的语言
    try { var u = new URL(window.location.href); u.searchParams.set("lang", lang); window.history.replaceState(null, "", u.pathname + u.search); } catch (e) { /* ignore */ }
    if (speechSupported()) $("mic-lang").value = lang === "zh" ? "zh-CN" : "en-US";
    applyStatic();
  }
  function init() {
    request("GET", "/api/me").then(function (me) {
      state.me = me;
      state.lang = resolveLang(me);
      $("back-link").href = homeOf(me);
      if (speechSupported()) { $("mic-btn").hidden = false; $("mic-lang").hidden = false; $("mic-lang").value = state.lang === "zh" ? "zh-CN" : "en-US"; }
      var d = safeGet(draftKey());
      if (d) $("text").value = d;
      applyStatic();
      $("text").addEventListener("input", function () { updateCount(); safeSet(draftKey(), $("text").value); });
      $("send-btn").addEventListener("click", send);
      $("mic-btn").addEventListener("click", function () { if (state.listening) stopListening(); else startListening(); });
      document.querySelectorAll(".lang-btn").forEach(function (b) { b.addEventListener("click", function () { setLang(b.getAttribute("data-lang")); }); });
      $("confirm-cancel").addEventListener("click", closeConfirm);
      $("confirm-ok").addEventListener("click", doDelete);
      window.addEventListener("beforeunload", stopListening);
      request("GET", "/api/notes/mine").then(function (r) { state.notes = r.notes; MAX = r.maxLength || MAX; applyStatic(); }).catch(function (e) { showMsg(errText(e), "error"); });
      if (me.type === "admin") request("GET", "/api/notes/summary").then(function (r) { state.newCount = r.newCount; renderAdminLink(); }).catch(function () { /* 红点失败不影响使用 */ });
    }).catch(function () { /* 未登录会跳转到登录页 */ });
  }
  init();
})();
