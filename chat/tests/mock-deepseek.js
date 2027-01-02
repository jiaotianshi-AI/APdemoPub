'use strict';
// 假的 DeepSeek 接口，测试不访问真实服务。记录收到的请求供断言。
const http = require('http');
const log = [];

http.createServer(async (req, res) => {
  if (req.url === '/__health') return res.end('ok');
  if (req.url === '/__log') return res.end(JSON.stringify(log));
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  log.push({ url: req.url, auth: req.headers.authorization, body });
  const system = body.messages[0].content;
  const userText = body.messages[1].content;
  if (!body.stream) {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ choices: [{ message: { content: '{"speakers":["贾诩"]}' } }] }));
  }
  if (userText.includes('触发错误')) { res.statusCode = 402; return res.end('{}'); }
  const name = /扮演“(.+?)”/.exec(system)[1];
  res.setHeader('content-type', 'text/event-stream');
  for (const piece of [`${name}：`, '丞相容禀，', `此乃${name}之言。<b>x</b>`]) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
    await new Promise((r) => setTimeout(r, 30));
  }
  res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
}).listen(Number(process.env.MOCK_PORT), '127.0.0.1');
