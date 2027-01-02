'use strict';
const HINTS = {
  bg: '背景内容所有角色都能看到。建议小节：开场简介、时间、地点、局势、关键事实、依据。',
  role: '第一行“# 名字”。小节：公开身份（别人能看到）、性格和说话风格、私下目的（只有该角色知道）、开场顺序（数字）。'
};
const TEMPLATES = {
  bg: '# 标题\n\n## 开场简介\n\n## 时间\n\n## 地点\n\n## 局势\n\n## 关键事实\n\n## 依据\n',
  role: '# 名字\n\n## 公开身份\n\n## 性格和说话风格\n\n## 私下目的\n\n## 开场顺序\n1\n'
};
let creating = false;
let saved = ''; // 用来判断有没有未保存的修改
let opened = { kind: 'bg', name: '' };

const url = (name) => `/file?kind=${$('kind').value}&name=${encodeURIComponent(name)}`;
const dirty = () => !$('editor').hidden && $('content').value !== saved;
const leaveOk = () => !dirty() || confirm('有未保存的修改，确定放弃？');

async function listFiles(selected = '') {
  const { backgrounds, roles } = await api('/files');
  const names = $('kind').value === 'bg' ? backgrounds : roles.map((r) => r.file);
  $('file').replaceChildren(el('option', { value: '', textContent: '请选择……' }), ...names.map((n) => el('option', { value: n, textContent: n })));
  $('file').value = selected;
}

function edit(name, text, isNew) {
  creating = isNew;
  saved = text;
  opened = { kind: $('kind').value, name };
  $('editor').hidden = false;
  $('name').value = name;
  $('name').readOnly = !isNew;
  $('content').value = text;
  $('hint').textContent = HINTS[$('kind').value];
  $('delete').hidden = isNew;
}

async function guard(task) {
  showError();
  $('status').textContent = '';
  try { await task(); } catch (e) { showError(e); }
}

$('kind').addEventListener('change', () => guard(async () => {
  if (!leaveOk()) { $('kind').value = opened.kind; return; }
  $('editor').hidden = true;
  await listFiles();
}));
$('file').addEventListener('change', () => guard(async () => {
  if (!leaveOk()) { $('file').value = creating ? '' : opened.name; return; }
  const name = $('file').value;
  if (!name) { $('editor').hidden = true; return; }
  edit(name, (await api(url(name))).text, false);
}));
$('new').addEventListener('click', () => {
  if (!leaveOk()) return;
  showError();
  $('file').value = '';
  edit('', TEMPLATES[$('kind').value], true);
  $('name').focus();
});
$('editor').addEventListener('submit', (ev) => {
  ev.preventDefault();
  guard(async () => {
    const name = $('name').value.trim();
    const text = $('content').value;
    await api(url(name), { method: 'PUT', body: { text, create: creating } });
    await listFiles(name);
    edit(name, text, false);
    $('status').textContent = '已保存。';
  });
});
$('delete').addEventListener('click', () => guard(async () => {
  if (!confirm(`删除“${opened.name}”？（服务器上会留一份在回收目录）`)) return;
  await api(url(opened.name), { method: 'DELETE' });
  $('editor').hidden = true;
  await listFiles();
  $('status').textContent = '已删除。';
}));
addEventListener('beforeunload', (ev) => { if (dirty()) ev.preventDefault(); });
guard(() => listFiles());
