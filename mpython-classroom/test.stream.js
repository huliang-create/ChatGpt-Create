/* 流式生成测试：
   复杂需求（红绿灯模拟器 + 6 个触摸键 + 长按判定）要 30~60 秒，
   一次性等完用户以为卡死，还会撞超时。改成 SSE 边写边看。
   顺带守住：思考把字数用光时，要给"想到一半被打断"的人话，不是"没答上来"。 */
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');

const UP_PORT = 5093;
const APP_PORT = 5094;
const ADMIN_PWD = 'test123456';
const CONFIG_DIR = '/tmp/mbstream';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) pass++;
  else { fail++; console.log('✗ ' + name + (extra ? ' → ' + extra : '')); }
}

const FULL = '功能说明：\n· 按下按键A，绿灯亮\n```python\nfrom mpython import *\nrgb[0] = (0, 255, 0)\nrgb.write()\n```';

/* ---------- 假上游 ---------- */
const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch (e) {}
    const userMsg = ((j.messages || []).filter((m) => m.role === 'user')[0] || {}).content || '';

    if (j.stream) {
      /* 思考把额度用光：只回 finish_reason=length，没有正文 */
      if (/LENGTH/.test(userMsg)) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"reasoning_content":"想啊想"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      /* 上游炸了 */
      if (/BOOM/.test(userMsg)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
      }
      /* 正常：分 3 块吐 */
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const parts = [FULL.slice(0, 20), FULL.slice(20, 60), FULL.slice(60)];
      let i = 0;
      const tick = () => {
        if (i >= parts.length) {
          res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: parts[i] } }] }) + '\n\n');
        i++;
        setTimeout(tick, 30);
      };
      return tick();
    }

    /* 非流式 */
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: FULL }, finish_reason: 'stop' }] }));
  });
});

function waitReady(url, tries) {
  return new Promise((resolve, reject) => {
    const tick = (n) => {
      fetch(url).then((r) => r.text()).then(() => resolve())
        .catch(() => (n <= 0 ? reject(new Error('未就绪: ' + url)) : setTimeout(() => tick(n - 1), 250)));
    };
    tick(tries || 40);
  });
}

/* 读 SSE：返回 { head, events[], msFirst } */
async function readStream(url, payload) {
  const t0 = Date.now();
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const events = [];
  let acc = '';
  let msFirst = 0;
  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let buf = '';
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    buf += dec.decode(step.value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (t.indexOf('data:') !== 0) continue;
      let j = null;
      try { j = JSON.parse(t.slice(5).trim()); } catch (e) { continue; }
      if (!msFirst) msFirst = Date.now() - t0;
      if (j.delta) acc += j.delta;
      events.push(j);
    }
  }
  return { ctype: res.headers.get('content-type') || '', events, acc, msFirst };
}

(async function main() {
  fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
  await new Promise((r) => upstream.listen(UP_PORT, '127.0.0.1', r));

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      PORT: String(APP_PORT), CONFIG_DIR: CONFIG_DIR, ADMIN_PASSWORD: ADMIN_PWD, ARK_API_KEY: ''
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  srv.stdout.on('data', (d) => { log += d.toString(); });
  srv.stderr.on('data', (d) => { log += d.toString(); });

  const BASE = 'http://127.0.0.1:' + APP_PORT;
  const UP_BASE = 'http://127.0.0.1:' + UP_PORT + '/v1';

  try {
    await waitReady(BASE + '/api/health');

    const login = await (await fetch(BASE + '/api/admin/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PWD })
    })).json();
    const H = { 'Content-Type': 'application/json', 'X-Admin-Token': login.token };
    await fetch(BASE + '/api/admin/save', {
      method: 'POST', headers: H,
      body: JSON.stringify({ apiKey: 'sk-fake', apiBase: UP_BASE, model: 'deepseek-flash' })
    });

    console.log('\n流式生成测试...');

    /* 1. 流式正常路径 */
    const r1 = await readStream(BASE + '/api/generate', { text: '按下按键A就打开红灯', history: [], stream: true });
    ok('流式返回 text/event-stream', /text\/event-stream/.test(r1.ctype), r1.ctype);
    ok('首块很快就到（不是等全部写完）', r1.msFirst > 0 && r1.msFirst < 2000, r1.msFirst + 'ms');
    const starts = r1.events.filter((e) => e.start);
    ok('先发 start 事件', starts.length === 1);
    const deltas = r1.events.filter((e) => e.delta);
    ok('正文分多块推过来（>=2 块）', deltas.length >= 2, deltas.length + ' 块');
    ok('多块拼起来等于完整正文', r1.acc === FULL, r1.acc.length + ' vs ' + FULL.length);
    const doneEv = r1.events.filter((e) => e.done)[0];
    ok('最后发 done 事件', !!doneEv);
    ok('done 带完整 reply', doneEv && doneEv.reply === FULL, doneEv && String(doneEv.reply).length);
    ok('done 带 mode=gen', doneEv && doneEv.mode === 'gen', doneEv && doneEv.mode);

    /* 2. 前端能解析出代码块 */
    const m = r1.acc.match(/```(?:python|py|micropython)?\s*\n([\s\S]*?)```/i);
    ok('流式拼出的正文能提出 python 代码', !!m && /from mpython import/.test(m[1]), m && m[1].slice(0, 40));

    /* 3. 非流式路径没被改坏 */
    const plain = await (await fetch(BASE + '/api/generate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '按下按键A就打开红灯', history: [] })
    })).json();
    ok('不传 stream 时仍返回普通 JSON', plain.ok === true && plain.reply === FULL, JSON.stringify(plain).slice(0, 120));

    /* 4. 思考把额度用光 → 人话提示 */
    const r2 = await readStream(BASE + '/api/generate', { text: 'LENGTH 测试', history: [], stream: true });
    const err2 = r2.events.filter((e) => e.error)[0];
    ok('正文为空时推 error 事件', !!err2, JSON.stringify(r2.events).slice(0, 160));
    ok('提示是"想到一半被打断"而不是"没答上来"', err2 && /想到一半/.test(err2.error), err2 && err2.error);

    /* 5. 上游报错 → 错误信息带回前端 */
    const r3 = await readStream(BASE + '/api/generate', { text: 'BOOM 测试', history: [], stream: true });
    const err3 = r3.events.filter((e) => e.error)[0];
    ok('上游 500 时推 error 事件', !!err3, JSON.stringify(r3.events).slice(0, 160));
    ok('错误里带上游原因', err3 && /upstream exploded/.test(err3.error), err3 && err3.error);

    /* 6. 修错模式也能流式 */
    const r4 = await readStream(BASE + '/api/generate', {
      text: '', mode: 'fix', error: "AttributeError: 'NeoPixel' object has no attribute 'show'",
      code: 'rgb.show()', history: [], stream: true
    });
    const done4 = r4.events.filter((e) => e.done)[0];
    ok('修错模式走流式也能拿到完整回复', !!done4 && done4.reply === FULL, done4 && String(done4.reply).length);
    ok('修错模式 mode=fix', done4 && done4.mode === 'fix', done4 && done4.mode);

  } catch (e) {
    fail++;
    console.log('✗ 异常：' + e.message);
    console.log(log.slice(-600));
  } finally {
    srv.kill();
    upstream.close();
  }

  console.log('\n流式生成测试：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
