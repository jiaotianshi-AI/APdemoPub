'use strict';
// /chat 角色扮演对话：独立小服务，不依赖主应用
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createStore, HttpError } = require('./store');
const { createAuth } = require('./auth');
const { createAi, AiError } = require('./ai');
const prompt = require('./prompt');

const env = process.env;
const ROOT = path.join(__dirname, '..');
const DATA = env.CHAT_DATA || path.join(ROOT, '..', 'var', 'chat');
const PASSWORD = env.CHAT_PASSWORD || '';
const MAX_ROLES = 6, MAX_INPUT = 2000;

if (PASSWORD.length < 8) {
  console.error('请设置 CHAT_PASSWORD（至少 8 个字符）。服务器上写在 /etc/chat.env。');
  process.exit(1);
}
fs.mkdirSync(DATA, { recursive: true });
const store = createStore(DATA, path.join(ROOT, 'seed'));
const auth = createAuth({ password: PASSWORD, dataDir: DATA, secure: env.CHAT_COOKIE_SECURE !== '0' });
const ai = createAi({
  key: env.DEEPSEEK_API_KEY,
  base: (env.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/+$/, ''),
  model: env.CHAT_MODEL || 'deepseek-flash',
  maxPerHour: Number(env.CHAT_MAX_PER_HOUR) || 120
});
const busy = new Set(); // 同一段对话同时只处理一个请求

const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store'
};
const STATIC = {
  '/chat': ['index.html', 'text/html'], '/chat/': ['index.html', 'text/html'],
  '/chat/edit': ['edit.html', 'text/html'], '/chat/login': ['login.html', 'text/html'],
  '/chat/app.js': ['app.js', 'text/javascript'], '/chat/edit.js': ['edit.js', 'text/javascript'],
  '/chat/login.js': ['login.js', 'text/javascript'], '/chat/common.js': ['common.js', 'text/javascript'],
  '/chat/style.css': ['style.css', 'text/css']
};
const PUBLIC = new Set(['/chat/login', '/chat/login.js', '/chat/common.js', '/chat/style.css']);

function send(res, status, data, extra = {}) {
  res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 200000) throw new HttpError(413, '内容太大');
    chunks.push(c);
  }
  if (!size) return {};
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, '请求格式不对'); }
  if (!data || typeof data !== 'object') throw new HttpError(400, '请求格式不对');
  return data;
}

// 发给浏览器的对话内容：不含任何角色的私下设定
function view(s) {
  return {
    id: s.id, title: s.background.file, userRole: s.userRole, messages: s.messages,
    intro: s.background.intro, time: s.background.time, place: s.background.place,
    roles: s.roles.map((r) => ({ name: r.name, public: r.public, order: r.order }))
  };
}

function createSession({ background, roles, userRole }) {
  if (!Array.isArray(roles) || roles.length < 2 || roles.length > MAX_ROLES) throw new HttpError(422, `请选 2 到 ${MAX_ROLES} 个角色`);
  if (!roles.includes(userRole)) throw new HttpError(422, '你扮演的角色要在已选角色里');
  const text = store.read('bg', background);
  const { sections } = prompt.parseMd(text, background);
  const list = [...new Set(roles)].map((f) => prompt.roleFrom(f, store.read('role', f)))
    .sort((a, b) => a.order - b.order);
  if (new Set(list.map((r) => r.name)).size !== list.length || list.length < 2) throw new HttpError(422, '选中的角色有重名，请改文件里的名字');
  const now = Date.now();
  const session = {
    id: store.newId(), created: now, updated: now,
    // 保存当时的文件内容，之后改 md 不影响已开始的对话
    background: { file: background, text, intro: sections['开场简介'] || '', time: sections['时间'] || '', place: sections['地点'] || '' },
    roles: list, userRole: list.find((r) => r.file === userRole).name, messages: []
  };
  store.saveSession(session);
  store.saveSelection({ background, roles, userRole });
  return session;
}

const aiNames = (s) => s.roles.map((r) => r.name).filter((n) => n !== s.userRole);

async function locked(id, fn) {
  if (busy.has(id)) throw new HttpError(409, '上一条回复还没结束，请稍等。');
  busy.add(id);
  try { return await fn(); } finally { busy.delete(id); }
}

async function reply(res, id, name) {
  await locked(id, async () => {
    const session = store.session(id);
    const role = session.roles.find((r) => r.name === name && r.name !== session.userRole);
    if (!role) throw new HttpError(422, '这个角色不能由 AI 发言');
    res.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream; charset=utf-8' });
    const emit = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    try {
      const full = await ai.stream(prompt.characterMessages(session, role), (piece) => emit({ piece }));
      const message = { speaker: role.name, text: prompt.cleanReply(full, role.name) };
      // 生成期间对话可能已被删除
      const fresh = store.session(id);
      fresh.messages.push(message);
      fresh.updated = Date.now();
      store.saveSession(fresh);
      emit({ done: message });
    } catch (e) {
      if (!(e instanceof AiError)) console.error(e);
      emit({ error: e instanceof AiError || e instanceof HttpError ? e.message : '服务器出错了' });
    }
    res.end();
  });
}

async function api(req, res, url) {
  const route = url.pathname.slice('/chat/api'.length);
  const method = req.method;
  if (method !== 'GET' && req.headers['x-chat'] !== '1') throw new HttpError(403, '请求被拒绝');
  if (route === '/login' && method === 'POST') {
    const r = auth.login((await readBody(req)).password);
    return send(res, r.status, r.error ? { error: r.error } : { ok: true }, r.cookie ? { 'set-cookie': r.cookie } : {});
  }
  if (!auth.loggedIn(req)) throw new HttpError(401, '请先输入访问口令');
  if (route === '/logout' && method === 'POST') return send(res, 200, { ok: true }, { 'set-cookie': auth.logoutCookie() });

  if (route === '/files' && method === 'GET') {
    const roles = store.list('role').map((file) => ({ file, name: prompt.roleFrom(file, store.read('role', file)).name }));
    return send(res, 200, { backgrounds: store.list('bg'), roles, last: store.lastSelection() });
  }
  if (route === '/file') {
    const kind = url.searchParams.get('kind'), name = url.searchParams.get('name');
    if (method === 'GET') return send(res, 200, { text: store.read(kind, name) });
    if (method === 'PUT') {
      const b = await readBody(req);
      store.write(kind, name, b.text, { create: b.create === true });
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') { store.remove(kind, name); return send(res, 200, { ok: true }); }
  }
  if (route === '/sessions' && method === 'GET') {
    const list = store.sessions().map((s) => ({ id: s.id, title: s.background.file, userRole: s.userRole, count: s.messages.length, updated: s.updated }));
    return send(res, 200, { sessions: list });
  }
  if (route === '/sessions' && method === 'POST') return send(res, 200, view(createSession(await readBody(req))));

  const m = /^\/sessions\/([a-f0-9]{16})(\/say|\/next|\/reply)?$/.exec(route);
  if (m) {
    const [, id, action] = m;
    if (!action && method === 'GET') return send(res, 200, view(store.session(id)));
    if (!action && method === 'DELETE') { store.removeSession(id); return send(res, 200, { ok: true }); }
    if (method === 'POST') {
      const body = await readBody(req);
      if (action === '/reply') return reply(res, id, body.role);
      if (action === '/say') {
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || text.length > MAX_INPUT) throw new HttpError(422, `请输入 1 到 ${MAX_INPUT} 字`);
        return locked(id, async () => {
          const s = store.session(id);
          s.messages.push({ speaker: s.userRole, text, user: true });
          s.updated = Date.now();
          store.saveSession(s);
          send(res, 200, { ok: true });
        });
      }
      if (action === '/next') {
        return locked(id, async () => {
          const s = store.session(id);
          const names = aiNames(s);
          let answer = '';
          if (names.length > 1) {
            try { answer = await ai.complete(prompt.directorMessages(s, names)); } catch (e) {
              if (!(e instanceof AiError)) throw e;
            }
          }
          send(res, 200, { speakers: prompt.pickSpeakers(answer, s, names) });
        });
      }
    }
  }
  throw new HttpError(404, '没有这个接口');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/chat/api/')) return await api(req, res, url);
    const hit = Object.hasOwn(STATIC, url.pathname) && STATIC[url.pathname];
    if (!hit || req.method !== 'GET') return send(res, 404, { error: '没有这个页面' });
    if (!PUBLIC.has(url.pathname) && !auth.loggedIn(req)) {
      res.writeHead(302, { ...HEADERS, location: '/chat/login' });
      return res.end();
    }
    res.writeHead(200, { ...HEADERS, 'content-type': `${hit[1]}; charset=utf-8` });
    res.end(fs.readFileSync(path.join(ROOT, 'public', hit[0])));
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (res.headersSent) return res.end();
    send(res, e.status || 500, { error: e instanceof HttpError ? e.message : '服务器出错了' });
  }
});

const HOST = env.HOST || '127.0.0.1';
const PORT = Number(env.PORT) || 3110;
server.listen(PORT, HOST, () => console.log(`chat 服务已启动：http://${HOST}:${PORT}/chat`));
