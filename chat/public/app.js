'use strict';
let current = null; // 正在进行的对话
let working = false;

const aiRoles = () => current.roles.filter((r) => r.name !== current.userRole);
// 开场时还没发过言的 AI 角色（用户还没开口时）
const pendingOpening = () => (current.messages.some((m) => m.user) ? []
  : aiRoles().filter((r) => !current.messages.some((m) => m.speaker === r.name)).map((r) => r.name));

// ---------- 选择页 ----------
async function showSetup() {
  showError();
  current = null;
  $('chat').hidden = true;
  $('to-setup').hidden = true;
  $('setup').hidden = false;
  const [{ backgrounds, roles, last }, { sessions }] = await Promise.all([api('/files'), api('/sessions')]);
  $('background').replaceChildren(...backgrounds.map((n) => el('option', { value: n, textContent: n })));
  if (last && backgrounds.includes(last.background)) $('background').value = last.background;

  const chosen = new Set(last ? last.roles : roles.map((r) => r.file));
  $('roles').replaceChildren($('roles').querySelector('legend'), ...roles.map((r) => {
    const box = el('input', { type: 'checkbox', value: r.file, checked: chosen.has(r.file) });
    box.dataset.name = r.name;
    box.addEventListener('change', () => fillUserRole());
    return el('label', { className: 'check' }, box, el('span', { textContent: `${r.name}（${r.file}）` }));
  }));
  // 第一次使用时默认扮演曹操
  fillUserRole(last ? last.userRole : (roles.find((r) => r.name === '曹操') || {}).file);

  $('sessions').replaceChildren(...sessions.map((s) => {
    const when = new Date(s.updated).toLocaleString('zh-CN');
    const open = el('button', { type: 'button', textContent: `${s.title}｜你是${s.userRole}｜${s.count} 条｜${when}` });
    open.addEventListener('click', () => api(`/sessions/${s.id}`).then(openChat).catch(showError));
    const del = el('button', { type: 'button', className: 'danger', textContent: '删除' });
    del.addEventListener('click', async () => {
      if (!confirm('删除这段对话？删除后无法恢复。')) return;
      try { await api(`/sessions/${s.id}`, { method: 'DELETE' }); await showSetup(); } catch (e) { showError(e); }
    });
    return el('li', {}, open, del);
  }));
  if (!sessions.length) $('sessions').append(el('li', { textContent: '还没有对话记录。' }));
}

const checkedRoles = () => [...$('roles').querySelectorAll('input:checked')];

function fillUserRole(preferred = $('user-role').value) {
  const boxes = checkedRoles();
  $('user-role').replaceChildren(...boxes.map((b) => el('option', { value: b.value, textContent: b.dataset.name })));
  if (boxes.some((b) => b.value === preferred)) $('user-role').value = preferred;
}

$('setup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  showError();
  try {
    const body = { background: $('background').value, roles: checkedRoles().map((b) => b.value), userRole: $('user-role').value };
    openChat(await api('/sessions', { method: 'POST', body }));
  } catch (e) { showError(e); }
});

// ---------- 对话页 ----------
function bubble(speaker, text, mine) {
  const p = el('p', { textContent: text });
  const node = el('div', { className: mine ? 'msg mine' : 'msg' }, el('strong', { textContent: speaker }), p);
  $('log').append(node);
  return { node, p };
}

function openChat(session) {
  showError();
  current = session;
  $('setup').hidden = true;
  $('chat').hidden = false;
  $('to-setup').hidden = false;
  $('chat-title').textContent = session.title;
  $('chat-intro').textContent = session.intro;
  $('chat-when').textContent = [session.time, session.place].map((t) => t.replace(/。$/, '')).filter(Boolean).join(' · ');
  $('chat-roles').replaceChildren(...session.roles.map((r) => el('li', {
    textContent: `${r.name}${r.name === session.userRole ? '（你）' : ''}：${r.public}`
  })));
  $('log').replaceChildren();
  for (const m of session.messages) bubble(m.speaker, m.text, m.user);
  $('text-label').textContent = `你的话（${session.userRole}）`;
  $('text').value = '';
  $('pick').replaceChildren(...aiRoles().map((r) => {
    const b = el('button', { type: 'button', textContent: `请${r.name}发言` });
    b.addEventListener('click', () => run(() => speak([r.name])));
    return b;
  }));
  scrollTo(0, 0);
  if (!session.messages.length) run(() => speak(pendingOpening()));
}

function setWorking(on, text = '') {
  working = on;
  $('status').textContent = text;
  for (const b of $('say').querySelectorAll('button')) b.disabled = on;
}

async function run(task) {
  if (working) return;
  showError();
  setWorking(true);
  try { await task(); } catch (e) { showError(e); }
  setWorking(false);
}

// 让几个角色依次发言，文字逐段显示
async function speak(names) {
  const session = current;
  for (const name of names) {
    if (current !== session) return; // 用户已离开这段对话
    $('status').textContent = `${name}正在发言……`;
    const res = await request(`/sessions/${session.id}/reply`, { method: 'POST', body: { role: name } });
    if (current !== session) { res.body.cancel(); return; }
    const { node, p } = bubble(name, '', false);
    let done = null;
    try {
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf += value;
        const events = buf.split('\n\n');
        buf = events.pop();
        for (const line of events) {
          const data = JSON.parse(line.slice(6));
          if (data.error) throw new Error(data.error);
          if (data.piece) p.textContent += data.piece;
          if (data.done) done = data.done;
        }
      }
      if (!done) throw new Error('回答传到一半中断了，请重试。');
    } catch (e) {
      node.remove(); // 没保存的半截回答不留在页面上
      throw e;
    }
    p.textContent = done.text;
    session.messages.push(done);
    node.scrollIntoView({ block: 'nearest' });
  }
}

$('say').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = $('text').value.trim();
  run(async () => {
    const session = current;
    if (text) {
      await api(`/sessions/${session.id}/say`, { method: 'POST', body: { text } });
      session.messages.push({ speaker: session.userRole, text, user: true });
      bubble(session.userRole, text, true).node.scrollIntoView({ block: 'nearest' });
      $('text').value = '';
    } else if (pendingOpening().length) {
      return speak(pendingOpening()); // 开场中断后，空着点“发送”即可继续
    } else if (!session.messages.at(-1)?.user) {
      throw new Error('请先输入你要说的话。');
    }
    if (current !== session) return;
    $('status').textContent = '正在决定谁接话……';
    const { speakers } = await api(`/sessions/${session.id}/next`, { method: 'POST' });
    await speak(speakers);
  });
});

$('text').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) $('say').requestSubmit();
});
$('to-setup').addEventListener('click', () => showSetup().catch(showError));
$('logout').addEventListener('click', async () => {
  try { await api('/logout', { method: 'POST' }); location.href = '/chat/login'; } catch (e) { showError(e); }
});
showSetup().catch(showError);
