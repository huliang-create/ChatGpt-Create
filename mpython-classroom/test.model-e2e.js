/* 完整走一遍老师真实的操作路径：
   填 DeepSeek 地址但模型名还留着豆包 → 保存 → 测试连接失败 → 后端把接口真实支持的模型名抓出来
   用假上游模拟用户截图里那条 400 报错 */
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');

const UP_PORT = 5091;
const APP_PORT = 5092;
const ADMIN_PWD = 'test123456';
const CONFIG_DIR = '/tmp/mbmodel-e2e';

let pass = 0, fail = 0;
function eq(name, actual, expect) {
  const a = JSON.stringify(actual), e = JSON.stringify(expect);
  if (a === e) pass++;
  else { fail++; console.log('✗ ' + name + '\n   期望 ' + e + '\n   实际 ' + a); }
}
function ok(name, cond, extra) {
  if (cond) pass++;
  else { fail++; console.log('✗ ' + name + (extra ? ' → ' + extra : '')); }
}

/* ---------- 假上游：完全复刻用户截图里的 DeepSeek 报错 ---------- */
const REAL_400 = 'The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed doubao-seed-2-1-pro-260915. (request_id: 3da478ba-f558-46af-ade6-605eb3d14d35)';
const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let model = '';
    try { model = JSON.parse(body).model || ''; } catch (e) {}
    if (/^deepseek-(flash|v4-pro)$/.test(model)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '连接成功' } }]
      }));
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: REAL_400, type: 'invalid_request_error' } }));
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

(async function main() {
  fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
  await new Promise((r) => upstream.listen(UP_PORT, '127.0.0.1', r));

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      PORT: String(APP_PORT),
      CONFIG_DIR: CONFIG_DIR,
      ADMIN_PASSWORD: ADMIN_PWD,
      ARK_API_KEY: ''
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

    /* 登录 */
    const login = await (await fetch(BASE + '/api/admin/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PWD })
    })).json();
    ok('管理员登录成功', login.ok === true, JSON.stringify(login));
    const TK = login.token;

    const H = { 'Content-Type': 'application/json', 'X-Admin-Token': TK };

    /* 1. 保存：DeepSeek 风格的地址 + 残留的豆包模型名（用户截图就是这个状态） */
    const save = await (await fetch(BASE + '/api/admin/save', {
      method: 'POST', headers: H,
      body: JSON.stringify({ apiKey: 'sk-fake', apiBase: UP_BASE, model: 'doubao-seed-2-1-pro-260915' })
    })).json();
    ok('保存成功', save.ok === true, JSON.stringify(save));
    ok('自定义网关不强行改模型名（保留用户填的）', save.model === 'doubao-seed-2-1-pro-260915', save.model);

    /* 2. 测试连接：应该失败，并且把接口真实支持的模型名抓出来 */
    const test1 = await (await fetch(BASE + '/api/admin/test', {
      method: 'POST', headers: H, body: JSON.stringify({})
    })).json();
    ok('测试连接返回失败', test1.ok === false, JSON.stringify(test1).slice(0, 200));
    ok('报错里带原文', /supported API model names are/.test(test1.error || ''));
    eq('后端抓出候选模型名', test1.hintModels, ['deepseek-flash', 'deepseek-v4-pro']);
    ok('给出可操作提示', /把上面的「模型名称」改成其中一个/.test(test1.tip || ''), test1.tip);

    /* 3. 老师照着提示改模型名 → 测试通过 */
    const save2 = await (await fetch(BASE + '/api/admin/save', {
      method: 'POST', headers: H,
      body: JSON.stringify({ apiBase: UP_BASE, model: 'deepseek-v4-pro' })
    })).json();
    ok('保存新模型名成功', save2.ok === true && save2.model === 'deepseek-v4-pro', JSON.stringify(save2));

    const test2 = await (await fetch(BASE + '/api/admin/test', {
      method: 'POST', headers: H, body: JSON.stringify({})
    })).json();
    ok('改对后测试连接通过', test2.ok === true, JSON.stringify(test2));
    ok('模型真的回复了', /连接成功/.test(test2.reply || ''), test2.reply);

    /* 4. 学生端生成也应该能用同一个模型 */
    const gen = await (await fetch(BASE + '/api/generate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '按下按键A就打开红灯', history: [] })
    })).json();
    ok('学生端生成接口通了', gen.ok === true, JSON.stringify(gen).slice(0, 200));

    /* 5. 学生端遇到配置错误时，不该把英文甩给学生 */
    await fetch(BASE + '/api/admin/save', {
      method: 'POST', headers: H,
      body: JSON.stringify({ apiBase: UP_BASE, model: 'doubao-seed-2-1-pro-260915' })
    });
    const genBad = await fetch(BASE + '/api/generate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '按下按键A就打开红灯', history: [] })
    });
    const genBadJson = await genBad.json();
    ok('配置错时生成接口明确报错', genBadJson.ok === false);
    ok('错误里含模型名线索（供后端抓取）', /supported API model names/.test(genBadJson.error || ''));

    /* 6. 状态接口带上候选模型，后台能画按钮 */
    const st = await (await fetch(BASE + '/api/admin/status', { headers: { 'X-Admin-Token': TK } })).json();
    ok('状态接口带 providerKey', typeof st.providerKey === 'string', st.providerKey);
    ok('状态接口带当前模型', st.model === 'doubao-seed-2-1-pro-260915', st.model);

    /* 7. 方舟地址 + 豆包模型名：不该被纠正 */
    const saveArk = await (await fetch(BASE + '/api/admin/save', {
      method: 'POST', headers: H,
      body: JSON.stringify({ apiBase: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-1-pro-260915' })
    })).json();
    ok('方舟配置不触发纠正', !saveArk.modelFixed, saveArk.modelFixed);

    /* 8. DeepSeek 官方地址 + 豆包模型名：自动纠正并告知 */
    const saveDs = await (await fetch(BASE + '/api/admin/save', {
      method: 'POST', headers: H,
      body: JSON.stringify({ apiBase: 'https://api.deepseek.com/v1', model: 'doubao-seed-2-1-pro-260915' })
    })).json();
    ok('DeepSeek 官方地址自动纠正模型名', saveDs.model === 'deepseek-flash', saveDs.model);
    ok('纠正后告知老师', /已自动改为 deepseek-flash/.test(saveDs.modelFixed || ''), saveDs.modelFixed);

  } catch (e) {
    fail++;
    console.log('✗ 异常：' + e.message);
    console.log(log.slice(-600));
  } finally {
    srv.kill('SIGKILL');
    upstream.close();
  }

  console.log('\n模型配置全链路测试：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
