'use strict';
const $ = (id) => document.getElementById(id);

// 页面内容一律用 textContent 写入，不拼 HTML
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function request(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/chat/api${path}`, {
    method,
    headers: method === 'GET' ? {} : { 'x-chat': '1', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  }).catch(() => { throw new Error('网络连接失败，请重试。'); });
  if (res.status === 401 && path !== '/login') { location.href = '/chat/login'; throw new Error('请重新登录'); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `请求失败（${res.status}）`);
  return res;
}

const api = async (path, opts) => (await request(path, opts)).json();

const showError = (e) => { $('error').textContent = e ? e.message : ''; };
