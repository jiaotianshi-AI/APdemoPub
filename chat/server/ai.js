'use strict';
// DeepSeek（OpenAI 兼容接口）。密钥只在服务器环境变量里。
const TIMEOUT_MS = 90000;

class AiError extends Error {}

function createAi({ key, base, model, maxPerHour }) {
  let calls = [];
  async function request(messages, { stream, maxTokens, json }) {
    if (!key) throw new AiError('服务器还没有设置 DEEPSEEK_API_KEY。');
    const now = Date.now();
    calls = calls.filter((t) => now - t < 3600000);
    if (calls.length >= maxPerHour) throw new AiError('一小时内调用 AI 次数太多了，请稍后再试。');
    calls.push(now);
    const body = { model, messages, stream, max_tokens: maxTokens, thinking: { type: 'disabled' } };
    if (json) body.response_format = { type: 'json_object' };
    let res;
    try {
      res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch { throw new AiError('连接 DeepSeek 失败或超时，请重试。'); }
    if (!res.ok) {
      console.error(`DeepSeek 返回 ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
      const why = { 401: '密钥无效', 402: '账户余额不足', 429: '请求太频繁' }[res.status] || `状态码 ${res.status}`;
      throw new AiError(`DeepSeek 调用失败：${why}。`);
    }
    return res;
  }

  return {
    async complete(messages) {
      const res = await request(messages, { stream: false, maxTokens: 100, json: true });
      const data = await res.json();
      return data.choices?.[0]?.message?.content || '';
    },
    // 逐段回调，返回完整文字
    async stream(messages, onText) {
      const res = await request(messages, { stream: true, maxTokens: 800 });
      const decoder = new TextDecoder();
      let buf = '', full = '', finished = false;
      try {
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') { finished = true; continue; }
            const choice = JSON.parse(payload).choices?.[0];
            if (choice?.finish_reason) finished = true;
            const piece = choice?.delta?.content;
            if (piece) { full += piece; onText(piece); }
          }
        }
      } catch { throw new AiError('回答传到一半中断了，请重试。'); }
      if (!finished || !full.trim()) throw new AiError('没有收到完整的回答，请重试。');
      return full;
    }
  };
}

module.exports = { createAi, AiError };
