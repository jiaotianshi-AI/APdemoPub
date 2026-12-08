// 在 iPad / iPhone 上，浏览器内嵌的 PDF 预览只显示第一页。
// 这里用本站自带的 pdf.js（assets/vendor/pdfjs，不走外部网络）把每一页画成 canvas，叠成可上下滚动的长页。
// 其他浏览器仍用自带的 iframe 预览（更好用）。失败时退回 iframe。
(function () {
  "use strict";

  var VENDOR = "/assets/vendor/pdfjs/";
  var MAX_PIXELS = 6000000;   // 单页 canvas 像素上限，iOS 对 canvas 内存很敏感
  var libPromise = null;

  function needsCanvas() {
    try {
      var ua = navigator.userAgent || "";
      if (/iPad|iPhone|iPod/.test(ua)) return true;
      return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;   // iPadOS 默认伪装成 Mac
    } catch (e) { return false; }
  }

  function loadLib() {
    if (!libPromise) {
      libPromise = import(VENDOR + "pdf.min.mjs").then(function (lib) {
        lib.GlobalWorkerOptions.workerSrc = VENDOR + "pdf.worker.min.mjs";
        return lib;
      });
    }
    return libPromise;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  // 在 host 里显示 url 指向的 PDF。opts: { cls, title, loading, error, page(n,total) }
  // 返回 { destroy() }。始终先放 iframe 以外的内容；canvas 失败时调用 opts.fallback()
  function mountCanvas(host, url, opts) {
    var box = el("div", "pdf-pages " + (opts.cls || ""));
    box.setAttribute("role", "document");
    box.setAttribute("aria-label", opts.title || "PDF");
    box.tabIndex = 0;
    var status = el("p", "pdf-status", opts.loading || "");
    status.setAttribute("role", "status");
    box.appendChild(status);
    host.appendChild(box);

    var dead = false, pdf = null, renderToken = 0, lastWidth = 0, timer = null;

    function renderAll() {
      var token = ++renderToken;
      var width = Math.floor(box.clientWidth) || 600;
      lastWidth = width;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      var total = pdf.numPages;
      var pages = [];
      var chain = Promise.resolve();
      for (var i = 1; i <= total; i++) {
        (function (n) {
          chain = chain.then(function () {
            if (dead || token !== renderToken) return null;
            return pdf.getPage(n).then(function (page) {
              if (dead || token !== renderToken) return null;
              var base = page.getViewport({ scale: 1 });
              var scale = width / base.width;
              var out = dpr;
              if (base.width * scale * out * base.height * scale * out > MAX_PIXELS) {
                out = Math.sqrt(MAX_PIXELS / (base.width * scale * base.height * scale));
              }
              var vp = page.getViewport({ scale: scale * out });
              var canvas = el("canvas", "pdf-page");
              canvas.width = Math.floor(vp.width);
              canvas.height = Math.floor(vp.height);
              canvas.setAttribute("role", "img");
              canvas.setAttribute("aria-label", opts.page ? opts.page(n, total) : String(n));
              pages.push(canvas);
              return page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise.then(function () {
                if (dead || token !== renderToken) return;
                if (status.parentNode) status.remove();
                // 第一页画好就先显示，后面的页陆续追加
                if (n === 1) { Array.prototype.slice.call(box.querySelectorAll("canvas")).forEach(function (c) { c.remove(); }); }
                box.appendChild(canvas);
              });
            });
          });
        })(i);
      }
      return chain;
    }

    function fail(err) {
      if (dead) return;
      dead = true;
      try { console.warn("pdf-view:", err && err.message ? err.message : err); } catch (e) { /* 忽略 */ }
      box.remove();
      if (opts.fallback) opts.fallback();
      var note = el("p", "pdf-status", (opts.failed || "") + " (" + String(err && err.message ? err.message : err).slice(0, 120) + ")");
      wrapNote(note);
    }
    function wrapNote(n) { host.appendChild(n); }

    // 先用 worker 打开；失败（例如旧版 iOS 不支持模块 worker）就改在主线程里解析再试一次
    function open(lib, noWorker) {
      var p = noWorker ? import(VENDOR + "pdf.worker.min.mjs").then(function (w) { globalThis.pdfjsWorker = w; }) : Promise.resolve();
      return p.then(function () { return lib.getDocument({ url: url, withCredentials: true }).promise; });
    }
    loadLib().then(function (lib) {
      return open(lib, false).catch(function (e1) {
        if (dead) throw e1;
        return open(lib, true);
      });
    }).then(function (doc) {
      if (dead) { doc.destroy(); return null; }
      pdf = doc;
      return renderAll();
    }).catch(fail);

    // 横竖屏切换、窗口大小变化后按新宽度重画
    function onResize() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (dead || !pdf) return;
        if (Math.abs(box.clientWidth - lastWidth) > 8) renderAll().catch(fail);
      }, 250);
    }
    window.addEventListener("resize", onResize);

    return {
      destroy: function () {
        dead = true;
        window.removeEventListener("resize", onResize);
        clearTimeout(timer);
        if (pdf) { try { pdf.destroy(); } catch (e) { /* 忽略 */ } }
        box.remove();
      }
    };
  }

  // 统一入口：返回要放进页面的元素。canvas 方式用不上时给出 iframe。
  // opts: { frameCls, canvasCls, title, loading, page }
  function create(url, opts) {
    opts = opts || {};
    var wrap = el("div", "pdf-view");
    function useFrame() {
      var f = el("iframe", opts.frameCls || "");
      f.src = url; f.title = opts.title || "PDF";
      wrap.appendChild(f);
    }
    if (needsCanvas()) {
      mountCanvas(wrap, url, { cls: opts.canvasCls, title: opts.title, loading: opts.loading, failed: opts.failed, page: opts.page, fallback: useFrame });
    } else {
      useFrame();
    }
    return wrap;
  }

  window.PdfView = { create: create, needsCanvas: needsCanvas };
})();
