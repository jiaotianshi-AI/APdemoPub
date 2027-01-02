'use strict';
// md 解析与提示语拼装。角色之间只能看到彼此的“公开身份”。
const HISTORY_MESSAGES = 60; // 发给模型的最近对话条数

function parseMd(text, fallbackName) {
  const sections = {};
  let title = '', key = null;
  for (const line of text.split(/\r?\n/)) {
    const h1 = /^#\s+(.+)$/.exec(line);
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) { key = h2[1].trim(); sections[key] = ''; } else if (h1 && !title && !key) title = h1[1].trim();
    else if (key) sections[key] += `${line}\n`;
  }
  for (const k of Object.keys(sections)) sections[k] = sections[k].trim();
  return { title: title || fallbackName, sections };
}

function roleFrom(file, text) {
  const { title, sections } = parseMd(text, file.split('-').pop());
  const order = parseInt(sections['开场顺序'], 10);
  return { file, name: title.slice(0, 20), public: sections['公开身份'] || '', order: Number.isFinite(order) ? order : 99, text };
}

function transcript(session) {
  const msgs = session.messages.slice(-HISTORY_MESSAGES);
  if (!msgs.length) return '（还没有人开口。）';
  return msgs.map((m) => `【${m.speaker}】${m.text}`).join('\n\n');
}

function characterMessages(session, role) {
  const others = session.roles.filter((r) => r.name !== role.name)
    .map((r) => `- ${r.name}：${r.public || '（没有公开介绍）'}`).join('\n');
  const opening = !session.messages.some((m) => m.user);
  const system = [
    `你正在一场角色扮演对话中扮演“${role.name}”。始终保持角色，只说这个角色会说的话。`,
    '=== 场景背景（在场的人都知道）===', session.background.text,
    '=== 你的角色设定（只有你知道，不要原样说出来）===', role.text,
    '=== 在场的其他人 ===', others,
    '=== 规则 ===',
    `1. 只输出“${role.name}”这一次说的话，不要替别人发言，不要加名字前缀。动作神态可用（）简短写出。`,
    '2. 默认用浅近的文言白话（像《三国演义》），角色设定另有要求时按设定。',
    '3. 一次不超过 200 字。',
    '4. 只能知道场景时间点之前的事，不得预言之后的结局。',
    `5. “${session.userRole}”由真人扮演，不要替他决定或发言。`
  ].join('\n');
  const task = opening
    ? `现在是开场，轮到你（${role.name}）发言。请按你的谈话目的主动开口。`
    : `现在轮到你（${role.name}）发言。`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: `以下是目前的对话记录：\n\n${transcript(session)}\n\n${task}` }
  ];
}

function directorMessages(session, aiNames) {
  return [
    { role: 'system', content: `你是角色扮演对话的主持人，只决定接下来谁发言。可选的人：${aiNames.join('、')}。选 1 个人；只有当第 2 个人明显有话要说时才选 2 个。只输出 JSON，例如 {"speakers":["${aiNames[0]}"]}。` },
    { role: 'user', content: `对话记录：\n\n${transcript(session)}` }
  ];
}

// 主持人回答不合规时的兜底：被点名的人，否则最久没说话的人
function pickSpeakers(answer, session, aiNames) {
  try {
    const json = JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1));
    const picked = [...new Set(json.speakers)].filter((n) => aiNames.includes(n)).slice(0, 2);
    if (picked.length) return picked;
  } catch { /* 用兜底 */ }
  const last = session.messages.filter((m) => m.user).pop();
  const named = aiNames.find((n) => last && last.text.includes(n));
  if (named) return [named];
  const lastIndex = (n) => session.messages.map((m) => m.speaker).lastIndexOf(n);
  return [[...aiNames].sort((a, b) => lastIndex(a) - lastIndex(b))[0]];
}

// 模型有时仍会带上“名字：”前缀
function cleanReply(text, name) {
  let t = text.trim();
  for (const p of [`【${name}】`, `${name}：`, `${name}:`]) if (t.startsWith(p)) t = t.slice(p.length).trim();
  return t;
}

module.exports = { parseMd, roleFrom, characterMessages, directorMessages, pickSpeakers, cleanReply };
