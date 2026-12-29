/* ================= 云端持久化（对象存储镜像） =================
   背景：部署在云函数容器里的本地磁盘是临时的，容器重启/重新部署会清空，
   数据目录只剩打包进来的 seed/ 快照 —— 学生积分、作品、对话就全回滚了。
   而且 max_instance > 1 时，多个实例各写各的磁盘，会互相覆盖式丢数据。

   做法：
   1) 启动时（同步，curl）把对象存储里的 data/ 全部拉回本地数据目录（云端为准，本地为空也会被填满）；
   2) 运行时劫持 fs.writeFileSync / fs.unlinkSync，数据目录里任何写入/删除都自动镜像到云端（异步，串行队列，失败重试）；
   3) 收到 SIGTERM 时同步把待上传文件刷完；
   4) 首次启用（云端 data/ 为空）时自动做一次全量推送。

   环境变量（部署平台自动注入，无需手工配置）：
   COZE_BUCKET_ENDPOINT_URL / COZE_BUCKET_NAME /
   COZE_WORKLOAD_IDENTITY_CLIENT_ID / COZE_WORKLOAD_IDENTITY_CLIENT_SECRET /
   COZE_WORKLOAD_IDENTITY_TOKEN_ENDPOINT
   可选 CLOUD_PREFIX（默认 data/，本地测试用）*/
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const EP = String(process.env.COZE_BUCKET_ENDPOINT_URL || '').replace(/\/+$/, '');
const BK = String(process.env.COZE_BUCKET_NAME || '');
const CID = String(process.env.COZE_WORKLOAD_IDENTITY_CLIENT_ID || '');
const SEC = String(process.env.COZE_WORKLOAD_IDENTITY_CLIENT_SECRET || '');
const TEP = String(process.env.COZE_WORKLOAD_IDENTITY_TOKEN_ENDPOINT || 'https://api.coze.cn/.well-known/token');
const PREFIX = String(process.env.CLOUD_PREFIX || 'data/');
const enabled = !!(EP && BK && CID && SEC);

let _tok = '', _exp = 0;
let _root = '';            // 本地数据目录（绝对路径）
let _lastOk = 0, _lastErr = '', _uploaded = 0, _hadCloudData = false;

function jwtExp(t) {
  try {
    const p = JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString('utf8'));
    return p && p.exp ? p.exp * 1000 : 0;
  } catch (e) { return 0; }
}

function tokenSync() {
  if (_tok && Date.now() < _exp - 60000) return _tok;
  const out = execFileSync('curl', ['-sS', '-m', '20', '-X', 'POST', TEP,
    '-H', 'Content-Type: application/x-www-form-urlencoded',
    '--data-urlencode', 'grant_type=client_credentials',
    '--data-urlencode', 'client_id=' + CID,
    '--data-urlencode', 'client_secret=' + SEC], { encoding: 'utf8', timeout: 25000 });
  const j = JSON.parse(out);
  if (!j || !j.access_token) throw new Error('token 获取失败: ' + String(out).slice(0, 120));
  _tok = j.access_token; _exp = jwtExp(_tok) || (Date.now() + 3600 * 1000);
  return _tok;
}

async function tokenAsync() {
  if (_tok && Date.now() < _exp - 60000) return _tok;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: CID, client_secret: SEC }).toString();
  const r = await fetch(TEP, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body });
  const j = await r.json();
  if (!j || !j.access_token) throw new Error('token 获取失败');
  _tok = j.access_token; _exp = jwtExp(_tok) || (Date.now() + 3600 * 1000);
  return _tok;
}

function objUrl(key, q) { return EP + '/' + BK + '/' + key + (q || ''); }

async function cloudReq(method, key, body, ctype, q) {
  for (let i = 0; i < 2; i++) {
    const t = await tokenAsync();
    const headers = { 'X-Storage-Token': t };
    if (ctype) headers['Content-Type'] = ctype;
    const r = await fetch(objUrl(key, q), { method: method, headers: headers, body: body });
    if (r.status === 401 || r.status === 403) { _tok = ''; continue; }
    return r;
  }
  throw new Error('对象存储鉴权失败');
}

async function listKeys(prefix) {
  const keys = [];
  let marker = '';
  for (let page = 0; page < 200; page++) {
    const q = '?list-type=2&prefix=' + encodeURIComponent(prefix) + (marker ? '&continuation-token=' + encodeURIComponent(marker) : '');
    const r = await cloudReq('GET', '', null, null, q);
    const xml = await r.text();
    if (!r.ok) throw new Error('list 失败 ' + r.status);
    const re = /<Key>([\s\S]*?)<\/Key>/g; let m;
    while ((m = re.exec(xml))) keys.push(m[1].replace(/&amp;/g, '&'));
    const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
    if (/<IsTruncated>true<\/IsTruncated>/.test(xml) && next) marker = next[1]; else break;
  }
  return keys;
}

function okFile(rel) {
  if (!rel || rel.indexOf('..') >= 0) return false;
  if (rel[0] === '.' || rel.indexOf('/.') >= 0) return false;
  return /\.(json|jpg|jpeg|png|webp)$/i.test(rel);
}

/* ---------- 启动恢复（同步，用 curl 并行下载） ---------- */
function restoreSync(dir) {
  if (!enabled || !dir) return 0;
  _root = path.resolve(dir);
  fs.mkdirSync(_root, { recursive: true });
  const t = tokenSync();
  const listUrl = objUrl('', '?list-type=2&prefix=' + encodeURIComponent(PREFIX));
  const xml = execFileSync('curl', ['-sS', '-m', '30', '-H', 'X-Storage-Token: ' + t, listUrl],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 35000 });
  const keys = []; let m; const re = /<Key>([\s\S]*?)<\/Key>/g;
  while ((m = re.exec(xml))) keys.push(m[1]);
  const rels = keys.map(k => k.slice(PREFIX.length)).filter(okFile);
  if (!rels.length) return 0;
  _hadCloudData = true;
  const args = ['-sS', '-m', '120', '--parallel', '--parallel-max', '8', '-H', 'X-Storage-Token: ' + t];
  let n = 0;
  rels.forEach(rel => {
    const dst = path.join(_root, rel);
    if (dst.indexOf(_root) !== 0) return;
    try { fs.mkdirSync(path.dirname(dst), { recursive: true }); } catch (e) {}
    args.push('-o', dst, objUrl(PREFIX + rel));
    n++;
  });
  execFileSync('curl', args, { timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
  _lastOk = Date.now();
  return n;
}

/* ---------- 写入镜像队列（异步，串行，失败重试） ---------- */
const pending = new Map();   // rel -> true（本地文件已经是最终内容，上传时直接读盘）
let running = false;

function relOf(p) {
  if (!_root || !p) return '';
  const abs = path.resolve(String(p));
  if (abs.indexOf(_root + path.sep) !== 0) return '';
  const rel = abs.slice(_root.length + 1).split(path.sep).join('/');
  return okFile(rel) ? rel : '';
}

function enqueue(p) {
  const rel = relOf(p);
  if (!rel) return;
  pending.set(rel, true);
  if (!running) schedule(0);
}

let _timer = null;
function schedule(ms) {
  if (_timer) return;
  _timer = setTimeout(() => { _timer = null; flush(); }, ms);
}

async function flush() {
  if (running) return;
  running = true;
  try {
    while (pending.size) {
      const rel = pending.keys().next().value;
      pending.delete(rel);
      const src = path.join(_root, rel);
      try {
        const buf = fs.readFileSync(src);
        const r = await cloudReq('PUT', PREFIX + rel, buf, 'application/octet-stream');
        if (!r.ok) throw new Error('PUT ' + r.status);
        _lastOk = Date.now(); _uploaded++;
      } catch (e) {
        _lastErr = String(e && e.message || e);
        // 重试：等 1 秒再放回队列（最多积压一份）
        setTimeout(() => { pending.set(rel, true); schedule(0); }, 1000);
        await new Promise(r => setTimeout(r, 1500));
      }
    }
  } finally { running = false; }
}

async function deleteKey(rel) {
  try {
    const r = await cloudReq('DELETE', PREFIX + rel);
    if (!r.ok && r.status !== 404) throw new Error('DELETE ' + r.status);
  } catch (e) { _lastErr = String(e && e.message || e); }
}

function watch(dir) {
  if (!enabled || !dir) return false;
  _root = path.resolve(dir);
  try { fs.mkdirSync(_root, { recursive: true }); } catch (e) {}
  const origWrite = fs.writeFileSync;
  const origUnlink = fs.unlinkSync;
  fs.writeFileSync = function (p) {
    const r = origWrite.apply(fs, arguments);
    try { enqueue(p); } catch (e) {}
    return r;
  };
  fs.unlinkSync = function (p) {
    const rel = relOf(p);
    const r = origUnlink.apply(fs, arguments);
    try { if (rel) { pending.delete(rel); deleteKey(rel); } } catch (e) {}
    return r;
  };
  // 退出前把待上传的刷掉
  try {
    process.on('SIGTERM', function () {
      try {
        if (pending.size && _root) {
          const t = tokenSync();
          pending.forEach(function (_v, rel) {
            try {
              const src = path.join(_root, rel);
              if (!fs.existsSync(src)) return;
              execFileSync('curl', ['-sS', '-m', '8', '-X', 'PUT', '-H', 'X-Storage-Token: ' + t,
                '--data-binary', '@' + src, objUrl(PREFIX + rel)], { timeout: 10000 });
            } catch (e) {}
          });
          pending.clear();
        }
      } catch (e) {}
      process.exit(0);
    });
  } catch (e) {}
  return true;
}

/* 把本地数据目录里所有数据文件推上云端（首次启用 / 手动兜底用） */
async function pushAll(dir) {
  if (!enabled) return { ok: false, error: '云端存储未启用' };
  const root = path.resolve(dir || _root);
  const queue = [];
  const walkQ = (d, base) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const it of list) {
      const rel = base ? base + '/' + it.name : it.name;
      if (it.isDirectory()) { if (it.name !== 'tmp') walkQ(path.join(d, it.name), rel); continue; }
      if (!okFile(rel)) continue;
      queue.push({ rel: rel, fp: path.join(d, it.name) });
    }
  };
  walkQ(root, '');
  let n = 0, fail = 0;
  for (const it of queue) {
    try {
      const buf = fs.readFileSync(it.fp);
      const r = await cloudReqAsync('PUT', PREFIX + it.rel, buf);
      if (r.ok) n++; else fail++;
    } catch (e) { fail++; }
  }
  _lastOk = Date.now();
  return { ok: true, pushed: n, failed: fail };
}

async function cloudReqAsync(method, key, body) {
  try { return await cloudReq(method, key, body, 'application/octet-stream'); }
  catch (e) { _lastErr = String(e && e.message || e); return { ok: false, status: 0 }; }
}

function status() {
  return { enabled: enabled, root: _root, prefix: PREFIX, pending: pending.size, uploaded: _uploaded,
    lastOk: _lastOk ? new Date(_lastOk).toISOString() : '', lastErr: _lastErr, hadCloudData: _hadCloudData };
}

module.exports = { enabled, restoreSync, watch, pushAll, status, listKeys };
