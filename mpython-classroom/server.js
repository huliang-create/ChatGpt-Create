/**
 * 掌控板编程小助手 · 服务端
 * 零依赖 Node HTTP 服务：托管静态页 + 代理豆包（火山方舟）模型接口 + 老师后台配置
 *
 * 环境变量（可选，优先级高于后台配置）：
 *   ARK_API_KEY       火山方舟 API Key
 *   ARK_MODEL         默认模型
 *   ARK_BASE_URL      接口地址
 *   ADMIN_PASSWORD    管理密码（设置了则后台不可改密码）
 *   PORT              监听端口
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || process.env.DEPLOY_RUN_PORT || 5000;
const PROVIDERS = {
  ark:      { name: '火山方舟（豆包）', base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-1-pro-260915',
              models: ['doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-lite-250915', 'doubao-seed-1-6-250615'] },
  deepseek: { name: 'DeepSeek',        base: 'https://api.deepseek.com/v1',            model: 'deepseek-flash',
              models: ['deepseek-flash', 'deepseek-v4-pro'] },
  dashscope: { name: '阿里百炼（通义千问）', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus',
              models: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen3-max'] },
  siliconflow: { name: '硅基流动',      base: 'https://api.siliconflow.cn/v1',          model: 'deepseek-ai/DeepSeek-V3',
              models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-R1'] }
};
const ARK_BASE = (process.env.ARK_BASE_URL || PROVIDERS.ark.base).replace(/\/+$/, '');
const ENV_KEY = (process.env.ARK_API_KEY || '').trim();
const ENV_MODEL = (process.env.ARK_MODEL || '').trim();
const DEFAULT_MODEL = ENV_MODEL || 'doubao-seed-2-1-pro-260915';
const ENV_ADMIN_PWD = (process.env.ADMIN_PASSWORD || '').trim();

const ROOT = __dirname;

/* ---------------- 找可写目录存配置 ----------------
   云端部署时代码目录是只读的，所以按优先级探测可写位置。
   优先 CONFIG_DIR 环境变量（持久卷），其次代码目录（本地开发），
   再次 /app/data 等常见挂载点，最后用 /tmp 兜底（重启会丢，但能立刻用）。 */
function pickDataDir() {
  const cands = [];
  if (process.env.CONFIG_DIR) cands.push(process.env.CONFIG_DIR);
  cands.push(path.join(ROOT, 'data'));
  cands.push('/app/data');
  cands.push('/data');
  cands.push(path.join(require('os').tmpdir(), 'mbhelper-data'));
  const tried = [];
  for (const d of cands) {
    try {
      fs.mkdirSync(d, { recursive: true });
      const probe = path.join(d, '.wtest');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return { dir: d, tried: tried };
    } catch (e) {
      tried.push(d + ' → ' + (e.code || e.message));
    }
  }
  return { dir: null, tried: tried };
}
const DIR_PICK = pickDataDir();
const DATA_DIR = DIR_PICK.dir;
/* ---------- 测试页面数据隔离：带 x-test-mode: 1 请求的数据写到 DATA_DIR/testdata，与正式数据互不影响 ---------- */
const { AsyncLocalStorage } = require('async_hooks');
const ALS = new AsyncLocalStorage();
function _isTest(){ const t = ALS.getStore(); return !!(t && t.test); }
function _tdir(){ if (!DATA_DIR) return null; return _isTest() ? path.join(DATA_DIR, 'testdata') : DATA_DIR; }
function _tf(name){ const d = _tdir(); return d ? path.join(d, name) : null; }
const PF = {
  get config(){ return _tf('config.json'); },
  get programs(){ return _tf('programs.json'); },
  get credits(){ return _tf('credits.json'); },
  get mastery(){ return _tf('mastery.json'); },
  get ledger(){ return _tf('ledger.json'); },
  get students(){ return _tf('students.json'); },
  get groups(){ return _tf('groups.json'); },
  get tasks(){ return _tf('tasks.json'); },
  get community(){ return _tf('community.json'); },
  get uspace(){ return _tf('uspace.json'); },
  get gspace(){ return _tf('gspace.json'); },
  get site2(){ return _tf('site2.json'); },
  get roundreq(){ return _tf('roundreq.json'); },
  get classes(){ return _tf('classes.json'); },
  get covers(){ return _tf('covers'); },
  get chatsDir(){ return _tf('chats'); },
  get chatsIndex(){ return _tf('chats_index.json'); },
  get inbox(){ return _tf('inbox.json'); },
  get msgs(){ return _tf('msgs.json'); },
  get sessions(){ return _tf('sessions.json'); },
  get stusess(){ return _tf('stusess.json'); }
};
const DATA_DIR_TRIED = DIR_PICK.tried;
// 随代码一起打包的默认配置（只读也能读）。部署换容器后靠它把 Key 带过去。
const BUNDLED_CONFIG_FILE = process.env.BUNDLED_CONFIG || path.join(ROOT, 'data', 'config.json');
let CONFIG_SOURCE = 'none';   // bundled | runtime | none

/* ---------------- 云端持久化：启动时先把对象存储里的数据拉回来（云端为准），再走 seed 兜底 ---------------- */
let CLOUD = null;
try { CLOUD = require('./cloudsync'); } catch (e) { console.log('[cloud] 模块加载失败:', e.message); }
if (CLOUD && CLOUD.enabled && DATA_DIR) {
  try {
    const n = CLOUD.restoreSync(DATA_DIR);
    console.log('[cloud] 从对象存储恢复 ' + n + ' 个数据文件 → ' + DATA_DIR);
  } catch (e) { console.log('[cloud] 恢复失败:', e.message); }
}

/* ---------------- 数据自举：部署或实例重建后，数据目录为空时从源码 seed/ 恢复快照 ---------------- */
(function bootstrapSeed() {
  try {
    const SEED = path.join(ROOT, 'seed');
    if (!DATA_DIR || !fs.existsSync(SEED)) return;
    let copied = 0;
    fs.readdirSync(SEED).forEach(f => {
      if (!/^[\w.-]+\.json$/.test(f)) return;
      const dst = path.join(DATA_DIR, f);
      if (!fs.existsSync(dst)) { fs.copyFileSync(path.join(SEED, f), dst); copied++; }
    });
    const seedChats = path.join(SEED, 'chats');
    if (fs.existsSync(seedChats)) {
      const dstDir = path.join(DATA_DIR, 'chats');
      if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true });
      fs.readdirSync(seedChats).forEach(f => {
        if (!/^[\w.-]+\.json$/.test(f)) return;
        const dst = path.join(dstDir, f);
        if (!fs.existsSync(dst)) { fs.copyFileSync(path.join(seedChats, f), dst); copied++; }
      });
    }
    if (copied > 0) console.log('[seed] restored', copied, 'files from seed/');
  } catch (e) { console.log('[seed] bootstrap failed:', e.message); }
})();

/* ---------------- 测试数据自举：DATA_DIR/testdata 为空时，用源码 testseed/ 建一份虚拟班级数据（与正式数据隔离） ---------------- */
(function bootstrapTestSeed() {
  try {
    if (!DATA_DIR) return;
    const TD = path.join(DATA_DIR, 'testdata');
    if (fs.existsSync(path.join(TD, 'students.json'))) return;
    fs.mkdirSync(TD, { recursive: true });
    const TS = path.join(ROOT, 'testseed');
    let n = 0;
    if (fs.existsSync(TS)) {
      fs.readdirSync(TS).forEach(f => {
        if (!/^[\w.-]+\.json$/.test(f)) return;
        const dst = path.join(TD, f);
        if (!fs.existsSync(dst)) { fs.copyFileSync(path.join(TS, f), dst); n++; }
      });
    }
    console.log('[testseed] 测试数据目录初始化', n, 'files →', TD);
  } catch (e) { console.log('[testseed] failed:', e.message); }
})();

/* 开启写入镜像：数据目录里任何写入/删除都自动同步到对象存储 */
if (CLOUD && CLOUD.enabled && DATA_DIR) {
  try {
    CLOUD.watch(DATA_DIR);
    console.log('[cloud] 写入镜像已开启 → ' + DATA_DIR);
    // 首次启用（云端还没有数据）时，把当前本地数据全量推上去
    if (!CLOUD.status().hadCloudData) {
      setTimeout(function () {
        CLOUD.pushAll(DATA_DIR).then(function (r) { console.log('[cloud] 首次全量推送:', JSON.stringify(r)); })
          .catch(function (e) { console.log('[cloud] 首次全量推送失败:', e.message); });
      }, 3000);
    }
  } catch (e) { console.log('[cloud] 开启写入镜像失败:', e.message); }
}

/* ---------------- 配置读写 ---------------- */
const IMG_BASE_DEFAULT = 'https://ark.cn-beijing.volces.com/api/v3';
const IMG_MODEL_DEFAULT = 'doubao-seedream-5-0-flash-260915';
/* 图片模型（AI 作品封面）服务商：选服务商 → 接口地址和模型都自动带出来，只填 Key 就行 */
const IMG_PROVIDERS = {
  ark: { name: '火山方舟（豆包 Seedream）', base: 'https://ark.cn-beijing.volces.com/api/v3',
         models: ['doubao-seedream-5-0-flash-260915', 'doubao-seedream-4-0-260415', 'doubao-seedream-4-5-251128', 'doubao-seedream-5-5-261028', 'doubao-seedream-5-0-pro-260628', 'doubao-seedream-4-0-250828', 'doubao-seedream-3-0-t2i-250415'],
         hint: '方舟图片接口：POST https://ark.cn-beijing.volces.com/api/v3/images/generations，认证方式 Bearer ARK_API_KEY（火山方舟的 Key，文字和图片通用）。模型要在「火山方舟 → 开通管理」里开通才可用；点「测试」会自动按 5-0-flash → 4-0 → 4-5 → 5-5 → 5-0-pro 顺序挑一个能出图的，并自动绑定保存。' },
  dashscope: { name: '阿里百炼（通义千问）', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
         models: ['qwen-image-3.0-pro', 'qwen-image-3.0', 'qwen-image-2.1-pro', 'qwen-image-2.1-turbo'],
         hint: '阿里云百炼控制台 → API-KEY 管理，复制 Key（sk- 开头）。' },
  siliconflow: { name: '硅基流动（Kolors 免费）', base: 'https://api.siliconflow.cn/v1',
         models: ['Kwai-Kolors/Kolors', 'Qwen/Qwen-Image', 'Tongyi-MAI/Z-Image-Turbo', 'black-forest-labs/FLUX.1-schnell'],
         hint: 'siliconflow.cn → API 密钥。Kwai-Kolors/Kolors 目前免费，适合学校用。' },
  custom: { name: '自定义（OpenAI 兼容 images/generations）', base: '', models: [],
         hint: '填任何 OpenAI 兼容的图片生成接口地址（以 /v1 这类版本号结尾），模型名照服务商文档填。' }
};
function imgProvidersInfo() {
  return Object.keys(IMG_PROVIDERS).map(function (k) {
    return { key: k, name: IMG_PROVIDERS[k].name, base: IMG_PROVIDERS[k].base, models: IMG_PROVIDERS[k].models || [], hint: IMG_PROVIDERS[k].hint || '' };
  });
}
function imgProvOf(base) {
  const b = String(base || '');
  if (/ark\.cn-beijing\.volces\.com/.test(b)) return 'ark';
  if (/dashscope\.aliyuncs\.com/.test(b)) return 'dashscope';
  if (/api\.siliconflow\.cn/.test(b)) return 'siliconflow';
  return 'custom';
}
const SENSITIVE_DEFAULT = ['傻逼','傻B','煞笔','去死','滚蛋','死胖子','蠢猪','猪头','王八蛋','混蛋','白痴','神经病','丑八怪','打死你','杀了你','色情','裸照','黄片','约炮','做爱','赌场','赌博','吸毒','毒品','自杀','跳楼','贱人','草泥马','卧槽','我操','fuck','shit','bitch','加微信','加我微信','微信号','加QQ','QQ号','代写作业','代做作业','免费领取','点击领奖','刷钻','贷款','博彩'];
let CONFIG = { apiKey: '', model: '', apiBase: '', adminPassword: '', chatCost: 0.2, flowCost: 0.5, codeCost: 2, adjustCost: 0.5, hintCost: 2, chatRoundLimit: 50, taskGuideOn: true,
  imgKey: '', imgModel: IMG_MODEL_DEFAULT, imgBase: IMG_BASE_DEFAULT, sensitiveWords: SENSITIVE_DEFAULT.slice(), sensitiveAI: true,
  grade: { wComplete: 40, wFlow: 20, wIndep: 30, wDetail: 10, cutS: 90, cutA: 75, cutB: 60 },
  reward: { like: 1, fav: 2, star: 10 },
  defaultGroupCredits: 0,
  aiImg: { avatar: false, cover: true, pattern: false, work: false, all: false, classes: [], groups: [], users: [] } };
function readCfgFile(f) {
  if (!f) return null;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return (j && typeof j === 'object') ? j : null;
  } catch (e) { return null; }
}

function applyCfg(j) {
  if (!j) return;
  if (j.apiKey !== undefined) CONFIG.apiKey = String(j.apiKey || '');
  if (j.model !== undefined) CONFIG.model = String(j.model || '');
  if (j.apiBase !== undefined) CONFIG.apiBase = String(j.apiBase || '');
  if (j.adminPassword !== undefined) CONFIG.adminPassword = String(j.adminPassword || '');
  if (j.chatDailyLimit !== undefined) { const v = Number(j.chatDailyLimit); CONFIG.chatDailyLimit = (isFinite(v) && v >= 0) ? Math.floor(v) : 0; }
  ['chatCost', 'flowCost', 'codeCost', 'adjustCost', 'hintCost'].forEach(function (k) {
    if (j[k] !== undefined) { const v = Number(j[k]); if (isFinite(v) && v >= 0 && v <= 100) CONFIG[k] = Math.round(v * 100) / 100; }
  });
  if (j.chatRoundLimit !== undefined) { const v = Number(j.chatRoundLimit); if (isFinite(v) && v >= 0) CONFIG.chatRoundLimit = Math.floor(v); }
  if (j.grade && typeof j.grade === 'object') {
    Object.keys(CONFIG.grade).forEach(function (k) { const v = Number(j.grade[k]); if (isFinite(v) && v >= 0) CONFIG.grade[k] = v; });
  }
  if (j.taskGuideOn !== undefined) CONFIG.taskGuideOn = !!j.taskGuideOn;
  if (j.defaultGroupCredits !== undefined) { const _dg = Number(j.defaultGroupCredits); if (isFinite(_dg) && _dg >= 0) CONFIG.defaultGroupCredits = _dg; }
  if (j.imgKey !== undefined) CONFIG.imgKey = String(j.imgKey || '');
  if (j.imgModel !== undefined) CONFIG.imgModel = String(j.imgModel || '');
  if (j.imgBase !== undefined) CONFIG.imgBase = String(j.imgBase || '');
  /* 老版本默认的 doubao-seedream-3-0-t2i 在方舟已下线，自动换成现在的默认模型 */
  if (CONFIG.imgModel === 'doubao-seedream-3-0-t2i-250415') CONFIG.imgModel = IMG_MODEL_DEFAULT;
  if (Array.isArray(j.sensitiveWords)) CONFIG.sensitiveWords = j.sensitiveWords.map(function (w) { return String(w || '').trim(); }).filter(function (w) { return !!w; });
  if (j.sensitiveAI !== undefined) CONFIG.sensitiveAI = !!j.sensitiveAI;
  if (j.reward && typeof j.reward === 'object') {
    ['like', 'fav', 'star'].forEach(function (k) { const v = Number(j.reward[k]); if (isFinite(v) && v >= 0 && v <= 1000) CONFIG.reward[k] = Math.round(v * 100) / 100; });
  }
  if (j.aiImg && typeof j.aiImg === 'object') {
    ['avatar', 'cover', 'pattern', 'work', 'all'].forEach(function (k) { if (j.aiImg[k] !== undefined) CONFIG.aiImg[k] = !!j.aiImg[k]; });
    ['classes', 'groups', 'users'].forEach(function (k) { if (Array.isArray(j.aiImg[k])) CONFIG.aiImg[k] = j.aiImg[k].map(String).slice(0, 500); });
  }
}

/* ---------- 积分扣费（AI 用量按次计费，价格后台可改） ---------- */
function costOf(name) { const v = Number(CONFIG[name]); return (isFinite(v) && v > 0) ? Math.round(v * 100) / 100 : 0; }
function fmtBal(st) { return Math.round(Number(st.credits || 0) * 100) / 100; }
/* 余额检查：不够则直接回 403 并返回 false */
function chargeCheck(st, amount, res) {
  if (st && st.teacher) return true; /* 教师账号不扣积分 */
  if (amount <= 0) return true;
  if (fmtBal(st) + 1e-9 < amount) {
    sendJSON(res, 403, { ok: false, error: '积分不够啦（这次需要 ' + amount + ' 积分，你还剩 ' + fmtBal(st) + '），快找老师加积分吧', need: amount, left: fmtBal(st), noCredits: true });
    return false;
  }
  return true;
}
/* 结算：AI 调用成功后扣减，由调用方随后 saveStudents */
function chargeSettle(st, amount, reason) {
  if (st && st.teacher) return; /* 教师账号不扣积分 */
  if (amount > 0) {
    st.credits = Math.max(0, Math.round((Number(st.credits || 0) - amount) * 100) / 100);
    ledgerAdd(st, -amount, reason || 'AI 消耗', 'spend');
  }
}
/* 取当前进行中的任务（最新一条且该生未提交） */
function currentGuideTask(sid) {
  if (CONFIG.taskGuideOn === false) return null;
  try {
    const ts = loadTasks().filter(function (t) { return !(t.submissions && t.submissions[sid]); });
    ts.sort(function (a, b) { return String(b.created).localeCompare(String(a.created)); });
    return ts[0] || null;
  } catch (e) { return null; }
}

function loadConfig() {
  // 1. 随代码打包的默认配置（换容器也不丢）
  const bundled = readCfgFile(BUNDLED_CONFIG_FILE);
  if (bundled) { applyCfg(bundled); CONFIG_SOURCE = 'bundled'; }
  // 2. 可写目录里的实时配置，优先级更高（后台改过的）
  const live = readCfgFile(PF.config);
  if (live) { applyCfg(live); CONFIG_SOURCE = 'runtime'; }
}
function saveConfig() {
  if (!PF.config) {
    console.error('保存配置失败: 找不到可写目录', JSON.stringify(DATA_DIR_TRIED));
    return false;
  }
  try {
    fs.mkdirSync(_tdir(), { recursive: true });
    fs.writeFileSync(PF.config, JSON.stringify(CONFIG, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('保存配置失败:', e.message);
    return false;
  }
}
loadConfig();

function effectiveKey(reqKey) { return String(reqKey || '').trim() || CONFIG.apiKey || ENV_KEY; }
function effectiveModel(reqModel, reqBase) {
  const base = reqBase || effectiveBase();
  return resolveModel(base, String(reqModel || '').trim() || CONFIG.model || '').model;
}
function effectiveBase(reqBase) {
  return (String(reqBase || '').trim() || CONFIG.apiBase || ARK_BASE).replace(/\/+$/, '');
}
function providerName(base) {
  for (const k in PROVIDERS) { if (base.indexOf(PROVIDERS[k].base) === 0) return PROVIDERS[k].name; }
  return '自定义接口';
}

/* 接口地址属于哪个服务商：ark / deepseek / custom */
function providerKey(base) {
  const b = String(base || '');
  if (/ark\.cn-beijing\.volces\.com/.test(b)) return 'ark';
  if (/api\.deepseek\.com/.test(b)) return 'deepseek';
  if (/dashscope\.aliyuncs\.com/.test(b)) return 'dashscope';
  if (/api\.siliconflow\.cn/.test(b)) return 'siliconflow';
  return 'custom';
}

/* 模型名像不像这个服务商的：豆包用 doubao/seed，DeepSeek 用 deepseek */
function modelBelongsTo(key, model) {
  const m = String(model || '');
  if (!m) return false;
  if (key === 'ark') return /doubao|seed|ep-20/i.test(m);
  if (key === 'deepseek') return /deepseek/i.test(m);
  if (key === 'dashscope') return /qwen|qwq|wan/i.test(m);
  return true;
}

/* 把模型名纠正到和服务商匹配：
   - 留空 → 用该服务商默认模型
   - 明显串台（DeepSeek 地址配了豆包模型名）→ 用该服务商默认模型
   返回 { model, fixed, reason } */
function resolveModel(base, model) {
  const key = providerKey(base);
  const m = String(model || '').trim();
  const def = PROVIDERS[key] ? PROVIDERS[key].model : DEFAULT_MODEL;
  if (!m) return { model: def, fixed: true, reason: '模型名留空，已按接口地址自动选 ' + def };
  if (key !== 'custom' && !modelBelongsTo(key, m)) {
    return { model: def, fixed: true, reason: '模型名「' + m + '」不属于' + PROVIDERS[key].name + '，已自动改为 ' + def };
  }
  return { model: m, fixed: false, reason: '' };
}

/* 上游报错里常带着「支持哪些模型名」，抓出来给学生端/后台用 */
function parseModelHint(msg) {
  const t = String(msg || '');
  const m = t.match(/supported (?:API )?model names? (?:are|is)\s+([^.;]+?)(?:,\s*but you passed|\.|;|$)/i);
  if (!m) return [];
  return m[1].split(/,\s*|\s+or\s+/).map(function (x) {
    return x.replace(/^["'`]|["'`]$/g, '').trim();
  }).filter(function (x) { return x && x.length < 80; }).slice(0, 8);
}
function keySource() {
  if (CONFIG.apiKey) return 'file';
  if (ENV_KEY) return 'env';
  return 'none';
}
function adminPassword() { return ENV_ADMIN_PWD || CONFIG.adminPassword; }

/* ---------------- 登录令牌（内存，重启失效） ---------------- */
const TEST_ADMINS=new Map(), TEST_STUDENTS=new Map();
function adminTokens(){return _isTest()?TEST_ADMINS:TOKENS}
function studentTokens(){return _isTest()?TEST_STUDENTS:STU_TOKENS}
const TOKENS = new Map(); // token -> expireTs
const TOKEN_TTL = 24 * 3600 * 1000;
/* 令牌落盘（sessions.json），服务重启/重新部署后不用重新输密码 */
function _sessFile() { return _tf('sessions.json'); }
function loadSess() {
  try {
    const f = _sessFile(); if (!f) return;
    const o = jLoad(f, {});
    Object.keys(o || {}).forEach(function (k) { if (o[k] > Date.now()) adminTokens().set(k, o[k]); });
  } catch (e) {}
}
function saveSess() {
  if(_isTest())return;
  try {
    const f = _sessFile(); if (!f) return;
    const o = {};
    adminTokens().forEach(function (v, k) { if (v > Date.now()) o[k] = v; });
    jSave(f, o);
  } catch (e) {}
}
function issueToken() {
  const t = crypto.randomBytes(24).toString('hex');
  adminTokens().set(t, Date.now() + TOKEN_TTL);
  saveSess();
  return t;
}
/* 后台鉴权：管理令牌，或者「已登录教师」的学生端令牌（教师免密进后台） */
function adminOk(req) {
  const t = String(req.headers['x-admin-token'] || '').trim();
  if (t) {
    const exp = adminTokens().get(t);
    if (exp && exp >= Date.now()) return true;
    if (exp) adminTokens().delete(t);
  }
  try {
    const sk = String(req.headers['x-stu-token'] || '').trim();
    const sid = sk ? studentTokens().get(sk) : null;
    if (sid) {
      const st = loadStudents()[sid];
      if (st && st.teacher && !st.disabled) return true;
    }
  } catch (e) {}
  return false;
}
setInterval(() => {
  const now = Date.now();
  for(const table of [TOKENS,TEST_ADMINS]) for(const [t,exp] of table) if(exp<now)table.delete(t);
}, 600000).unref();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

/* ---------------- 模型提示词 ---------------- */
function buildSystemPrompt(extra) {
  var base = [
    '你是一位掌控板（ESP32，MicroPython 固件）编程老师，帮小学生把想法变成程序。',
    '【任务】根据学生描述，生成完整可直接运行的 main.py。',
    '【掌控板有的能力，这些都能用】',
    'OLED 屏幕：oled.DispChar(文字, x, y)，每行最多 8 个汉字，最多 4 行，改完 oled.show()；',
    '按键 A、B：button_a.value()==0 表示按下，可读短按和长按约 1 秒；',
    '触摸键 P/Y/T/H/O/N：对象名 touchPad_P ~ touchPad_N，is_pressed() 判断是否被摸到；',
    '三颗 RGB 灯：rgb[0]/rgb[1]/rgb[2] 各赋 (R,G,B) 三元组后 rgb.write()；',
    '蜂鸣器：import music 后，music.pitch(频率, 时长毫秒) 发音（频率越大音越高，262=中音do、523=高音do），music.play("C4:4 E4:4 G4:4") 播音符，music.play(music.BA_DING) 播内置音效；',
    '光线传感器：light.read() 返回 0~4095，越亮数值越大；',
    '声音传感器：sound.read() 返回 0~4095，声音越大数值越大；',
    '加速度传感器：accelerometer.get_x()/get_y()/get_z() 测倾斜、摇晃、翻转、掉落（平放时 z 约等于 1）；',
    'WiFi 联网（掌控板有 WiFi，仅支持 2.4G 热点，不支持 5G）：',
    '  连接：my_wifi = wifi() 然后 my_wifi.connectWiFi("WiFi名称", "密码")，用 my_wifi.sta.isconnected() 查是否连上；',
    '  发请求：import urequests，urequests.get("http://地址") 取数据、urequests.post("http://地址", json={"键":"值"}, headers={"Content-Type":"application/json"}) 发数据；用返回对象 .text 读内容，用完 .close()；',
    '  WiFi 名和密码不能有中文；联网是慢操作，连的时候要给学生几秒等待提示。',
    '【掌控板没有这些，绝对不要用，也不要假装能用】磁力计/方位传感器（测不了方向）、陀螺仪（测不了转了几圈）、摄像头、GPS、5G WiFi、触摸屏。',
    '【代码要求，严格按此写法，写错会报错】',
    '开头固定写 from mpython import *（不要只导入具体名字）；需要联网时再加 import urequests；',
    '计时用 from time import sleep_ms, ticks_ms, ticks_diff；',
    'RGB 灯：rgb 里有 3 颗灯，每颗灯赋一个 (R,G,B) 三元组，例如 rgb[0] = (255, 0, 0)、rgb[1] = (255, 0, 0)、rgb[2] = (255, 0, 0)，三颗都赋完再调用 rgb.write() 才亮；',
    '⚠ 屏幕和灯的方法名不一样，绝对不能混：屏幕是 oled.show()，灯是 rgb.write()。写 rgb.show() 会直接报 AttributeError: NeoPixel object has no attribute show；',
    '⚠ 另外两个高频错：rgb[0] 必须赋 (255, 0, 0) 这种带括号的三元组，写成 rgb[0] = 255 是错的；掌控板也没有 rgb.enable()，不要写；',
    '屏幕显示：只用 oled.DispChar(文字, x, y)，不要用 oled.text；一行最多 8 个汉字，屏幕最多 4 行；改完内容要调用 oled.show()；清屏用 oled.fill(0)；',
    '按键：button_a.value()==0 表示按下，要做边沿检测防重复触发；长按用 ticks_diff(ticks_ms(), 按下时刻) >= 1000 判断；',
    '代码要完整可运行，注释用中文，写给小学生看。',
    '【正确写法示例，照这个格式写，不要自己发明】',
    'from mpython import *',
    'from time import sleep_ms, ticks_ms, ticks_diff',
    'rgb[0] = (255, 0, 0)',
    'rgb[1] = (255, 0, 0)',
    'rgb[2] = (255, 0, 0)',
    'rgb.write()',
    'oled.fill(0)',
    'oled.DispChar("红灯亮了", 0, 0)',
    'oled.show()',
    '【输出格式，必须严格遵守，不要用 markdown 标题或加粗】',
    '第一段：用 1~2 句话夸一夸并确认学生的设计；',
    '第二段：另起一行写「功能说明：」，然后用 3~5 条短句说清这个程序运行后会发生什么，每条以「· 」开头，写学生能懂的话（例如：· 按下按键A，三颗灯一起变红）；',
    '第三段：另起一行输出完整程序，放在 ```python 代码块里，代码块外不要再写别的内容；',
    '第四段：如果学生这次是在上一版基础上修改，另起一行写「这次改了：」，用一句话说清改了什么；不是修改就省略这一段。',
    '如果学生要的功能掌控板做不到或和掌控板无关，友好地说明"板子上没有这个零件"，并从上面【掌控板有的能力】里挑一个能实现类似玩法的方案建议给他。'
  ];
  /* v4.8 测试：没提声音就别加声音代码（只在测试页生效，验收后再全量） */
  if (_isTest()) {
    base.push('【声音规则，必须遵守】只有当学生这次的需求里明确提到了声音（响、叫、滴、蜂鸣器、音乐、提示音、报警声等），才写 import music 和 music.pitch() / music.play() 的代码；学生的需求里没提声音，就绝对不要自己加蜂鸣器、音乐、提示音相关的任何代码。');
  }
  if (extra && extra.length) { base.push(''); base.push.apply(base, extra); }
  return base.join('\n');
}

/* 把学生最近几次的操作拼成一段上下文，让改动有依据 */
function buildHistoryPrompt(history) {
  if (!Array.isArray(history) || !history.length) return '';
  const items = history.slice(-3);
  const lines = items.map(function (h, i) {
    const t = String(h && h.text || '').slice(0, 200);
    const d = String(h && h.desc || '').replace(/\s+/g, ' ').slice(0, 260);
    return '第' + (i + 1) + '次：学生说「' + t + '」' + (d ? ' → 程序功能：' + d : '');
  });
  return [
    '【这个学生前几次的操作记录，按时间从早到晚】',
    lines.join('\n'),
    '【重要】这次请求是在上面基础上的继续调整。请：',
    '1. 保持与前几版一致的功能，不要把他之前做好的功能弄丢；',
    '2. 只改动他这次要求的部分；',
    '3. 如果这次要求与前几次冲突，以这次为准，并在「这次改了：」里说明。'
  ].join('\n');
}

/* ---------------- 程序版本存储（JSON 文件，整目录可迁移） ---------------- */
function loadPrograms() {
  if (!PF.programs) return [];
  try {
    const j = JSON.parse(fs.readFileSync(PF.programs, 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch (e) { return []; }
}
function savePrograms(list) {
  if (!PF.programs) return false;
  try {
    fs.mkdirSync(_tdir(), { recursive: true });
    fs.writeFileSync(PF.programs, JSON.stringify(list, null, 2), 'utf8');
    return true;
  } catch (e) { return false; }
}
function stripCode(p) {
  return { version: p.version, type: p.type, idea: p.idea, rules: p.rules, time: p.time };
}

function loadCredits() { if (!PF.credits) return {}; try { const j = JSON.parse(fs.readFileSync(PF.credits, 'utf8')); return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {}; } catch (e) { return {}; } }
function saveCredits(o) { if (!PF.credits) return false; try { fs.mkdirSync(_tdir(), { recursive: true }); fs.writeFileSync(PF.credits, JSON.stringify(o, null, 2), 'utf8'); return true; } catch (e) { return false; } }
function defaultCredits() { const v = Number(CONFIG.defaultCredits); return (isFinite(v) && v >= 0) ? v : 10; }
/* ---------- 积分流水：每次变动记一条（来源 + / 消耗 -），每个学生最多留 300 条 ---------- */
function loadLedger() { if (!PF.ledger) return {}; try { const j = JSON.parse(fs.readFileSync(PF.ledger, 'utf8')); return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {}; } catch (e) { return {}; } }
function saveLedger(o) { if (!PF.ledger) return false; try { fs.mkdirSync(_tdir(), { recursive: true }); fs.writeFileSync(PF.ledger, JSON.stringify(o), 'utf8'); return true; } catch (e) { return false; } }
/* st 必须是已经改完 credits 的对象，b 记录变动后的余额 */
function ledgerAdd(st, delta, reason, kind) {
  try {
    if (!st || !st.id || !PF.ledger || st.teacher) return;
    const d = Math.round(Number(delta || 0) * 100) / 100;
    if (!d) return;
    const L = loadLedger();
    const arr = Array.isArray(L[st.id]) ? L[st.id] : [];
    arr.push({ t: Date.now(), d: d, r: String(reason || '').slice(0, 46), k: kind || (d > 0 ? 'gain' : 'spend'), b: Math.round((Number(st.credits) || 0) * 100) / 100 });
    L[st.id] = arr.slice(-300);
    saveLedger(L);
  } catch (e) {}
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > (limit || 64 * 1024)) { tooBig = true; return; }  // 继续消耗数据，保证能回 400 而不是断连
      if (!tooBig) chunks.push(c);
    });
    req.on('end', () => tooBig ? reject(new Error('请求内容太大')) : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/* ---------------- 并发闸门 + 长连接池（支撑一个班同时使用） ---------------- */
const ARK_MAX_CONCURRENT = parseInt(process.env.ARK_MAX_CONCURRENT || '50', 10);
const ARK_TIMEOUT_MS = parseInt(process.env.ARK_TIMEOUT_MS || '60000', 10);
/* 输出上限：DeepSeek-V4 这类模型会先"想"再写，思考也占 token。
   4096 时复杂需求（如红绿灯模拟器+6个触摸键+长按判定）思考就把额度用光，正文是空的。 */
const MAX_OUT_TOKENS = parseInt(process.env.MAX_OUT_TOKENS || '16384', 10);
/* 流式：只要还在吐字就不算超时，这里只是兜底 */
const STREAM_TIMEOUT_MS = parseInt(process.env.STREAM_TIMEOUT_MS || '180000', 10);
let arkRunning = 0;
const arkWaiters = [];

function arkAcquire() {
  return new Promise((resolve) => {
    const grant = () => {
      arkRunning++;
      resolve(() => {
        arkRunning--;
        const next = arkWaiters.shift();
        if (next) next();
      });
    };
    if (arkRunning < ARK_MAX_CONCURRENT) grant();
    else arkWaiters.push(grant);
  });
}

// 复用 TLS 连接，避免 40 人同时点的时候重复握手拖慢速度
const ARK_AGENT = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 24,
  keepAliveMsecs: 15000
});

/* ---------------- 调方舟 ---------------- */
async function callArk(opts) {
  const release = await arkAcquire();
  try {
    return await callArkRaw(opts);
  } finally {
    release();
  }
}

/* 板子报错后的修错提示词：把报错 + 原程序一起给模型，要求它说人话 + 只改坏的地方 */
function buildFixPrompt(errText, code) {
  return [
    '这个学生把程序刷到掌控板（mPython 固件，1.3 寸黑白 OLED）上运行，板子报错了。请帮他把程序改对。',
    '',
    '【板子打印的报错】',
    String(errText || '').slice(0, 1500),
    '',
    '【出错的程序】',
    '```python',
    String(code || '').slice(0, 6000),
    '```',
    '',
    '【要求】',
    '1. 先看清是第几行、哪个 API 用错了，不要瞎改；',
    '2. 保持原来的功能不变，别把学生已经做好的功能删掉；',
    '3. 只能用掌控板上真实存在的 API：from mpython import *、oled.DispChar(文字, x, y)、oled.show()、oled.fill(0)、rgb[0]=(255,0,0) 这种带括号的三元组再 rgb.write()、button_a.value()==0 判断按下、touchPad_P.is_pressed()、light.read()、sound.read()、accelerometer.get_x()/get_y()/get_z()、import music 后 music.pitch()/music.play()、wifi() 连接 my_wifi.connectWiFi(名称, 密码)、import urequests 发网络请求、from time import sleep_ms, ticks_ms, ticks_diff；',
    '   注意：rgb[0] 必须赋 (R,G,B) 三元组，写成 rgb[0]=255 是错的；',
    '4. 绝对不能用掌控板上没有的东西：rgb.enable()、rgb.show()、oled.text()、touch.P.read()、from utime import、磁力计、陀螺仪；',
    '5. 报错是 NeoPixel object has no attribute show 时，说明把灯当成屏幕了：rgb.show() 全部改成 rgb.write()（只有屏幕才用 oled.show()）；',
    '6. 如果报错是语法或缩进问题，整体检查一遍缩进；',
    '7. 注意分辨：板子开机/复位时串口会打印欢迎语和版本信息（如「掌控板有wifi,可设置WiFi连接」、MicroPython v2.4.0 之类），这些是正常的启动问候，不是报错；WiFi 连接过程打印的正在连接信息也不是报错。只有 Traceback (most recent call last): 开头的段落才是真正的报错。',
    '',
    '【输出格式，严格遵守，不要用 markdown 标题或加粗】',
    '第一段：另起一行写「错在哪：」，用 1~2 句小学生听得懂的话说明问题，不要堆术语；',
    '第二段：另起一行写「功能说明：」，3~5 条短句说清改好后程序会做什么，每条以「· 」开头；',
    '第三段：另起一行输出修好的完整程序，放在 ```python 代码块里，代码块外不要再写别的；',
    '第四段：另起一行写「这次改了：」一句话说明改了什么。'
  ].join('\n');
}

function callArkRaw({ apiKey, model, text, timeoutMs, base, history, prompt }) {
  return new Promise((resolve, reject) => {
    const useBase = base || ARK_BASE;
    const isArk = /ark\.cn-beijing\.volces\.com/.test(useBase);
    const rModel = resolveModel(useBase, model).model;   // 模型名跟服务商对齐，避免串台报 400
    const msgs = [{ role: 'system', content: buildSystemPrompt() }];
    const hp = buildHistoryPrompt(history);
    if (hp) msgs.push({ role: 'system', content: hp });
    msgs.push({ role: 'user', content: prompt || ('【学生说】' + text) });
    const payloadObj = {
      model: rModel,
      messages: msgs
    };
    // 火山方舟特有：关掉深度思考 + 用 max_completion_tokens；其他 OpenAI 兼容服务用 max_tokens
    if (isArk) {
      payloadObj.thinking = { type: 'disabled' };
      payloadObj.max_completion_tokens = MAX_OUT_TOKENS;
    } else {
      payloadObj.max_tokens = MAX_OUT_TOKENS;
      payloadObj.temperature = 0.7;
    }
    const payload = JSON.stringify(payloadObj);

    const u = new URL(useBase.replace(/\/+$/, '') + '/chat/completions');
    const isHttps = u.protocol !== 'http:';
    const lib = isHttps ? https : require('http');
    const opt = {
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': 'Bearer ' + apiKey
      },
      timeout: timeoutMs || ARK_TIMEOUT_MS
    };
    if (isHttps) opt.agent = ARK_AGENT;
    const req = lib.request(opt, (resp) => {
      let data = '';
      resp.setEncoding('utf8');
      resp.on('data', (d) => { data += d; });
      resp.on('end', () => {
        let j = null;
        try { j = JSON.parse(data); } catch (e) {}
        if (resp.statusCode >= 200 && resp.statusCode < 300 && j) {
          const choice = j.choices && j.choices[0];
          const content = choice && choice.message && choice.message.content;
          if (typeof content === 'string' && content.trim()) resolve({ reply: content });
          else if (choice && choice.finish_reason === 'length') {
            reject(new Error('这个想法有点复杂，AI 想到一半被打断了（字数用完了）'));
          } else reject(new Error('模型没有返回文字内容'));
        } else {
          let msg = '';
          if (j && j.error) msg = j.error.message || j.error.code || JSON.stringify(j.error);
          else msg = data.slice(0, 200);
          const hint = resp.statusCode === 401 ? '（API Key 无效或已禁用）'
            : resp.statusCode === 403 ? '（API Key 没有该模型权限）'
            : resp.statusCode === 404 ? '（模型名不对，或该模型未开通）'
            : resp.statusCode === 429 ? '（调用太频繁或额度不足）'
            : '';
          reject(new Error('模型接口返回 ' + resp.statusCode + hint + '：' + msg));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('模型响应超时')); });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

/* 流式调用：边生成边把文字推给前端。
   复杂需求要 40~60 秒，一次等完用户会以为卡死了，还会撞上超时。 */
function callArkStream({ apiKey, model, text, timeoutMs, base, history, prompt, onDelta }) {
  return new Promise((resolve, reject) => {
    const useBase = base || ARK_BASE;
    const isArk = /ark\.cn-beijing\.volces\.com/.test(useBase);
    const rModel = resolveModel(useBase, model).model;
    const msgs = [{ role: 'system', content: buildSystemPrompt() }];
    const hp = buildHistoryPrompt(history);
    if (hp) msgs.push({ role: 'system', content: hp });
    msgs.push({ role: 'user', content: prompt || ('【学生说】' + text) });
    const payloadObj = { model: rModel, messages: msgs, stream: true };
    if (isArk) {
      payloadObj.thinking = { type: 'disabled' };
      payloadObj.max_completion_tokens = MAX_OUT_TOKENS;
    } else {
      payloadObj.max_tokens = MAX_OUT_TOKENS;
      payloadObj.temperature = 0.7;
    }
    const payload = JSON.stringify(payloadObj);

    const u = new URL(useBase.replace(/\/+$/, '') + '/chat/completions');
    const isHttps = u.protocol !== 'http:';
    const lib = isHttps ? https : require('http');
    const opt = {
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': 'Bearer ' + apiKey,
        'Accept': 'text/event-stream'
      },
      timeout: timeoutMs || STREAM_TIMEOUT_MS
    };
    if (isHttps) opt.agent = ARK_AGENT;

    let acc = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve({ reply: acc });
    };

    const req = lib.request(opt, (resp) => {
      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        let d = '';
        resp.setEncoding('utf8');
        resp.on('data', (x) => { d += x; });
        resp.on('end', () => {
          let msg = d.slice(0, 200);
          try { const j = JSON.parse(d); if (j.error) msg = j.error.message || j.error.code || JSON.stringify(j.error); } catch (e) {}
          const hint = resp.statusCode === 401 ? '（API Key 无效或已禁用）'
            : resp.statusCode === 403 ? '（API Key 没有该模型权限）'
            : resp.statusCode === 404 ? '（模型名不对，或该模型未开通）'
            : resp.statusCode === 429 ? '（调用太频繁或额度不足）'
            : '';
          finish(new Error('模型接口返回 ' + resp.statusCode + hint + '：' + msg));
        });
        return;
      }

      resp.setEncoding('utf8');
      let buf = '';
      let finishReason = '';
      resp.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          const t = line.trim();
          if (t.slice(0, 5) !== 'data:') continue;
          const bodyText = t.slice(5).trim();
          if (!bodyText || bodyText === '[DONE]') continue;
          let j = null;
          try { j = JSON.parse(bodyText); } catch (e) { continue; }
          const ch = j.choices && j.choices[0];
          if (!ch) continue;
          if (ch.finish_reason) finishReason = ch.finish_reason;
          const d = ch.delta && ch.delta.content;
          if (typeof d === 'string' && d) {
            acc += d;
            if (onDelta) { try { onDelta(d); } catch (e) {} }
          }
        }
      });
      resp.on('end', () => {
        if (acc.trim()) return finish();
        if (finishReason === 'length') {
          return finish(new Error('这个想法有点复杂，AI 想到一半被打断了（字数用完了）'));
        }
        finish(new Error('模型没有返回文字内容'));
      });
      resp.on('error', (e) => finish(e));
    });
    req.on('timeout', () => { req.destroy(new Error('模型响应超时')); });
    req.on('error', (err) => finish(err));
    req.write(payload);
    req.end();
  });
}

/* ---------------- 静态文件 ---------------- */

/* ==================== 账号 / 分组 / 空间 / 任务 / 社区 数据层 ==================== */
function jLoad(file, def) {
  if (!file) return def;
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return (j && typeof j === 'object') ? j : def; } catch (e) { return def; }
}
function jSave(file, obj) {
  if (!file) return false;
  try { fs.mkdirSync(_tdir(), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8'); return true; } catch (e) { return false; }
}
const loadStudents  = () => jLoad(PF.students, {});
const saveStudents  = (o) => jSave(PF.students, o);
const loadGroups    = () => jLoad(PF.groups, {});
const saveGroups    = (o) => jSave(PF.groups, o);
const loadTasks     = () => { const v = jLoad(PF.tasks, []); return Array.isArray(v) ? v : []; };
const saveTasks     = (o) => jSave(PF.tasks, o);
const loadCommunity = () => { const v = jLoad(PF.community, []); return Array.isArray(v) ? v : []; };
const saveCommunity = (o) => jSave(PF.community, o);
const loadUSpace    = () => jLoad(PF.uspace, {});
const saveUSpace    = (o) => jSave(PF.uspace, o);
const loadGSpace    = () => jLoad(PF.gspace, {});
const saveGSpace    = (o) => jSave(PF.gspace, o);
const FREE_CATS_DEFAULT = ['灯光灯效','声音音乐','趣味互动','传感器实验','小游戏','其他'];
function loadSite2() { return Object.assign({ welcome: '掌控板编程天地', siteSub: '信息科技课堂 · 掌控板编程学习平台', logo: '', notice: '', communityOn: true, tasksOn: true, groupMode: {}, guestOn: false, guestPwd: '', freeCats: FREE_CATS_DEFAULT.slice() }, jLoad(PF.site2, {})); }
const saveSite2 = (o) => jSave(PF.site2, o);
const loadRoundReqs = () => { const v = jLoad(PF.roundreq, []); return Array.isArray(v) ? v : []; };
const saveRoundReqs = (o) => jSave(PF.roundreq, o);

/* ---------- 老师信息中心（inbox）：敏感词记录 / 学生留言 / 掌控板借用申请 ---------- */
const loadInbox = () => { const v = jLoad(PF.inbox, []); return Array.isArray(v) ? v : []; };
const saveInbox = (o) => jSave(PF.inbox, o);
function inboxId() { return 'n' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'); }
function pushInbox(item) {
  const box = loadInbox();
  const it = Object.assign({ id: inboxId(), type: 'note', sid: '', name: '', cls: '', text: '', bad: '', scene: '', status: '', time: new Date().toISOString(), read: false }, item || {});
  if ((it.type === 'borrow' || it.type === 'round') && !it.status) it.status = 'pending';
  box.unshift(it);
  if (box.length > 2000) box.length = 2000;
  saveInbox(box);
  return it;
}
function borrowQuota() { const v = Number(CONFIG.borrowQuota); return (isFinite(v) && v > 0) ? Math.floor(v) : 0; }
function borrowApproved() { return loadInbox().filter(function (x) { return x.type === 'borrow' && x.status === 'ok'; }).length; }
function isMuted(st) { return !!(st && st.mute); }
const MUTED_MSG = '你已被老师禁言，暂时不能发言。有需要可以点「有话对老师说」给老师留言。';
/* 敏感词：不再拦截，只记录并送老师信息中心 */
function logSensitive(sid, scene, text, bad) {
  try {
    const students = loadStudents();
    const st = (sid && students[sid]) || {};
    pushInbox({ type: 'sensitive', sid: sid || '', name: st.name || '（未登录/游客）', cls: st.cls || '', scene: scene || '', text: String(text || '').slice(0, 200), bad: String(bad || '').slice(0, 40) });
  } catch (e) {}
}

/* ---------- 老师发给学生的消息（班级 / 小组 / 个人，强提醒 / 普通） ---------- */
const loadMsgs = () => { const v = jLoad(PF.msgs, []); return Array.isArray(v) ? v : []; };
const saveMsgs = (o) => jSave(PF.msgs, o);
function msgId() { return 'm' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'); }
function msgTargets(st, m) {
  if (!st) return false;
  if (m.scope === 'class') return st.cls === m.target;
  if (m.scope === 'group') return (m.members || []).indexOf(st.id) >= 0;
  if (m.scope === 'person') return m.target === st.id;
  return false;
}
function addCredits(st, n, reason) {
  if (!st || st.teacher) return;
  const d = Math.round(Number(n || 0) * 100) / 100;
  if (!d) return;
  st.credits = Math.max(0, Math.round(((Number(st.credits) || 0) + d) * 100) / 100);
  ledgerAdd(st, d, reason || (d > 0 ? '获得积分' : '扣除积分'), d > 0 ? 'gain' : 'spend');
}
/* ---------- v4.7：AI 权限卡（头像卡 / 作品封面卡 / 工作台花纹卡），发多少张用多少张，用完要再找老师领 ---------- */
const CARD_KINDS = ['avatar', 'cover', 'pattern'];
const CARD_NAMES = { avatar: 'AI 头像生成卡', cover: 'AI 作品封面生成卡', pattern: 'AI 个性化工作台卡（花纹卡）' };
function _kind(k) { k = String(k || ''); if (k === 'work') k = 'cover'; return CARD_KINDS.indexOf(k) >= 0 ? k : ''; }
function cardCount(st, key) { if (!st) return 0; key = _kind(key); if (!key) return 0; const c = st.cards || {}; const n = Number(c[key]); return (isFinite(n) && n > 0) ? Math.floor(n) : 0; }
function cardList(st) { return { avatar: cardCount(st, 'avatar'), cover: cardCount(st, 'cover'), pattern: cardCount(st, 'pattern') }; }
function addCards(st, key, n) {
  key = _kind(key); if (!st || !key) return 0;
  st.cards = st.cards || {};
  st.cards[key] = Math.max(0, cardCount(st, key) + Math.floor(Number(n) || 0));
  return st.cards[key];
}
function aiImgCap(st, key) { key = _kind(key); if (!key) return false; if (st && st.teacher) return true; return cardCount(st, key) > 0; }
function useCard(st, key) { key = _kind(key); if (!st || !key) return false; if (st.teacher) return true; if (cardCount(st, key) <= 0) return false; st.cards[key] = cardCount(st, key) - 1; return true; }
function taskMustOn(t) {
  if (!t || !t.must || t.released) return false;
  if (!t.deadlineAt) return true;
  const ts = Date.parse(t.deadlineAt);
  return !(isFinite(ts) && Date.now() > ts);
}
function taskDone(t, sid, gid) {
  if (!t || !t.submissions) return false;
  if (t.type === 'group') return !!(gid && t.submissions['g:' + gid]) || !!t.submissions[sid];
  return !!t.submissions[sid];
}

/* ---------- 班级表（独立班级实体：可以新建空班级、删除班级） ---------- */
function loadClasses() {
  const students = loadStudents();
  let a = jLoad(PF.classes, null);
  if (!Array.isArray(a)) a = [];
  const set = {};
  a = a.filter(function (c) { if (!c || typeof c !== 'string' || set[c]) return false; set[c] = 1; return true; });
  Object.keys(students).forEach(function (k) {
    const st = students[k];
    if (st && st.cls && st.cls !== '访客班' && st.cls !== '游客' && !st.teacher && !set[st.cls]) { a.push(st.cls); set[st.cls] = 1; }
  });
  return a;
}
function saveClasses(a) { return jSave(PF.classes, a); }
function sortClasses(arr) { const order = '一二三四五六'; return arr.slice().sort(function (x, y) { return (order.indexOf(x[0]) - order.indexOf(y[0])) || x.localeCompare(y, 'zh'); }); }
function addClassIfNew(cls) {
  cls = String(cls || '').trim();
  if (!cls || cls === '访客班' || cls === '游客' || cls === '教师') return;
  const a = loadClasses();
  if (a.indexOf(cls) < 0) { a.push(cls); saveClasses(a); }
}

/* ---------- 教师账号（存在 students 表里 teacher:true 的条目，不扣积分） ---------- */
function teacherList(students) {
  return Object.keys(students).filter(function (k) { return students[k] && students[k].teacher; })
    .map(function (k) { return { id: k, name: students[k].name, createdAt: students[k].createdAt || 0 }; });
}
/* 老数据迁移：访客 → 游客（班级名改「游客」，名字 访客N → 游客N） */
function migrateGuests() {
  try {
    const students = loadStudents(); let dirty = false;
    Object.keys(students).forEach(function (k) {
      const st = students[k]; if (!st || !st.guest) return;
      if (st.cls !== '游客') { st.cls = '游客'; dirty = true; }
      const m = /^访客(\d+)$/.exec(st.name || '');
      if (m) { st.name = '游客' + m[1]; dirty = true; }
    });
    if (dirty) saveStudents(students);
    const a = jLoad(PF.classes, null);
    if (Array.isArray(a) && (a.indexOf('访客班') >= 0)) saveClasses(a.filter(function (x) { return x !== '访客班'; }));
  } catch (e) {}
}


/* 学生密码散列（不存明文），初始密码 123456 */
function pwdHash(pw) { return crypto.createHash('sha256').update('mpython-stu:' + String(pw)).digest('hex'); }
const INIT_PWD_HASH = pwdHash('123456');

/* 学生会话（内存态，服务重启后重新登录即可） */
const STU_TOKENS = new Map();
function _stuSessFile() { return _tf('stusess.json'); }
function loadStuSess() {
  try {
    const f = _stuSessFile(); if (!f) return;
    const o = jLoad(f, {}) || {};
    Object.keys(o || {}).forEach(function (k) { if (o[k]) studentTokens().set(k, o[k]); });
  } catch (e) {}
}
function saveStuSess() {
  if(_isTest())return;
  try {
    const f = _stuSessFile(); if (!f) return;
    const o = {}; studentTokens().forEach(function (v, k) { o[k] = v; });
    jSave(f, o);
  } catch (e) {}
}
function issueStuToken(sid) { const t = crypto.randomBytes(24).toString('hex'); studentTokens().set(t, sid); saveStuSess(); return t; }
function chatDailyLimit() { const v = Number(CONFIG.chatDailyLimit); return (isFinite(v) && v > 0) ? Math.floor(v) : 0; }
/* 每个学生总共能和 AI 聊几轮（0 = 不限制）；老师批准后另加 bonusRounds */
function chatRoundLimit() { const v = Number(CONFIG.chatRoundLimit); return (isFinite(v) && v >= 0) ? Math.floor(v) : 50; }
function effRoundLimit(st) { const rl = chatRoundLimit(); return rl > 0 ? rl + (Number(st && st.bonusRounds) || 0) : 0; }

/* ---------- 对话会话存取（每会话一个文件，索引记列表） ---------- */
function loadChatsIndex() { const v = jLoad(PF.chatsIndex, []); return Array.isArray(v) ? v : []; }
function saveChatsIndex(o) { return jSave(PF.chatsIndex, o); }
function chatFile(id) { return PF.chatsDir ? path.join(PF.chatsDir, String(id).replace(/[^a-zA-Z0-9_-]/g, '') + '.json') : null; }
function loadChat(id) {
  const f = chatFile(id); if (!f) return null;
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return (j && typeof j === 'object' && j.id === id) ? j : null; } catch (e) { return null; }
}
function saveChat(obj) {
  if (!PF.chatsDir) return false;
  try { fs.mkdirSync(PF.chatsDir, { recursive: true }); fs.writeFileSync(chatFile(obj.id), JSON.stringify(obj), 'utf8'); return true; } catch (e) { return false; }
}
function delChatFile(id) { try { fs.unlinkSync(chatFile(id)); } catch (e) {} }
function newChatId() { return 'c' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'); }

/* ---------- 通用 chat completions 调用（直接传 messages 数组） ---------- */
function callArkMessages({ apiKey, model, base, messages, timeoutMs, maxTokens }) {
  return new Promise((resolve, reject) => {
    const useBase = base || ARK_BASE;
    const isArk = /ark\.cn-beijing\.volces\.com/.test(useBase);
    const rModel = resolveModel(useBase, model).model;
    const payloadObj = { model: rModel, messages: messages };
    if (isArk) {
      payloadObj.thinking = { type: 'disabled' };
      payloadObj.max_completion_tokens = maxTokens || MAX_OUT_TOKENS;
    } else {
      payloadObj.max_tokens = maxTokens || MAX_OUT_TOKENS;
      payloadObj.temperature = 0.7;
    }
    const payload = JSON.stringify(payloadObj);
    const u = new URL(useBase.replace(/\/+$/, '') + '/chat/completions');
    const isHttps = u.protocol !== 'http:';
    const lib = isHttps ? https : require('http');
    const opt = {
      hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Authorization': 'Bearer ' + apiKey },
      timeout: timeoutMs || ARK_TIMEOUT_MS
    };
    if (isHttps) opt.agent = ARK_AGENT;
    const req = lib.request(opt, (resp) => {
      let data = '';
      resp.setEncoding('utf8');
      resp.on('data', (d) => { data += d; });
      resp.on('end', () => {
        let j = null; try { j = JSON.parse(data); } catch (e) {}
        if (resp.statusCode >= 200 && resp.statusCode < 300 && j) {
          const choice = j.choices && j.choices[0];
          const content = choice && choice.message && choice.message.content;
          if (typeof content === 'string' && content.trim()) resolve({ reply: content });
          else reject(new Error('模型没有返回文字内容'));
        } else {
          let msg = '';
          if (j && j.error) msg = j.error.message || j.error.code || JSON.stringify(j.error);
          else msg = data.slice(0, 200);
          const hint = resp.statusCode === 401 ? '（API Key 无效或已禁用）' : resp.statusCode === 429 ? '（调用太频繁或额度不足）' : '';
          reject(new Error('模型接口返回 ' + resp.statusCode + hint + '：' + msg));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('模型响应超时')); });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

/* ---------- 对话相关提示词 ---------- */
/* ================= 对话回复风格（学生主导） ================= */
function gradeParts(sub) {
  var g = CONFIG.grade;
  var code = String((sub && sub.code) || '');
  var c = 0;
  if (code.trim()) c += Math.round(g.wComplete * 0.4);
  if (/from\s+mpython\s+import\s+\*/.test(code)) c += Math.round(g.wComplete * 0.15);
  if (/while\s+True\s*:/.test(code)) c += Math.round(g.wComplete * 0.2);
  var feats = ['oled', 'rgb', 'music', 'button_a', 'button_b', 'touchpad', 'touchPad', 'light.read', 'sound.read', 'accelerometer'];
  var used = 0; feats.forEach(function (f) { if (code.indexOf(f) >= 0) used++; });
  if (used >= 2) c += Math.round(g.wComplete * 0.25);
  var flow = String((sub && sub.flow) || '');
  var f = 0;
  if (flow) f += Math.round(g.wFlow * 0.5);
  var steps = (flow.match(/第\s*[一二三四五六七八九十0-9]+\s*步/g) || []).length;
  if (steps >= 4) f += Math.round(g.wFlow * 0.5); else if (steps >= 2) f += Math.round(g.wFlow * 0.25);
  var hints = (sub && sub.hints !== undefined) ? sub.hints : null;
  var ind;
  if (hints === null || hints === undefined) ind = Math.round(g.wIndep * 0.5);
  else if (hints <= 0) ind = Math.round(g.wIndep);
  else if (hints <= 2) ind = Math.round(g.wIndep * 0.8);
  else if (hints <= 5) ind = Math.round(g.wIndep * 0.5);
  else ind = Math.round(g.wIndep * 0.15);
  return { complete: c, flow: f, indep: ind, detail: 0, hints: hints };
}
function levelOf(total, hints) {
  var g = CONFIG.grade;
  var lv = total >= g.cutS ? 'S' : total >= g.cutA ? 'A' : total >= g.cutB ? 'B' : 'C';
  if (lv === 'S' && hints !== null && hints !== undefined && Number(hints) > 0) lv = 'A';
  return lv;
}
function chatStyleRules(opts) {
  var optRules = opts ? [
    '- 这一次是学生点了「求助」按钮：最后必须单独一行给出 2~3 个「接下来可以做什么」的选项（不是注意事项），正文里写明「可以直接回复 A、B、C 来选择」：',
    '  【选项｜单选】A=选项一；B=选项二；C=选项三',
    '  选项最多 4 个，每个不超过 12 个字；'
  ] : [
    '- 普通回复里不要输出任何选项行（不要写【选项…】，不要列 A/B/C）；只有学生点了「求助」按钮的提示回复里才有选项；'
  ];
  return [
    '【回复格式，必须严格遵守】',
    '- 每次回复不超过 120 字，小学生没耐心看长文；',
    '- 不要主动追问「你还想加什么」「你的需求是什么」这类空问题。每次回复就两件事：① 用 1~2 句复述你理解的学生需求（「你的需求是……」）；② 结尾说：「还有其它需求吗？可以继续跟我说；如果不需要了，点下面的「整理流程」按钮就可以啦！」',
    '- 学生说得太简单时，用一句具体的小建议帮他把想法说清楚（例如「可以再说说：什么时候让灯亮起来」），不要连续追问；'
  ].concat(optRules).concat([
    '- 先肯定再引导，常用「这个想法好！」「说得真清楚！」；',
    '- 不替学生做决定，更不在对话里写代码；学生让你直接写代码时，告诉他：先把想法说完，然后点下面的「生成流程」按钮，再点「生成代码」；',
    '- 学生聊游戏、短视频、明星等与学习无关的内容时，礼貌拉回：「我们先专心把创意做好吧」；',
    '- 掌控板的真实能力：OLED 屏（每行最多 8 个汉字、共 4 行）、RGB 彩灯 3 颗、按键 A/B、触摸键 P/Y/T/H/O/N、光线传感器、声音传感器、加速度传感器、蜂鸣器、WiFi 联网；',
    '- 掌控板没有陀螺仪、磁力计、摄像头，不要引导学生使用不存在的功能。'
  ]);
}

function buildChatSystemPrompt(st, task, cc, allowOpts) {
  if (releaseTaskOf(task)) return buildReleaseChatPrompt(st, task, cc);
  var lines = [
    '你是「掌控AI编程平台」的创意引导老师，正在和一名' + (st.cls || '') + '的小学生「' + (st.nick || st.name) + '」对话，帮他把掌控板编程创意想清楚。',
    '【你的目标】让学生自己把想法说出来、说具体、补完整，为接下来生成流程和代码做准备。你只负责回声、确认、给选项，不要替学生想。',
    '【可以提醒学生从这些角度想（一次只提 1~2 个，而且做成选项让他选）】',
    '1. 功能：作品是干什么的？什么时候用？',
    '2. 交互：用按键 A/B、触摸键 P/Y/T/H/O/N、光线传感器、声音传感器中的哪些来触发？',
    '3. 呈现：OLED 显示什么文字？三颗 RGB 灯怎么变？要不要蜂鸣器响？',
    '4. 细节：有没有没想到的情况？（一直按着不放？太暗怎么办？）'
  ];
  if (task) {
    lines.push('【本次学习内容】学生这次课要完成：「' + task.title + '」' + (task.desc ? '，老师的要求是：' + task.desc : '') + '。把他往这个内容上引，但不要直接说出“这是布置的任务”，也不要把作品定死。');
  }
  return lines.concat(chatStyleRules(allowOpts)).join('\n');
}

/* ================= 放学系统对接（《掌控板远程对接与 AI 编程网页集成手册》） ================= */

function httpGetJson(url, timeoutMs) {
  return new Promise(function (resolve, reject) {
    try {
      var u = new URL(url);
      var mod = u.protocol === 'https:' ? https : http;
      var req2 = mod.get({
        hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers: { 'User-Agent': 'mpython-classroom-platform', 'Accept': 'application/json' },
        timeout: timeoutMs || 6000
      }, function (res) {
        var buf = '';
        res.setEncoding('utf8');
        res.on('data', function (d) { buf += d; if (buf.length > 400000) { try { req2.destroy(); } catch (e) {} } });
        res.on('end', function () {
          try { resolve({ status: res.statusCode, json: JSON.parse(buf) }); }
          catch (e) { resolve({ status: res.statusCode, json: null, text: buf.slice(0, 200) }); }
        });
      });
      req2.on('timeout', function () { req2.destroy(new Error('超时')); });
      req2.on('error', reject);
    } catch (e) { reject(e); }
  });
}

var REL_CLASS_CACHE = { base: '', ts: 0, list: [], err: '' };
/* 拉放学系统的行政班清单（5 分钟缓存；失败保留上次结果） */
async function getReleaseClasses(serverUrl) {
  var base = String(serverUrl || 'https://school.example.invalid').replace(/\/+$/, '');
  var now = Date.now();
  if (REL_CLASS_CACHE.base === base && REL_CLASS_CACHE.list.length && now - REL_CLASS_CACHE.ts < 300000) return REL_CLASS_CACHE;
  var lastErr = '连不上';
  for (var attempt = 0; attempt < 2; attempt++) {
    try {
      var r = await httpGetJson(base + '/api/device/classes', 9000);
      var j = r.json || {};
      var arr = (j.data && Array.isArray(j.data.classes)) ? j.data.classes : [];
      if (j.success && arr.length) {
        REL_CLASS_CACHE = { base: base, ts: now, err: '',
          list: arr.map(function (c) { return { id: String(c.id), name: String(c.name) }; }) };
        return REL_CLASS_CACHE;
      }
      lastErr = '接口没返回班级（' + (r.status || '?') + '）';
    } catch (e) {
      lastErr = (e && (e.message || e.code)) || '连不上';
    }
  }
  REL_CLASS_CACHE = { base: base, ts: 0, list: REL_CLASS_CACHE.list, err: lastErr };
  return REL_CLASS_CACHE;
}

/* ---------- 敏感词检测（作品不设人工审核，靠词表拦） ---------- */
function normBad(s) { return String(s || '').replace(/[\s\u3000·•,，.。!！?？~～*_\-]+/g, '').toLowerCase(); }
function findSensitive(text) {
  const raw = String(text || ''); if (!raw) return '';
  const norm = normBad(raw);
  const words = Array.isArray(CONFIG.sensitiveWords) ? CONFIG.sensitiveWords : [];
  for (let i = 0; i < words.length; i++) {
    const w = String(words[i] || '').trim(); if (!w) continue;
    if (norm.indexOf(normBad(w)) >= 0) return w;
  }
  return '';
}
function sensitiveReply(res, w) {
  return sendJSON(res, 400, { ok: false, sensitive: true, word: w, error: '这句话里有不太合适的内容（' + w + '），换一种说法再试试～' });
}

/* ---------- 内容安全：本地词表快筛 + AI 语义复核（CONFIG.sensitiveAI 可关） ---------- */
const _aiModCache = new Map();
function aiModCacheSet(k, v) {
  if (_aiModCache.size > 300) { const first = _aiModCache.keys().next().value; _aiModCache.delete(first); }
  _aiModCache.set(k, v);
}
async function aiSensitive(text) {
  try {
    if (CONFIG.sensitiveAI === false) return '';
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (t.length < 2) return '';
    const key = effectiveKey(); if (!key) return '';
    if (_aiModCache.has(t)) return _aiModCache.get(t);
    const r = await callArkMessages({
      apiKey: key, model: effectiveModel(), base: effectiveBase(), timeoutMs: 8000, maxTokens: 40,
      messages: [
        { role: 'system', content: '你是小学信息科技课堂的内容安全审核员，只做判断，不聊天、不答题。' },
        { role: 'user', content: '判断下面这段学生输入的文字（作品名、作品介绍、和 AI 的对话、昵称）是否不适合在小学课堂出现。\n只输出一行结论，不要解释：\n- 没问题 → 输出 OK\n- 有问题 → 输出 BAD:类型（类型只能选：脏话辱骂 / 色情低俗 / 暴力恐怖 / 赌博毒品 / 广告引流 / 个人隐私 / 其他）\n\n需要拦截：脏话辱骂、色情低俗、暴力恐怖、赌博毒品、广告引流（加微信QQ、卖东西、拉群、扫码领奖）、索要或泄露他人姓名电话住址、其他小学生不宜内容。形容学习、编程、游戏、动物、校园生活的正常文字一律算 OK，不要过度敏感。\n\n待审核文字：\n\"\"\"' + t + '\"\"\"' }
      ]
    });
    const raw = String((r && r.reply) || '').trim();
    let verdict = '';
    if (/^BAD/i.test(raw)) { const m = raw.match(/BAD\s*[:：]\s*(.+)/i); verdict = (m ? m[1].trim() : '不合适的内容').slice(0, 12) || '不合适的内容'; }
    aiModCacheSet(t, verdict);
    return verdict;
  } catch (e) { return ''; }   /* AI 不可用/超时就放行，不挡学生 */
}
/* 先查词表（快、免费），没命中再让 AI 复核语义 */
async function badTextHit(text) { const w = findSensitive(text); if (w) return w; return await aiSensitive(text); }

/* ---------- 图片模型（AI 作品封面） ---------- */
/* 图片 Key：自己填了就用自己填的；没填、且图片和文字是同一家服务商时，共用文字模型的 Key */
function imgKeyEff() {
  const own = String(CONFIG.imgKey || '').trim(); if (own) return own;
  if (providerKey(effectiveBase()) === imgProvOf(imgBaseEff())) return effectiveKey();
  return '';
}
function imgModelEff() { return String(CONFIG.imgModel || '').trim() || IMG_MODEL_DEFAULT; }
function imgBaseEff() { return (String(CONFIG.imgBase || '').trim() || IMG_BASE_DEFAULT).replace(/\/+$/, ''); }

function httpPostJson(url, bodyObj, headers, timeoutMs) {
  return new Promise(function (resolve, reject) {
    try {
      var u = new URL(url);
      var mod = u.protocol === 'https:' ? https : http;
      var payload = Buffer.from(JSON.stringify(bodyObj || {}), 'utf8');
      var hdr = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': payload.length, 'User-Agent': 'mpython-classroom-platform' }, headers || {});
      var rq = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'POST', headers: hdr }, function (res) {
        var buf = ''; res.setEncoding('utf8');
        res.on('data', function (d) { buf += d; if (buf.length > 500000) { try { rq.destroy(); } catch (e) {} } });
        res.on('end', function () { var j = null; try { j = JSON.parse(buf); } catch (e) {} resolve({ status: res.statusCode, json: j, text: buf.slice(0, 500) }); });
      });
      rq.on('timeout', function () { rq.destroy(new Error('超时')); });
      rq.on('error', reject);
      rq.setTimeout(timeoutMs || 60000);
      rq.write(payload); rq.end();
    } catch (e) { reject(e); }
  });
}

function downloadToFile(url, destPath, maxBytes) {
  return new Promise(function (resolve, reject) {
    try {
      var mod = /^https:/i.test(url) ? https : http;
      var rq = mod.get(url, { headers: { 'User-Agent': 'mpython-classroom-platform' }, timeout: 60000 }, function (res) {
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('图片下载失败（' + res.statusCode + '）')); }
        var chunks = [], total = 0;
        res.on('data', function (d) { total += d.length; if (total > (maxBytes || 8 * 1024 * 1024)) { try { rq.destroy(); } catch (e) {} return reject(new Error('图片太大')); } chunks.push(d); });
        res.on('end', function () {
          try { fs.mkdirSync(path.dirname(destPath), { recursive: true }); fs.writeFileSync(destPath, Buffer.concat(chunks)); resolve(true); }
          catch (e) { reject(e); }
        });
      });
      rq.on('timeout', function () { rq.destroy(new Error('下载超时')); });
      rq.on('error', reject);
    } catch (e) { reject(e); }
  });
}

/* 不同服务商的图片生成请求体略有差别，这里按接口地址自动适配 */
function imgReqBody(base, model, prompt) {
  const p = imgProvOf(base);
  if (p === 'dashscope') return { model: model, prompt: prompt, n: 1, watermark: false };
  if (p === 'siliconflow') return { model: model, prompt: prompt, image_size: '1024x1024', batch_size: 1 };
  if (p === 'ark') {
    /* 方舟文档：size 传档位（1K/1.5K/2K）或像素；Seedream 4.5 只支持 2K/4K，3.0 只支持像素值 */
    const b = { model: model, prompt: prompt, response_format: 'url', watermark: false };
    if (/-3-0/i.test(model)) b.size = '1024x1024';
    else if (/-4-5/i.test(model)) b.size = '2K';
    else b.size = '1K';
    /* 4.0/4.5 默认会自动出组图，这里关掉，只出一张，省钱 */
    if (/-4-0|-4-5/i.test(model)) b.sequential_image_generation = 'disabled';
    return b;
  }
  return { model: model, prompt: prompt, n: 1, size: '1024x1024' };
}

/* 报错是不是「这个模型不能用」（没开通/不存在）——是的话还能换候选再试；
   Key 错、欠费、限流、网络问题就不用试了，直接报给用户 */
function modelUnavailable(msg) {
  const s = String(msg || '');
  if (/api[\s_-]?key|authenticat|unauthori|permission|401|403|quota|balance|欠费|余额|rate.?limit|429|timeout|超时|ECONN|socket/i.test(s)) return false;
  return /model|endpoint|not\s*found|not\s*exist|does not exist|no such|not\s*open|unpublish|未开通|不存在/i.test(s);
}

/* 调用图片模型生成作品封面，落盘后返回 /covers/xxx.jpg
   opts 可选：{ key, model, base }（后台「测试」时用页面上临时填的值，不落盘） */
async function genWorkCover(title, desc, opts) {
  opts = opts || {};
  const base = String(opts.base || imgBaseEff()).replace(/\/+$/, '');
  const model = String(opts.model || imgModelEff()).trim();
  const key = String(opts.key || imgKeyEff()).trim();
  if (!key) throw new Error('还没填图片模型的 API Key：在上面「API Key」里粘贴后点保存（或直接点测试）');
  if (!model) throw new Error('还没选图片模型：在上面「模型」里选一个');
  const prompt = opts.rawPrompt || ('儿童插画风格的作品封面，主题：' + (String(title || '').slice(0, 40) || '掌控板创意作品') +
    (desc ? '。' + String(desc).slice(0, 140) : '') + '。明亮活泼的配色，扁平插画，主体居中饱满，不要出现任何文字、字母、水印、商标。');
  const r = await httpPostJson(base + '/images/generations', imgReqBody(base, model, prompt),
    { 'Authorization': 'Bearer ' + key }, 120000);
  const j = r.json || {};
  const item = (j.data && j.data[0]) || (j.images && j.images[0]) || null;
  const url = item && (item.url || (item.b64_json ? 'data:image/png;base64,' + item.b64_json : ''));
  if (!url) {
    const msg = (j.error && (j.error.message || j.error.code)) || ('接口没返回图片（' + (r.status || '?') + '）' + (r.text ? ' ' + r.text : ''));
    throw new Error(msg);
  }
  const name = 'w' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex') + '.jpg';
  const dest = path.join(PF.covers, name);
  if (url.indexOf('data:image') === 0) {
    const b64 = url.slice(url.indexOf(',') + 1);
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > 8 * 1024 * 1024) throw new Error('图片太大');
    fs.mkdirSync(PF.covers, { recursive: true }); fs.writeFileSync(dest, buf);
  } else {
    await downloadToFile(url, dest, 8 * 1024 * 1024);
  }
  return '/covers/' + name;
}

function cleanSysCfg(c) {
  c = (c && typeof c === 'object') ? c : {};
  var url = String(c.url || '').trim().replace(/\/+$/, '') || 'https://school.example.invalid';
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  return {
    url: url,
    ssid: String(c.ssid || '').trim().slice(0, 32),
    pass: String(c.pass || '').trim().slice(0, 64),
    key: String(c.key || '').trim().slice(0, 64),
    classes: Array.isArray(c.classes) ? c.classes.map(function (x) { return String(x || '').trim(); }).filter(Boolean).slice(0, 40) : []
  };
}
function releaseTaskOf(task) { return !!(task && task.sys === 'release'); }

/* 生成 / 调整代码时追加的「放学系统」硬约束 */
function buildReleaseExtra(task, cc) {
  var cf = cleanSysCfg(task && task.sysCfg);
  var all = (cc && cc.list) || [];
  var scope = cf.classes.length ? all.filter(function (c) { return cf.classes.indexOf(c.name) >= 0 || cf.classes.indexOf(c.id) >= 0; }) : all;
  var lines = [];
  lines.push('【这是一个「放学系统对接」任务，只能按下面的真实接口和固件硬约束写程序】');
  lines.push('程序刷到掌控板后，连 WiFi 访问学校放学系统，改班级的放学状态，放学大屏就会跟着变色。学生只设计「放学时的操作交互」，服务器地址 / WiFi / 班级清单平台已经配好。');
  lines.push('');
  lines.push('一、代码顶部必须写这几行配置（学生可以直接改）：');
  lines.push('SERVER_URL = "' + cf.url + '"');
  lines.push('WIFI_SSID = "' + (cf.ssid || '你的WiFi名称') + '"' + (cf.ssid ? '' : '   # 请改成 2.4G WiFi 名称'));
  lines.push('WIFI_PASS = "' + (cf.pass || '你的WiFi密码') + '"' + (cf.pass ? '' : '   # 请改成 WiFi 密码'));
  if (cf.key) lines.push('DEVICE_KEY = "' + cf.key + '"   # 设备密钥，请求时要加 x-device-key 请求头');
  lines.push('');
  lines.push('二、接口（只能用这几个，都在 SERVER_URL 后面拼）：');
  lines.push('1) 查行政班：GET {SERVER_URL}/api/device/classes → {"success":true,"data":{"classes":[{"id":"123","name":"六甲班"}]}}；只返回行政班。');
  lines.push('   班级 id 不固定，必须程序启动时实时拉取，不能写死；下面给的只是此刻的实测值，供核对。');
  lines.push('2) 设放学：GET {SERVER_URL}/api/device/release?class_id=班级id   （status 缺省就是 released）');
  lines.push('   其他状态：  &status=not_released（未放学·灰）  /  &status=queuing（排队中·黄）  /  &status=released（已放学·绿）');
  lines.push('   用 class_id，不要用中文班名（中文要 URL 编码，容易出错）。');
  lines.push('3) 也可以用 POST {SERVER_URL}/api/status，body 是 {"class_id":"…","status":"released"}；掌控板优先用上面的 GET。');
  lines.push('4) 成功必须同时满足：HTTP 状态码 200 且返回 JSON 里 success == true（读 resp.status_code）；失败读 error.message 显示原因。');
  lines.push('5) 禁止请求 /api/display（里面是超大 base64 图片，掌控板内存会爆），也不要编别的接口。');
  lines.push('');
  lines.push('三、当前行政班清单（' + all.length + ' 个，实时实测）：' + (all.length ? all.map(function (c) { return c.name + '=' + c.id; }).join('，') : '（暂时没拉到，程序里就按 /api/device/classes 的返回实时解析）'));
  if (scope.length) lines.push('本任务只允许操作这些班（程序里只放这些班，别的班不出现）：' + scope.map(function (c) { return c.name + '=' + c.id; }).join('，'));
  lines.push('');
  lines.push('四、MicroPython 固件硬约束（逐条照做）：');
  lines.push('- 输出完整 main.py，不能写「其余同上」省略。');
  lines.push('- 只用 MicroPython / mpython 固件能力。HTTP 库回退：try: import urequests / except: try: import mrequests as urequests / except: import requests as urequests；JSON 回退：try: import ujson as json / except: import json。');
  lines.push('- WiFi：import network 后 wlan = network.WLAN(network.STA_IF); wlan.active(True); wlan.connect(WIFI_SSID, WIFI_PASS)，最多等 30 秒；连不上在 OLED 显示原因并允许重试。');
  lines.push('- 触摸键是对象：touchpad_p.is_touched()（p/y/t/h/o/n 用小写），绝不能写 touchpad_y()。');
  lines.push('- A/B 按键：button_a.value() == 0 表示按下；必须边沿检测或等松开，防一次操作触发多次请求。');
  lines.push('- RGB 灯：rgb[0]=(r,g,b) 这种三元组，三颗都赋完再 rgb.write()（也可以 rgb.fill((r,g,b)) 再 rgb.write()）；禁止 rgb.show()。');
  lines.push('- OLED：oled.fill(0) 清屏，oled.DispChar(文字, x, y) 写字（y 只能是 0 / 16 / 32 / 48），oled.show() 刷新；oled.show() 和 rgb.write() 不能混用。');
  lines.push('- 每次 HTTP 请求都 try/except，最后 resp.close() 关掉；异常用 sys.print_exception(e) 打完整堆栈（先 import sys）。');
  lines.push('- 网络失败不能退出主循环：OLED 显示简短原因，允许再按一次重试。');
  lines.push('- 启动顺序：检查配置 → 连 WiFi → 拉班级清单 → 进入操作循环。拉班级失败就显示「班级没拉到」，不要对空列表操作。');
  lines.push('- 灯光闪烁 / 计时用非阻塞状态机，不要用长时间 sleep 把按键卡死。');
  lines.push('- 不编造语音识别、语音合成等不确定的 API。');
  lines.push(cf.key ? '- 每个请求都要加请求头 x-device-key: DEVICE_KEY（用常量 DEVICE_KEY，回复文字里不要念出密钥）。' : '- 本平台没启用设备密钥，不要自行编 x-device-key 之类的认证头。');
  lines.push('');
  lines.push('五、学生没指定时的默认交互：B 键 = 下一个班；触摸 P = 上一个班；A 键 = 当前班设为 released；OLED 显示当前班名、第几个/共几个、操作结果（成功「已放学√」，失败显示原因）；RGB 灯按状态给颜色（未放学灰、排队中黄、已放学绿）。学生明确说要别的，按学生的来。');
  lines.push('六、输出格式仍按本平台的来：先 1~2 句确认；「功能说明：」3~5 条「· 」短句；然后 ```python 完整 main.py；不要说「已实机测试通过」。注释用中文，写给小学生看。');
  return lines;
}

function buildReleaseChatPrompt(st, task) {
  var cf = cleanSysCfg(task && task.sysCfg);
  var scope = cf.classes.length ? cf.classes.join('、') : '全校行政班';
  var lines = [
    '你是「掌控AI编程平台」的放学系统任务引导老师，正在和一名' + (st.cls || '') + '的小学生「' + (st.nick || st.name) + '」对话。',
    '【这次是「放学系统对接」任务】服务器地址 ' + cf.url + '、WiFi（' + (cf.ssid || '平台已配') + '）、班级清单平台都已经配好，会自动写进代码里。学生完全不用操心 WiFi、网址、接口这些事。',
    '学生只需要设计「放学时怎么操作」这一件事。从这 5 个角度引导他，每次只提 1~2 个角度、做成选项让他选：',
    '1. 怎么选班：按键 A/B？触摸键 P/Y/T/H/O/N？（比如 B 下一个班、P 上一个班）',
    '2. 怎么确认状态：哪个键 = 已放学 released（绿）、哪个键 = 排队中 queuing（黄）、哪个键 = 恢复未放学 not_released（灰）？',
    '3. OLED 显示什么：班名、第几个/共几个、成功「已放学√」、失败原因？',
    '4. 灯和声音提示：RGB 灯按状态变色？蜂鸣器滴一声？',
    '5. 防误触和出错：按住不放会怎样？网络断了显示什么、怎么重试？',
    '【范围】本任务允许操作的班级：' + scope + '。学生问能不能给别的班放学时，告诉他只处理这些班。'
  ];
  return lines.concat(chatStyleRules()).join('\n');
}

function buildFlowSystemPrompt() {
  return [
    '你是小学信息科技老师。根据学生与创意引导老师的对话记录，把学生最终确认的创意整理成「系统运行流程」。',
    '【输出格式，严格遵守】',
    '- 用 4~8 个步骤描述程序从头到尾怎么运行；',
    '- 每步一行，格式：第X步 简短描述（X 是一二三这样的中文数字）；',
    '- 写小学生能看懂的话，每步不超过 25 个字；',
    '- 只输出步骤本身，不要标题、不要解释、不要使用 markdown 格式。'
  ].join('\n');
}

function convoText(messages, maxChars) {
  let out = '';
  messages.forEach(m => { out += (m.role === 'user' ? '【学生】' : '【引导老师】') + m.text + '\n'; });
  if (maxChars && out.length > maxChars) out = out.slice(-maxChars);
  return out;
}

function extractCode(reply) {
  const m = /```(?:python|py)?\s*\n([\s\S]*?)```/.exec(String(reply || ''));
  return m ? m[1].trim() : '';
}

function stuAuth(req) { const t = req.headers['x-stu-token']; return (t && studentTokens().has(t)) ? studentTokens().get(t) : null; }

function pubStu(st) {
  return { id: st.id, cls: st.cls, name: st.name, nick: st.nick || st.name,
           avatar: st.avatar || '🙂', credits: Math.round((st.credits || 0) * 10) / 10,
           achievements: st.achievements || [], isTeacher: !!st.teacher,
           mustChange: st.pwd === INIT_PWD_HASH, mute: !!st.mute,
           cards: cardList(st),
           pref: st.pref || {} };
}
function findStu(students, cls, name) {
  const ks = Object.keys(students);
  for (let i = 0; i < ks.length; i++) { const s = students[ks[i]]; if (s.cls === cls && s.name === name) return s; }
  return null;
}
function nextId(prefix, obj) {
  let max = 0;
  const re = new RegExp('^' + prefix + '(\\d+)$');
  const scan = function (v) { const m = re.exec(String(v == null ? '' : v)); if (m) max = Math.max(max, +m[1]); };
  if (Array.isArray(obj)) obj.forEach(function (x) { scan(x && typeof x === 'object' ? x.id : x); });
  else Object.keys(obj || {}).forEach(scan);
  return prefix + (max + 1);
}

/* 社区作品 id 去重修复（旧版 nextId 对数组失效，曾产生多条 c1） */
function repairCommunityIds() {
  const comm = loadCommunity(); let max = 0; const seen = {}; let dirty = false;
  comm.forEach(function (c) { const m = /^c(\d+)$/.exec(String(c.id || '')); if (m) max = Math.max(max, +m[1]); });
  comm.forEach(function (c) { if (!c.id || seen[c.id]) { max++; c.id = 'c' + max; dirty = true; } seen[c.id] = 1; });
  if (dirty) saveCommunity(comm);
  return dirty;
}
function award(students, sid, ach) {
  const st = students[sid]; if (!st) return;
  st.achievements = st.achievements || [];
  if (st.achievements.indexOf(ach) < 0) st.achievements.push(ach);
}
function myGroup(groups, sid) {
  const ks = Object.keys(groups);
  for (let i = 0; i < ks.length; i++) if ((groups[ks[i]].members || []).indexOf(sid) >= 0) return groups[ks[i]];
  return null;
}
/* ---------- v4.7：小组按创建先后自动编号（第 1 组、第 2 组…），组长由老师指定 ---------- */
function clsGroupList(groups, cls) {
  return Object.keys(groups).map(k => groups[k]).filter(g => g.cls === cls)
    .sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')) || String(a.id).localeCompare(String(b.id)));
}
function groupNo(groups, g) { if (!g) return 0; const arr = clsGroupList(groups, g.cls); return arr.findIndex(x => x.id === g.id) + 1; }
function groupLabel(groups, g) {
  if (!g) return '';
  const no = groupNo(groups, g) || 1;
  const nm = String(g.name || '').trim();
  return (nm && nm !== ('第' + no + '组')) ? ('第' + no + '组 · ' + nm) : ('第' + no + '组');
}
function nextFreeGroupNo(groups, cls) { return clsGroupList(groups, cls).length + 1; }
/* 小组消息里的组名统一带组号 */
function groupTextName(groups, g) { return groupLabel(groups, g) || ('第' + groupNo(groups, g) + '组'); }

const TESTWEB = path.join(ROOT, 'testweb');
function serveStatic(req, res, pathname, testMode) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel === '/admin') rel = '/admin.html';
  let file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
  const send = (f2) => {
    const ext = path.extname(f2).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    fs.createReadStream(f2).pipe(res);
  };
  /* 测试页面：优先用 testweb/ 里的副本（还没验收的新版），没有再回落到正式文件 */
  if (testMode) {
    const tf = path.normalize(path.join(TESTWEB, rel));
    if (tf.startsWith(TESTWEB) && fs.existsSync(tf) && fs.statSync(tf).isFile()) return send(tf);
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
    send(file);
  });
}

/* ---------------- 服务 ---------------- */
/* 仅测试站。能力记录不写学生名单，教师授权与练习完成分开。 */
async function skillRequest(req,res,admin) {
  const fail=(status,error)=>sendJSON(res,status,{ok:false,error});
  if(admin&&!adminOk(req))return fail(401,'请先登录教师后台。');
  const sid=stuAuth(req);
  if(!admin&&!sid)return fail(401,'请先登录。');
  const post=req.method==='POST';
  if(!post&&req.method!=='GET')return fail(405,'请求方式不支持。');
  let data={};
  if(post){
    try{data=JSON.parse(await readBody(req,8192));}
    catch(e){return fail(400,'请检查提交内容。');}
    if(!data||typeof data!=='object')return fail(400,'缺少记录。');
  }
  const skills=require('./testweb/skills.js');
  const store=jLoad(PF.mastery,{}), students=loadStudents();
  if(admin&&!post){
    const rows=Object.values(students).filter(s=>!s.teacher&&!s.guest&&!s.disabled)
      .map(s=>({id:s.id,name:s.name,cls:s.cls,record:store[s.id]||{}}));
    return sendJSON(res,200,{ok:true,rows});
  }
  const id=admin?String(data.id):sid;
  if(!Object.prototype.hasOwnProperty.call(students,id)||students[id].disabled)return fail(403,'请联系老师检查账号。');
  const st=students[id], record=store[id]||{};
  let attempt;
  if(post){
    if(admin){
      if(!['approve','open','revise','close','accept'].includes(data.action))return fail(400,'请选择操作。');
      if((data.version||0)!==(record.version||0))return fail(409,'记录刚刚有变化，请刷新后再确认。');
      if(data.action==='approve'&&(record.next!==6||!record.proof||record.revise!=null))return fail(400,'请先核对六个环节。');
      if(data.action==='revise'||data.action==='accept'){
        if(!Number.isInteger(data.i)||!record.history?.[data.i]?.length)return fail(400,'这个环节还没有提交。');
        if(data.action==='accept'){
          if(data.i===(record.next||0))record.next=data.i+1;
          if(data.i===record.revise)delete record.revise;
          record.accepted=Object.assign({},record.accepted,{[data.i]:true});
        } else {record.revise=data.i;record.access='close';}
      } else record.access=data.action;
      record.note=String(data.note||'').trim().slice(0,160);
      record.reviewAt=Date.now();
    }else if(data.action==='proof'){
      try{skills.proof(record,data);}catch(e){return fail(400,e.message);}
    }else if(data.action==='submit'){
      try{attempt=skills.submit(record,data);}catch(e){return fail(400,e.message);}
    }else if(data.action==='hint'&&Number.isInteger(data.i)&&skills.stages[data.i]&&data.i<=(record.next||0)){
      record.hints=Object.assign({},record.hints,{[data.i]:true});
    }else if(data.action==='review'&&record.history?.[data.i]?.length&&Number.isInteger(data.i)){
      record.request=data.i;
    }else return fail(400,'请检查操作。');
    if(admin)delete record.request;
    record.version=(record.version||0)+1;
    store[id]=record;
    if(!jSave(PF.mastery,store))return fail(500,'保存失败，请稍后重试。');
  }
  return sendJSON(res,200,{ok:true,record,attempt,student:pubStu(st),hasAI:!!effectiveKey()});
}

const serve = async (req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = decodeURIComponent(u.pathname);

  /* 跨域预检：exe(file://) 等跨域来源的浏览器请求会先 OPTIONS */
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-token, x-stu-token, x-test-mode',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }

  if (_isTest()) {
    if (pathname === '/api/stu/mastery' || pathname === '/api/admin/mastery') {
      return skillRequest(req,res,pathname === '/api/admin/mastery');
    }
    // 练习、规则编程、手写、保存和求助始终可用。只有代写代码需要教师授权。
    if (req.method === 'POST' && ['/api/generate','/api/stu/chat/gencode','/api/stu/chat/adjust','/api/stu/chat/fix'].includes(pathname)) {
      const sid=stuAuth(req), st=sid&&loadStudents()[sid];
      if(!st||st.disabled)return sendJSON(res,401,{ok:false,error:'请先登录。'});
      if(!st.teacher&&!['approve','open'].includes(jLoad(PF.mastery,{})[sid]?.access))
        return sendJSON(res,403,{ok:false,error:'请让老师确认 AI 写代码的权限。你可以继续讨论思路、手写或用本地规则创作。'});
    }
  }

  /* ===== 前台：健康检查 ===== */
  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJSON(res, 200, {
      ok: true,
      hasEnvKey: !!effectiveKey(),
      defaultModel: effectiveModel(),
      provider: providerName(effectiveBase()),
      providerKey: providerKey(effectiveBase()),
      modelCandidates: (PROVIDERS[providerKey(effectiveBase())] || {}).models || []
    });
  }

  /* ===== 前台：站点配置（公开，学生页读副标题） ===== */
  if (pathname === '/api/site' && req.method === 'GET') {
    return sendJSON(res, 200, { ok: true, subtitle: String(CONFIG.subtitle || '用自然语言和掌控板交流') });
  }

  /* ===== 学生积分：查询（首次自动按后台默认值建档） ===== */
  if (pathname === '/api/credits' && req.method === 'GET') {
    const sidQ = stuAuth(req);
    if (sidQ) { const st = loadStudents()[sidQ]; if (st) return sendJSON(res, 200, { ok: true, credits: Math.round((st.credits || 0) * 10) / 10 }); }
    const name = String(u.searchParams.get('name') || '').trim().slice(0, 30);
    if (!name) return sendJSON(res, 400, { ok: false, error: '没有名字' });
    const all = loadCredits();
    if (!(name in all)) { all[name] = defaultCredits(); saveCredits(all); }
    return sendJSON(res, 200, { ok: true, credits: all[name] });
  }

  /* ===== 学生积分：扣减（先扣后用，余额不足拒绝） ===== */
  if (pathname === '/api/credits/use' && req.method === 'POST') {
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const name = String(body.name || '').trim().slice(0, 30);
    const amount = Number(body.amount);
    if (!(amount > 0)) return sendJSON(res, 400, { ok: false, error: '数量不对' });
    const sidU = stuAuth(req);
    if (sidU) {
      const students = loadStudents(); const st = students[sidU];
      if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
      if ((st.credits || 0) < amount) return sendJSON(res, 402, { ok: false, error: '积分不够了，去找老师', credits: st.credits || 0 });
      st.credits = Math.round((st.credits - amount) * 10) / 10;
      ledgerAdd(st, -amount, String(body.reason || '消耗积分').slice(0, 30), 'spend');
      saveStudents(students);
      return sendJSON(res, 200, { ok: true, credits: st.credits });
    }
    if (!name) return sendJSON(res, 400, { ok: false, error: '没有名字' });
    const all = loadCredits();
    if (!(name in all)) all[name] = defaultCredits();
    if (all[name] < amount) return sendJSON(res, 402, { ok: false, error: '积分不够了，去找老师', credits: all[name] });
    all[name] = Math.round((all[name] - amount) * 10) / 10;
    if (!saveCredits(all)) return sendJSON(res, 500, { ok: false, error: '积分保存失败' });
    return sendJSON(res, 200, { ok: true, credits: all[name] });
  }

  /* ===== 学生积分：退回（生成失败时自动调用） ===== */
  if (pathname === '/api/credits/refund' && req.method === 'POST') {
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const name = String(body.name || '').trim().slice(0, 30);
    const amount = Number(body.amount);
    if (!(amount > 0)) return sendJSON(res, 400, { ok: false, error: '参数不对' });
    const sidR = stuAuth(req);
    if (sidR) {
      const students = loadStudents(); const st = students[sidR];
      if (st) { st.credits = Math.round(((st.credits || 0) + amount) * 10) / 10; ledgerAdd(st, amount, String(body.reason || '退回积分').slice(0, 30), 'gain'); saveStudents(students); return sendJSON(res, 200, { ok: true, credits: st.credits }); }
    }
    if (!name) return sendJSON(res, 400, { ok: false, error: '参数不对' });
    const all = loadCredits();
    all[name] = Math.round(((name in all ? all[name] : defaultCredits()) + amount) * 10) / 10;
    saveCredits(all);
    return sendJSON(res, 200, { ok: true, credits: all[name] });
  }

  /* ===== 前台：程序版本（服务器 JSON 存储，可迁移） ===== */
  if (pathname === '/api/programs' && req.method === 'GET') {
    const list = loadPrograms();
    return sendJSON(res, 200, { ok: true, programs: list.map(stripCode) });
  }
  if (pathname === '/api/programs/latest' && req.method === 'GET') {
    const list = loadPrograms();
    return sendJSON(res, 200, { ok: true, program: list[list.length - 1] || null });
  }
  if (pathname === '/api/programs' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req, 256 * 1024)); }
    catch (e) { return sendJSON(res, 400, { ok: false, error: '请求格式不对' }); }
    const type = ['gen', 'adjust', 'fix'].includes(body.type) ? body.type : 'gen';
    const idea = String(body.idea || '').slice(0, 500);
    const rules = Array.isArray(body.rules) ? body.rules.map(function (x) { return String(x).slice(0, 200); }).slice(0, 30) : [];
    const code = String(body.code || '');
    if (!code.trim()) return sendJSON(res, 400, { ok: false, error: '没有程序内容' });
    if (code.length > 20000) return sendJSON(res, 400, { ok: false, error: '程序太长' });
    const list = loadPrograms();
    const version = (list.length ? list[list.length - 1].version : 0) + 1;
    const item = { version: version, type: type, idea: idea, rules: rules, code: code, time: new Date().toISOString() };
    list.push(item);
    while (list.length > 200) list.shift();
    if (!savePrograms(list)) return sendJSON(res, 500, { ok: false, error: '版本保存失败：服务器没有可写目录' });
    return sendJSON(res, 200, { ok: true, version: version });
  }

  /* ===== 前台：生成 ===== */
  if (pathname === '/api/generate' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req, 256 * 1024)); }
    catch (e) { return sendJSON(res, 400, { ok: false, error: '请求格式不对' }); }
    const mode = String(body.mode || '').trim();
    const isFix = mode === 'fix';
    const text = String(body.text || '').trim();
    if (!isFix) {
      if (!text) return sendJSON(res, 400, { ok: false, error: '缺少描述内容' });
      if (text.length > 500) return sendJSON(res, 400, { ok: false, error: '描述太长了，控制在 500 字以内' });
    } else if (!String(body.error || '').trim()) {
      return sendJSON(res, 400, { ok: false, error: '没有拿到板子的报错信息' });
    }

    const apiKey = effectiveKey(body.apiKey);
    if (!apiKey) {
      return sendJSON(res, 400, {
        ok: false,
        error: 'AI 还没配置好：请老师打开后台配置模型 Key'
      });
    }
    const model = effectiveModel(body.model);
    const base = effectiveBase(body.apiBase);
    const history = Array.isArray(body.history) ? body.history.slice(-3) : [];
    /* 流式：前端传 stream:true，这里用 SSE 边生成边推，避免长时间干等 */
    const wantStream = body.stream === true || body.stream === '1';
    if (wantStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*'
      });
      const push = (obj) => { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) {} };
      push({ start: true, model, mode: isFix ? 'fix' : 'gen' });
      const release = await arkAcquire();
      try {
        const opts = { apiKey, model, text, base, history, timeoutMs: STREAM_TIMEOUT_MS };
        if (isFix) opts.prompt = buildFixPrompt(body.error, body.code);
        opts.onDelta = (d) => push({ delta: d });
        const r = await callArkStream(opts);
        push({ done: true, reply: r.reply, model, mode: isFix ? 'fix' : 'gen' });
      } catch (e) {
        const msg = e.message || '模型调用失败';
        push({ error: msg, hintModels: parseModelHint(msg) });
      } finally {
        release();
        try { res.end(); } catch (e) {}
      }
      return;
    }

    try {
      const opts = { apiKey, model, text, base, history, timeoutMs: ARK_TIMEOUT_MS };
      if (isFix) opts.prompt = buildFixPrompt(body.error, body.code);
      const r = await callArk(opts);
      return sendJSON(res, 200, { ok: true, reply: r.reply, model, mode: isFix ? 'fix' : 'gen' });
    } catch (e) {
      const msg = e.message || '模型调用失败';
      return sendJSON(res, 502, { ok: false, error: msg, hintModels: parseModelHint(msg) });
    }
  }


  /* ================= 账号系统 API ================= */

  /* 班级列表（登录页下拉，公开） */
  if (pathname === '/api/auth/classes' && req.method === 'GET') {
    return sendJSON(res, 200, { ok: true, classes: sortClasses(loadClasses()) });
  }

  /* 教师账号列表（登录页下拉用） */
  if (pathname === '/api/auth/teachers' && req.method === 'GET') {
    const students = loadStudents();
    return sendJSON(res, 200, { ok: true, teachers: teacherList(students).map(function (t) { return { id: t.id, name: t.name }; }) });
  }

  /* 教师登录：账号 = 下拉选名字 + 密码；成功后同时拿到学生端 token 和后台 token */
  if (pathname === '/api/auth/teacher/login' && req.method === 'POST') {
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const name = String(body.name || '').trim(), pwd = String(body.pwd || '');
    const students = loadStudents();
    let tid = null; Object.keys(students).forEach(function (k) { if (!tid && students[k].teacher && students[k].name === name) tid = k; });
    if (!tid) return sendJSON(res, 404, { ok: false, error: '没找到这位老师，找管理员加一下账号' });
    const st = students[tid];
    if (st.pwd !== pwdHash(pwd)) return sendJSON(res, 403, { ok: false, error: '密码不正确（初始密码为 123456）' });
    return sendJSON(res, 200, { ok: true, token: issueStuToken(tid), adminToken: issueToken(), teacher: { id: tid, name: st.name }, mustChange: st.pwd === INIT_PWD_HASH });
  }

  /* 学生登录 */
  if (pathname === '/api/auth/login' && req.method === 'POST') {
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const cls = String(body.cls || '').trim(), name = String(body.name || '').trim(), pwd = String(body.pwd || '');
    if (!name) return sendJSON(res, 400, { ok: false, error: '请填姓名' });
    const students = loadStudents();
    /* 访客通道：开关打开后，登录页出现「访客」，只填姓名 + 老师现场公布的口令 */
    if (cls === '游客' || cls === '访客' || cls === '访客班' || body.guest) {
      const s2 = loadSite2();
      if (!s2.guestOn) return sendJSON(res, 403, { ok: false, error: '游客通道没有开放，请用班级账号登录' });
      if (!s2.guestPwd || String(pwd) !== String(s2.guestPwd)) return sendJSON(res, 403, { ok: false, error: '游客口令不对，问一下老师' });
      if (!name) return sendJSON(res, 400, { ok: false, error: '请填一个名字' });
      const bad = await badTextHit(name); if (bad) logSensitive('', '游客登录名', name, bad);
      let gst = null; Object.keys(students).forEach(k => { if (!gst && students[k].guest && students[k].name === name) gst = students[k]; });
      if (!gst) {
        const gid = nextId('s', students);
        gst = { id: gid, cls: '游客', name: name.slice(0, 10), nick: '', avatar: '', credits: defaultCredits(), pwd: pwdHash('guest-' + Math.random()), guest: true, expireAt: 0, createdAt: Date.now() };
        students[gid] = gst; saveStudents(students);
      }
      return sendJSON(res, 200, { ok: true, token: issueStuToken(gst.id), student: pubStu(gst) });
    }
    const st = findStu(students, cls, name);
    if (!st) return sendJSON(res, 404, { ok: false, error: '没找到这位同学，核对一下班级和姓名' });
    if (st.disabled) return sendJSON(res, 403, { ok: false, error: '这个账号已被老师停用，找老师问一下' });
    if (st.pwd !== pwdHash(pwd)) return sendJSON(res, 403, { ok: false, error: '密码不正确（初始密码为 123456）' });
    if (st.guest && st.expireAt && Date.now() > st.expireAt) return sendJSON(res, 403, { ok: false, error: '这个体验账号已到期，请找老师续期' });
    return sendJSON(res, 200, { ok: true, token: issueStuToken(st.id), student: pubStu(st) });
  }

  /* 当前登录学生 */
  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const sid = stuAuth(req);
    if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const st = loadStudents()[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在了' });
    if (st.disabled) return sendJSON(res, 403, { ok: false, error: '这个账号已被老师停用' });
    return sendJSON(res, 200, { ok: true, student: pubStu(st) });
  }

  /* 学生端界面配置（公开读） */
  if (pathname === '/api/stu/site2' && req.method === 'GET') {
    const s2 = loadSite2();
    return sendJSON(res, 200, { ok: true, welcome: s2.welcome, siteSub: s2.siteSub || '', logo: s2.logo || '', notice: s2.notice, communityOn: !!s2.communityOn, tasksOn: !!s2.tasksOn,
      guestOn: !!s2.guestOn, freeCats: Array.isArray(s2.freeCats) ? s2.freeCats : FREE_CATS_DEFAULT,
      prices: { chatCost: costOf('chatCost'), flowCost: costOf('flowCost'), codeCost: costOf('codeCost'), adjustCost: costOf('adjustCost'), hintCost: costOf('hintCost') },
      chatRoundLimit: chatRoundLimit() });
  }

  /* 个人中心：资料 + 统计 */
  if (pathname === '/api/stu/me' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const st = loadStudents()[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const myProgs = (loadUSpace()[sid]) || [];
    const comm = loadCommunity();
    let likes = 0, featured = 0;
    comm.forEach(c => { if (c.sid === sid) { featured++; likes += (c.likes || []).length; } });
    let done = 0;
    loadTasks().forEach(t => { if (t.submissions && t.submissions[sid]) done++; });
    const _rrPend = loadRoundReqs().some(function (r) { return r.sid === sid && r.status === 'pending'; });
    return sendJSON(res, 200, { ok: true, student: pubStu(st),
      stats: { programs: myProgs.length, featured: featured, likes: likes, tasksDone: done },
      rounds: { used: Number(st.rounds) || 0, limit: effRoundLimit(st), bonus: Number(st.bonusRounds) || 0, pending: _rrPend },
      hintCost: costOf('hintCost') });
  }

  /* 学生：我的积分流水（来源 + / 消耗 -） */
  if (pathname === '/api/stu/credits/log' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const st = loadStudents()[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const L = loadLedger();
    const arr = Array.isArray(L[sid]) ? L[sid] : [];
    let gain = 0, spend = 0;
    arr.forEach(function (e) { const d = Number(e.d) || 0; if (d > 0) gain += d; else spend += -d; });
    const list = arr.slice().reverse().map(function (e) { return { t: e.t, d: e.d, r: e.r || (e.d > 0 ? '获得积分' : '消耗积分'), k: e.k || (e.d > 0 ? 'gain' : 'spend'), b: e.b }; });
    return sendJSON(res, 200, { ok: true, balance: Math.round((Number(st.credits) || 0) * 100) / 100,
      gain: Math.round(gain * 100) / 100, spend: Math.round(spend * 100) / 100, list: list });
  }

  /* 个人中心：改网名 / 头像 */
  if (pathname === '/api/stu/me/update' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (body.nick !== undefined) {
      const nk = String(body.nick || '').trim();
      if (nk) {
        const _badNick = await badTextHit(nk);
        if (_badNick) { logSensitive(sid, '昵称', nk, _badNick); return sendJSON(res, 400, { ok: false, error: '昵称里有不太合适的词，换一个吧（昵称最多 6 个字）' }); }
      }
      st.nick = Array.from(nk).slice(0, 6).join('');
    }
    if (body.avatar !== undefined) {
      const av = String(body.avatar || '').trim();
      if (/^\/covers\/[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(av)) st.avatar = av;
      else st.avatar = Array.from(av).slice(0, 4).join('');
    }
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, student: pubStu(st) });
  }

  /* 个人中心：改密码 */
  if (pathname === '/api/stu/me/pwd' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (st.pwd !== pwdHash(String(body.oldPwd || ''))) return sendJSON(res, 403, { ok: false, error: '原密码不对' });
    const np = String(body.newPwd || '');
    if (np.length < 4 || np.length > 20) return sendJSON(res, 400, { ok: false, error: '新密码要 4~20 位' });
    st.pwd = pwdHash(np);
    saveStudents(students);
    return sendJSON(res, 200, { ok: true });
  }

  /* ================= 管理：信息中心（敏感词记录 / 学生留言 / 借用申请） ================= */
  if (pathname === '/api/admin/inbox' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const qtype = String(u.searchParams.get('type') || '').trim();
    const qcls = String(u.searchParams.get('cls') || '').trim();
    const qname = String(u.searchParams.get('name') || '').trim().toLowerCase();
    const qstatus = String(u.searchParams.get('status') || '').trim();
    let list = loadInbox();
    const counts = { all: list.length, unread: list.filter(function (x) { return !x.read; }).length,
      sensitive: 0, note: 0, borrow: 0, round: 0, borrowPending: 0, roundPending: 0 };
    list.forEach(function (x) {
      if (counts[x.type] !== undefined) counts[x.type]++;
      if ((x.type === 'borrow' || x.type === 'round') && x.status === 'pending') counts[x.type + 'Pending']++;
    });
    if (qtype) list = list.filter(function (x) { return x.type === qtype; });
    if (qcls) list = list.filter(function (x) { return x.cls === qcls; });
    if (qname) list = list.filter(function (x) { return (String(x.name || '') + ' ' + String(x.text || '')).toLowerCase().indexOf(qname) >= 0; });
    if (qstatus === 'unread') list = list.filter(function (x) { return !x.read; });
    if (qstatus === 'pending') list = list.filter(function (x) { return (x.type === 'borrow' || x.type === 'round') && x.status === 'pending'; });
    return sendJSON(res, 200, { ok: true, list: list.slice(0, 500), counts: counts, quota: borrowQuota(), approved: borrowApproved() });
  }
  if (pathname === '/api/admin/inbox/read' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const box = loadInbox();
    if (body.all) box.forEach(function (x) { x.read = true; });
    else { const it = box.find(function (x) { return x.id === String(body.id || ''); }); if (it) it.read = true; }
    saveInbox(box);
    return sendJSON(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/inbox/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    saveInbox(loadInbox().filter(function (x) { return x.id !== String(body.id || ''); }));
    return sendJSON(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/inbox/decide' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const box = loadInbox(); const it = box.find(function (x) { return x.id === String(body.id || ''); });
    if (!it || (it.type !== 'borrow' && it.type !== 'round')) return sendJSON(res, 404, { ok: false, error: '没有这条申请' });
    it.status = body.ok ? 'ok' : 'no'; it.read = true; it.decidedAt = new Date().toISOString();
    saveInbox(box);
    if (it.type === 'round') {
      /* 同步更新轮数申请表 + 直接给学生加轮数 */
      let granted = 0;
      try {
        const reqs = loadRoundReqs(); const r = reqs.find(x => x.id === String(it.refId || ''));
        if (r && r.status === 'pending') {
          r.doneTime = new Date().toISOString();
          if (body.ok) {
            const n = (body.rounds === undefined || body.rounds === '' || body.rounds === null) ? 20 : Math.max(1, Math.floor(Number(body.rounds) || 20));
            const students = loadStudents(); const st = students[r.sid];
            if (st) { st.bonusRounds = (Number(st.bonusRounds) || 0) + n; saveStudents(students); granted = n; }
            r.status = 'ok'; r.granted = n;
          } else { r.status = 'no'; r.granted = 0; }
          saveRoundReqs(reqs);
        }
      } catch (e) {}
      return sendJSON(res, 200, { ok: true, status: it.status, granted: granted });
    }
    const q = borrowQuota(), used = borrowApproved();
    return sendJSON(res, 200, { ok: true, status: it.status, quota: q, approved: used, full: q > 0 && used >= q });
  }
  if (pathname === '/api/admin/borrow/quota' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const n = Number(body.quota);
    CONFIG.borrowQuota = (isFinite(n) && n > 0) ? Math.min(500, Math.floor(n)) : 0;
    saveConfig();
    return sendJSON(res, 200, { ok: true, quota: CONFIG.borrowQuota, approved: borrowApproved() });
  }
  if (pathname === '/api/admin/students/mute' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[String(body.id || '')];
    if (!st) return sendJSON(res, 404, { ok: false, error: '没有这个学生' });
    st.mute = !!body.mute; saveStudents(students);
    return sendJSON(res, 200, { ok: true, mute: !!st.mute, name: st.name });
  }

  /* ================= 管理：班级 & 教师账号 ================= */
  if (pathname === '/api/admin/classes' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const cnt = {};
    Object.keys(students).forEach(function (k) { const st = students[k]; if (st && !st.teacher && st.cls) cnt[st.cls] = (cnt[st.cls] || 0) + 1; });
    return sendJSON(res, 200, { ok: true, classes: sortClasses(loadClasses()).map(function (c) { return { cls: c, count: cnt[c] || 0 }; }) });
  }
  if (pathname === '/api/admin/classes/add' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    let cls = String(body.cls || '').trim().slice(0, 10);
    if (cls && cls !== '访客班' && cls !== '游客' && cls.slice(-1) === '班') cls = cls.slice(0, -1);
    if (!cls) return sendJSON(res, 400, { ok: false, error: '请填班级名，比如：六甲' });
    if (cls === '访客班' || cls === '游客' || cls === '教师') return sendJSON(res, 400, { ok: false, error: '这个名称不能用作班级' });
    const a = loadClasses();
    if (a.indexOf(cls) >= 0) return sendJSON(res, 400, { ok: false, error: cls + ' 已经存在了' });
    a.push(cls); saveClasses(a);
    return sendJSON(res, 200, { ok: true, cls: cls });
  }
  if (pathname === '/api/admin/classes/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const cls = String(body.cls || '').trim();
    if (!cls) return sendJSON(res, 400, { ok: false, error: '缺班级名' });
    const students = loadStudents();
    const delIds = Object.keys(students).filter(function (k) { return !students[k].teacher && students[k].cls === cls; });
    delIds.forEach(function (id) { delete students[id]; });
    saveStudents(students);
    const us = loadUSpace(); let uDirty = false;
    delIds.forEach(function (id) { if (us[id]) { delete us[id]; uDirty = true; } });
    if (uDirty) saveUSpace(us);
    saveClasses(loadClasses().filter(function (c) { return c !== cls; }));
    return sendJSON(res, 200, { ok: true, deleted: delIds.length });
  }
  if (pathname === '/api/admin/teachers' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    return sendJSON(res, 200, { ok: true, teachers: teacherList(loadStudents()) });
  }
  if (pathname === '/api/admin/teachers/add' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const name = String(body.name || '').trim().slice(0, 12);
    if (!name) return sendJSON(res, 400, { ok: false, error: '请填老师姓名' });
    const students = loadStudents();
    const tks = Object.keys(students);
    for (let i = 0; i < tks.length; i++) if (students[tks[i]].teacher && students[tks[i]].name === name) return sendJSON(res, 400, { ok: false, error: '已经有这位老师的账号了' });
    let maxT = 0; tks.forEach(function (k) { const m = /^t(\d+)$/.exec(k); if (m) maxT = Math.max(maxT, +m[1]); });
    const id = 't' + (maxT + 1);
    students[id] = { id: id, cls: '教师', name: name, nick: name, avatar: '🧑‍🏫', credits: 0, pwd: INIT_PWD_HASH, teacher: true, createdAt: Date.now() };
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, id: id, name: name });
  }
  if (pathname === '/api/admin/teachers/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents();
    const id = String(body.id || '');
    if (!students[id] || !students[id].teacher) return sendJSON(res, 404, { ok: false, error: '没有这位老师' });
    if (teacherList(students).length <= 1) return sendJSON(res, 400, { ok: false, error: '至少留一个老师账号' });
    const nm = students[id].name;
    delete students[id]; saveStudents(students);
    return sendJSON(res, 200, { ok: true, deleted: nm });
  }
  if (pathname === '/api/admin/teachers/resetpwd' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const t = students[String(body.id || '')];
    if (!t || !t.teacher) return sendJSON(res, 404, { ok: false, error: '没有这位老师' });
    t.pwd = INIT_PWD_HASH; saveStudents(students);
    return sendJSON(res, 200, { ok: true });
  }

  /* ================= 管理：学生与名单 ================= */

  /* 学生全量列表 */
  if (pathname === '/api/admin/students' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const list = Object.keys(students).filter(k => !students[k].teacher).map(k => Object.assign(pubStu(students[k]), {
      guest: !!students[k].guest, expireAt: students[k].expireAt || 0, disabled: !!students[k].disabled, mute: !!students[k].mute, chatCount: students[k].chatCount || 0, chatMonthCount: students[k].chatMonthCount || 0
    }));
    const order = '一二三四五六';
    list.sort((a, b) => (order.indexOf(a.cls[0]) - order.indexOf(b.cls[0])) || a.cls.localeCompare(b.cls, 'zh') || a.name.localeCompare(b.name, 'zh'));
    return sendJSON(res, 200, { ok: true, students: list });
  }

  /* 禁用 / 启用账号 */
  if (pathname === '/api/admin/students/disable' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[String(body.sid || '')];
    if (!st) return sendJSON(res, 404, { ok: false, error: '没找到这个学生' });
    st.disabled = !!body.disabled;
    saveStudents(students);
    if (st.disabled) { studentTokens().forEach((v, k) => { if (v === st.id) studentTokens().delete(k); }); saveStuSess(); }
    return sendJSON(res, 200, { ok: true, sid: st.id, disabled: !!st.disabled });
  }

  /* AI 解析名单文本 → 预览（不入库） */
  if (pathname === '/api/admin/students/parse' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 128 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const text = String(body.text || '').slice(0, 8000);
    if (!text.trim()) return sendJSON(res, 400, { ok: false, error: '请先把名单粘贴进来' });
    if (!effectiveKey()) return sendJSON(res, 400, { ok: false, error: '还没配置模型 Key，先去「模型配置」页填好' });
    const prompt = [
      '把下面这份名单整理成学生名单 JSON。文本可能是从 Excel / 表格 / 文档里直接复制的，可能带表头、序号、空格、制表符，甚至夹杂无关内容。',
      '【班级格式统一】：统一成「年级汉字 + 甲乙丙丁」，例如：六一/六(1)/601 → 六甲，五(3)/503 → 五丙，四二 → 四乙。一年级写「一」，二年级写「二」，依次类推；1班=甲、2班=乙、3班=丙、4班=丁，5班=戊、6班=己。',
      '【姓名】：只保留 2~4 个汉字的姓名，忽略学号、性别、备注等所有其他列。',
      '【输出】：只输出 JSON 数组，不要任何解释、不要代码块标记，格式：[{"cls":"六甲","name":"张三"},{"cls":"六甲","name":"李四"}]',
      '',
      '【名单原文】',
      text
    ].join('\n');
    try {
      const r = await callArk({ apiKey: effectiveKey(), model: effectiveModel(), base: effectiveBase(), prompt: prompt, timeoutMs: 90000 });
      const m = String(r.reply || '').match(/\[[\s\S]*\]/);
      const arr = m ? JSON.parse(m[0]) : [];
      const clean = [];
      (Array.isArray(arr) ? arr : []).forEach(x => {
        const cls = String((x && x.cls) || '').trim().slice(0, 10);
        const name = String((x && x.name) || '').trim().slice(0, 12);
        if (cls && name && clean.every(y => !(y.cls === cls && y.name === name))) clean.push({ cls: cls, name: name });
      });
      return sendJSON(res, 200, { ok: true, students: clean, count: clean.length });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: 'AI 整理失败：' + e.message }); }
  }

  /* 名单入库（重复自动跳过；旧积分按姓名自动迁移） */
  if (pathname === '/api/admin/students/commit' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 128 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const list = Array.isArray(body.students) ? body.students : [];
    if (!list.length) return sendJSON(res, 400, { ok: false, error: '名单是空的' });
    const students = loadStudents();
    const oldCredits = loadCredits();
    let added = 0, skipped = 0;
    list.forEach(it => {
      const cls = String((it && it.cls) || '').trim().slice(0, 10);
      const name = String((it && it.name) || '').trim().slice(0, 12);
      if (!cls || !name) return;
      if (findStu(students, cls, name)) { skipped++; return; }
      const id = nextId('s', students);
      let credits = defaultCredits();
      Object.keys(oldCredits).forEach(k => { if (k.indexOf(name) >= 0 && typeof oldCredits[k] === 'number') credits = oldCredits[k]; });
      students[id] = { id: id, cls: cls, name: name, pwd: INIT_PWD_HASH, nick: '', avatar: '',
                       credits: credits, achievements: [], created: new Date().toISOString() };
      added++;
    });
    list.forEach(function (it) { addClassIfNew(String((it && it.cls) || '').trim().slice(0, 10)); });
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, added: added, skipped: skipped, total: Object.keys(students).length });
  }

  /* 改学生资料 / 积分 */
  if (pathname === '/api/admin/students/update' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[String(body.id || '')];
    if (!st) return sendJSON(res, 404, { ok: false, error: '没有这个学生' });
    if (body.credits !== undefined) { const c = Number(body.credits); if (isFinite(c) && c >= 0 && c <= 100000) {
      const _oldC = Number(st.credits) || 0; st.credits = Math.round(c * 10) / 10;
      const _dc = Math.round((st.credits - _oldC) * 100) / 100;
      if (_dc) ledgerAdd(st, _dc, _dc > 0 ? '老师加积分' : '老师减积分', _dc > 0 ? 'gain' : 'spend');
    } }
    if (body.nick !== undefined) { const _badNick = await badTextHit(String(body.nick || '')); if (_badNick) logSensitive(st.id || '', '昵称', String(body.nick || ''), _badNick); st.nick = String(body.nick || '').trim().slice(0, 12); }
    if (body.avatar !== undefined) st.avatar = String(body.avatar || '').trim().slice(0, 8);
    if (body.cls !== undefined && String(body.cls).trim()) { st.cls = String(body.cls).trim().slice(0, 10); addClassIfNew(st.cls); }
    if (body.name !== undefined && String(body.name).trim()) st.name = String(body.name).trim().slice(0, 12);
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, student: pubStu(st) });
  }

  /* 删除学生（连带清理空间与点赞） */
  if (pathname === '/api/admin/students/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const sid = String(body.id || '');
    const students = loadStudents();
    if (!students[sid]) return sendJSON(res, 404, { ok: false, error: '没有这个学生' });
    const stuName = students[sid].name;
    delete students[sid]; saveStudents(students);
    const us = loadUSpace(); if (us[sid]) { delete us[sid]; saveUSpace(us); }
    const groups = loadGroups(); let gDirty = false;
    Object.keys(groups).forEach(gid => {
      const g = groups[gid];
      const i = g.members.indexOf(sid);
      if (i >= 0) { g.members.splice(i, 1); if (g.leader === sid) g.leader = null; gDirty = true; }
    });
    if (gDirty) saveGroups(groups);
    return sendJSON(res, 200, { ok: true, deleted: stuName });
  }

  /* 重置学生密码为 123456 */
  if (pathname === '/api/admin/students/resetpwd' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[String(body.id || '')];
    if (!st) return sendJSON(res, 404, { ok: false, error: '没有这个学生' });
    st.pwd = INIT_PWD_HASH; saveStudents(students);
    return sendJSON(res, 200, { ok: true });
  }

  /* 批量积分：给全班/全组统一设置或加减 */
  if (pathname === '/api/admin/students/batchcredits' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents();
    const ids = Array.isArray(body.ids) ? body.ids : [];
    const mode = String(body.mode || 'set');
    const amount = Number(body.amount);
    if (!ids.length) return sendJSON(res, 400, { ok: false, error: '没选学生' });
    if (!(isFinite(amount))) return sendJSON(res, 400, { ok: false, error: '积分数量不对' });
    let n = 0;
    ids.forEach(id => {
      const st = students[id]; if (!st) return;
      const _oldB = Number(st.credits) || 0;
      if (mode === 'set') st.credits = Math.max(0, Math.round(amount * 10) / 10);
      else if (mode === 'reduce') st.credits = Math.max(0, Math.round(((st.credits || 0) - amount) * 10) / 10);
      else st.credits = Math.max(0, Math.round(((st.credits || 0) + amount) * 10) / 10);
      const _db = Math.round((st.credits - _oldB) * 100) / 100;
      if (_db) ledgerAdd(st, _db, mode === 'set' ? '老师设置积分' : (mode === 'reduce' ? '老师批量减积分' : '老师批量加积分'), _db > 0 ? 'gain' : 'spend');
      n++;
    });
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, updated: n });
  }

  /* 管理：学生端界面自定义 */
  if (pathname === '/api/admin/site2' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 600 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const s2 = loadSite2();
    if (body.welcome !== undefined) s2.welcome = String(body.welcome || '').trim().slice(0, 40) || '掌控板编程天地';
    if (body.siteSub !== undefined) s2.siteSub = String(body.siteSub || '').trim().slice(0, 60) || '信息科技课堂 · 掌控板编程学习平台';
    if (typeof body.logo === 'string' && (body.logo === '' || (body.logo.indexOf('data:image/') === 0 && body.logo.length <= 450 * 1024))) s2.logo = body.logo;
    if (body.notice !== undefined) s2.notice = String(body.notice || '').trim().slice(0, 200);
    if (body.communityOn !== undefined) s2.communityOn = !!body.communityOn;
    if (body.tasksOn !== undefined) s2.tasksOn = !!body.tasksOn;
    if (body.guestOn !== undefined) s2.guestOn = !!body.guestOn;
    if (body.guestPwd !== undefined) s2.guestPwd = String(body.guestPwd || '').trim().slice(0, 30);
    if (body.freeCats !== undefined) {
      let arr = body.freeCats;
      if (typeof arr === 'string') arr = arr.split(/[,，\n\r]+/);
      arr = (Array.isArray(arr) ? arr : []).map(x => String(x || '').trim().slice(0, 12)).filter(x => !!x);
      s2.freeCats = arr.length ? Array.from(new Set(arr)).slice(0, 20) : FREE_CATS_DEFAULT.slice();
    }
    saveSite2(s2);
    return sendJSON(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/site2' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const s2 = loadSite2();
    return sendJSON(res, 200, { ok: true, welcome: s2.welcome, siteSub: s2.siteSub || '', logo: s2.logo || '', notice: s2.notice, communityOn: !!s2.communityOn, tasksOn: !!s2.tasksOn,
      guestOn: !!s2.guestOn, guestPwd: s2.guestPwd || '', freeCats: Array.isArray(s2.freeCats) ? s2.freeCats : FREE_CATS_DEFAULT });
  }


  /* ================= 分组（课堂现场分组用） ================= */

  /* 学生：本班分组信息 */
  if (pathname === '/api/stu/groupinfo' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents(); const me = students[sid];
    if (!me) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const s2 = loadSite2();
    const gm = (s2.groupMode && s2.groupMode[me.cls]) || { open: false, max: 0, locked: false };
    const groups = loadGroups();
    const clsGroups = Object.keys(groups).map(k => groups[k]).filter(g => g.cls === me.cls);
    const classmates = Object.keys(students).map(k => students[k]).filter(x => x.cls === me.cls)
      .map(x => {
        const g = myGroup(groups, x.id);
        return { id: x.id, name: x.name, nick: x.nick || x.name, avatar: x.avatar || '🙂', grouped: g ? g.id : null };
      });
    classmates.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    const mg = myGroup(groups, sid);
    var mgMembers = [];
    if (mg) {
      const ids = (mg.members || []).slice();
      if (mg.leader && ids.indexOf(mg.leader) > 0) { ids.splice(ids.indexOf(mg.leader), 1); ids.unshift(mg.leader); }
      mgMembers = ids.map(id => { const x = students[id]; return x ? { id: x.id, name: x.name, nick: x.nick || x.name, avatar: x.avatar || '🙂', isLeader: mg.leader === id } : null; }).filter(Boolean);
    }
    return sendJSON(res, 200, { ok: true, groupMode: gm, classmates: classmates,
      myGroup: mg ? { id: mg.id, name: mg.name, no: groupNo(groups, mg), label: groupLabel(groups, mg), leader: mg.leader, credits: mg.credits || 0, members: mgMembers } : null });
  }

  /* 学生：提交分组（每组派一个代表勾选本组成员） */
  if (pathname === '/api/stu/group/form' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const me = students[sid];
    if (!me) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const s2 = loadSite2();
    const gm = (s2.groupMode && s2.groupMode[me.cls]) || { open: false, max: 0, locked: false };
    if (!gm.open) return sendJSON(res, 403, { ok: false, error: '老师还没开启分组' });
    if (gm.locked) return sendJSON(res, 403, { ok: false, error: '分组已经锁定，找老师调整' });
    const groups = loadGroups();
    if (myGroup(groups, sid)) return sendJSON(res, 400, { ok: false, error: '你已经在某个组里了' });
    const memberIds = Array.isArray(body.memberIds) ? body.memberIds.map(String) : [];
    const uniq = [];
    memberIds.forEach(id => { if (uniq.indexOf(id) < 0) uniq.push(id); });
    if (uniq.indexOf(sid) < 0) uniq.push(sid);
    if (uniq.length < 2) return sendJSON(res, 400, { ok: false, error: '一个组至少 2 个人' });
    if (gm.max > 0 && uniq.length > gm.max) return sendJSON(res, 400, { ok: false, error: '这组最多 ' + gm.max + ' 人，你选了 ' + uniq.length + ' 人' });
    for (let i = 0; i < uniq.length; i++) {
      const x = students[uniq[i]];
      if (!x || x.cls !== me.cls) return sendJSON(res, 400, { ok: false, error: '只能选本班同学' });
      if (myGroup(groups, uniq[i])) return sendJSON(res, 400, { ok: false, error: x.name + ' 已经有组了，刷新看看最新情况' });
    }
    const gid = nextId('g', groups);
    const gno = nextFreeGroupNo(groups, me.cls);
    /* v4.7：组名由老师统一设置，学生分组时不能起名，组号按先后自动排 */
    groups[gid] = { id: gid, cls: me.cls, name: '第' + gno + '组', members: uniq, leader: null, credits: Math.max(0, Number(CONFIG.defaultGroupCredits) || 0), created: new Date().toISOString() };
    saveGroups(groups);
    uniq.forEach(id => award(students, id, '🤝团队合作'));
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, group: groups[gid] });
  }

  /* 管理：分组总览（某班） */
  if (pathname === '/api/admin/groups' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const cls = String(u.searchParams.get('cls') || '').trim();
    const students = loadStudents(); const groups = loadGroups();
    const clsGroups = Object.keys(groups).map(k => groups[k]).filter(g => !cls || g.cls === cls)
      .sort((a, b) => String(a.cls).localeCompare(String(b.cls)) || String(a.created || '').localeCompare(String(b.created || '')))
      .map(g => ({ id: g.id, cls: g.cls, name: g.name, no: groupNo(groups, g), label: groupLabel(groups, g), leader: g.leader, credits: g.credits || 0, created: g.created,
        members: (g.members || []).map(id => { const x = students[id]; return x ? { id: x.id, name: x.name, nick: x.nick || x.name } : null; }).filter(Boolean) }));
    const ungrouped = Object.keys(students).map(k => students[k]).filter(x => (!cls || x.cls === cls || !cls) && !x.teacher && !myGroup(groups, x.id))
      .map(x => ({ id: x.id, cls: x.cls, name: x.name, nick: x.nick || x.name, credits: x.credits || 0 }));
    ungrouped.sort((a, b) => String(a.cls).localeCompare(String(b.cls)) || String(a.name).localeCompare(String(b.name), 'zh'));
    const s2 = loadSite2();
    return sendJSON(res, 200, { ok: true, groups: clsGroups, ungrouped: ungrouped, groupMode: (s2.groupMode || {}), defGroupCredits: Number(CONFIG.defaultGroupCredits) || 0 });
  }

  /* 管理：开启/关闭/锁定 某班分组模式 */
  if (pathname === '/api/admin/groupmode' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const cls = String(body.cls || '').trim();
    if (!cls) return sendJSON(res, 400, { ok: false, error: '缺班级' });
    const s2 = loadSite2();
    s2.groupMode = s2.groupMode || {};
    const gm = s2.groupMode[cls] || { open: false, max: 0, locked: false };
    if (body.open !== undefined) gm.open = !!body.open;
    if (body.locked !== undefined) gm.locked = !!body.locked;
    if (body.max !== undefined) { const m = Number(body.max); gm.max = (isFinite(m) && m >= 0 && m <= 20) ? Math.round(m) : 0; }
    s2.groupMode[cls] = gm;
    saveSite2(s2);
    return sendJSON(res, 200, { ok: true, groupMode: gm });
  }

  /* 管理：调整组成员（加人/移人） */
  if (pathname === '/api/admin/groups/members' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const groups = loadGroups(); const students = loadStudents();
    const g = groups[String(body.gid || '')];
    if (!g) return sendJSON(res, 404, { ok: false, error: '没有这个组' });
    (Array.isArray(body.remove) ? body.remove : []).forEach(id => {
      const i = g.members.indexOf(String(id));
      if (i >= 0) g.members.splice(i, 1);
      if (g.leader === String(id)) g.leader = null;
    });
    (Array.isArray(body.add) ? body.add : []).forEach(id => {
      id = String(id);
      const x = students[id];
      if (!x || x.cls !== g.cls) return;
      if (myGroup(groups, id)) return;
      g.members.push(id);
    });
    saveGroups(groups);
    return sendJSON(res, 200, { ok: true, group: g });
  }

  /* 管理：指定组长 */
  if (pathname === '/api/admin/groups/leader' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const groups = loadGroups(); const g = groups[String(body.gid || '')];
    if (!g) return sendJSON(res, 404, { ok: false, error: '没有这个组' });
    const sid = String(body.sid || '');
    if (g.members.indexOf(sid) < 0) return sendJSON(res, 400, { ok: false, error: '组长必须是本组成员' });
    g.leader = sid;
    if (g.members.indexOf(sid) > 0) { g.members.splice(g.members.indexOf(sid), 1); g.members.unshift(sid); }
    saveGroups(groups);
    return sendJSON(res, 200, { ok: true });
  }

  /* 管理：解散一个组 */
  if (pathname === '/api/admin/groups/disband' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const groups = loadGroups(); const gid = String(body.gid || '');
    if (!groups[gid]) return sendJSON(res, 404, { ok: false, error: '没有这个组' });
    delete groups[gid]; saveGroups(groups);
    const gs = loadGSpace(); if (gs[gid]) { delete gs[gid]; saveGSpace(gs); }
    return sendJSON(res, 200, { ok: true });
  }

  /* 管理：小组积分（设值/累加） */
  if (pathname === '/api/admin/groups/credits' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const groups = loadGroups(); const gid = String(body.gid || '');
    if (!groups[gid]) return sendJSON(res, 404, { ok: false, error: '没有这个组' });
    const amount = Number(body.amount);
    if (!(amount >= 0)) return sendJSON(res, 400, { ok: false, error: '积分数量不对' });
    if (body.mode === 'add') groups[gid].credits = (groups[gid].credits || 0) + amount;
    else groups[gid].credits = amount;
    saveGroups(groups);
    return sendJSON(res, 200, { ok: true, credits: groups[gid].credits });
  }

  /* ================= 个人空间 ================= */

  /* 学生：有话对老师说（留言） */
  if (pathname === '/api/stu/inbox/note' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const text = String(body.text || '').trim().slice(0, 300);
    if (!text) return sendJSON(res, 400, { ok: false, error: '先写点想跟老师说的话' });
    const bad = await badTextHit(text); if (bad) logSensitive(sid, '给老师的留言', text, bad);
    const it = pushInbox({ type: 'note', sid: sid, name: st.name || '', cls: st.cls || '', text: text });
    return sendJSON(res, 200, { ok: true, item: it });
  }
  /* 学生：申请借用掌控板 */
  if (pathname === '/api/stu/inbox/borrow' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const text = String(body.text || '').trim().slice(0, 200) || '想借掌控板练习编程';
    const box = loadInbox();
    const mine = box.find(function (x) { return x.type === 'borrow' && x.sid === sid && x.status === 'pending'; });
    if (mine) return sendJSON(res, 200, { ok: true, dup: true, item: mine, msg: '你已经提交过申请了，等老师处理哦' });
    const q = borrowQuota(), used = borrowApproved();
    const full = q > 0 && used >= q;
    const it = pushInbox({ type: 'borrow', sid: sid, name: st.name || '', cls: st.cls || '', text: text, status: 'pending', full: full });
    return sendJSON(res, 200, { ok: true, item: it, full: full, msg: full ? '当前申请已满，如果还有需要，请联系老师' : '申请已发给老师，等老师同意就行' });
  }
  /* 学生：看自己的留言 / 借用申请 */
  if (pathname === '/api/stu/inbox' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const list = loadInbox().filter(function (x) { return x.sid === sid && (x.type === 'note' || x.type === 'borrow'); });
    return sendJSON(res, 200, { ok: true, list: list, quota: borrowQuota(), approved: borrowApproved() });
  }

  if (pathname === '/api/stu/space' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const list = (loadUSpace()[sid]) || [];
    return sendJSON(res, 200, { ok: true, programs: list });
  }

  /* 保存程序到个人空间（编程页自动调用） */
  /* 学生：AI 生成作品封面（图片模型） */
  if (pathname === '/api/stu/work/cover' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const title = String(body.title || '').trim().slice(0, 40);
    const desc = String(body.desc || '').trim().slice(0, 160);
    if (!title && !desc) return sendJSON(res, 400, { ok: false, error: '先写个作品名字或一句话介绍，再生成封面' });
    const _studentsC = loadStudents(); const _stC = _studentsC[sid];
    if (!_stC) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (!aiImgCap(_stC, 'cover')) return sendJSON(res, 403, { ok: false, error: '你的「AI 作品封面生成卡」用完了，找老师领卡', noCap: true });
    const bad = await badTextHit(title + ' ' + desc); if (bad) logSensitive(sid, '作品封面', title + ' ' + desc, bad);
    try {
      const cover = await genWorkCover(title, desc);
      useCard(_stC, 'cover'); saveStudents(_studentsC);
      return sendJSON(res, 200, { ok: true, cover: cover, cards: cardList(_stC) });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '封面生成失败，稍后再试' }); }
  }

  if (pathname === '/api/stu/space/save' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 256 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '请求格式不对' }); }
    const code = String(body.code || '');
    if (!code.trim()) return sendJSON(res, 400, { ok: false, error: '没有程序内容' });
    if (code.length > 20000) return sendJSON(res, 400, { ok: false, error: '程序太长' });
    const type = ['gen', 'adjust', 'fix', 'edit'].indexOf(body.type) >= 0 ? body.type : 'gen';
    const _badWork = await badTextHit(String(body.title || '') + ' ' + String(body.desc || '') + ' ' + String(body.idea || ''));
    if (_badWork) logSensitive(sid, '作品名/介绍', String(body.title || '') + ' ' + String(body.desc || ''), _badWork);
    const us = loadUSpace();
    us[sid] = us[sid] || [];
    const version = us[sid].length ? us[sid][us[sid].length - 1].version + 1 : 1;
    const item = { version: version, type: type, title: String(body.title || '').trim().slice(0, 30),
                   idea: String(body.idea || '').slice(0, 500),
                   rules: Array.isArray(body.rules) ? body.rules.map(x => String(x).slice(0, 200)).slice(0, 30) : [],
                   flow: String(body.flow || '').slice(0, 4000),
                   code: code, time: new Date().toISOString() };
    us[sid].push(item);
    while (us[sid].length > 200) us[sid].shift();
    saveUSpace(us);
    const students = loadStudents();
    if (us[sid].length === 1) award(students, sid, '🏅第一个程序');
    if (us[sid].length >= 10) award(students, sid, '💪版本达人');
    /* 直接发布到「编程社区」，不设人工审核，只按类别归档 */
    let pubInfo = null;
    if (body.publish) {
      const me = students[sid] || {};
      const s2 = loadSite2();
      const cats = (Array.isArray(s2.freeCats) && s2.freeCats.length) ? s2.freeCats : FREE_CATS_DEFAULT;
      let cat = 'free', sub = '';
      if (me.guest) { cat = 'guest'; sub = ''; }
      else {
        let taskId = String(body.taskId || '');
        if (!taskId && body.chatId) { const ch = loadChat(String(body.chatId)); if (ch && ch.sid === sid) taskId = ch.taskId || ''; }
        let tk = null;
        if (taskId) { try { tk = loadTasks().find(x => x.id === taskId) || null; } catch (e) {} }
        if (tk && tk.type === 'group') { cat = 'group'; sub = ''; }
        else { const want = String(body.sub || '').trim(); sub = cats.indexOf(want) >= 0 ? want : cats[cats.length - 1]; }
      }
      const coverRaw = String(body.cover || '').trim();
      const cover = /^\/covers\/[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(coverRaw) ? coverRaw : (coverRaw && coverRaw.length <= 8 ? coverRaw : '');
      const remixOpt = String(body.remix || '').trim();
      const title2 = (item.title || String(body.title || '').trim() || ('程序 v' + version)).slice(0, 30);
      const desc2 = String(body.desc || item.idea || '').trim().slice(0, 120);
      const nowIso = new Date().toISOString();
      const comm = loadCommunity();
      let ex = comm.find(x => x.sid === sid && x.title === title2 && ((x.cat || 'free') === cat));
      if (ex && !body.update) {
        return sendJSON(res, 200, { ok: true, version: version, dup: true, published: { exists: true, id: ex.id, title: ex.title, version: ex.version || 1, cat: ex.cat || cat }, cat: cat });
      }
      if (!ex && remixOpt !== 'yes' && remixOpt !== 'no') {
        return sendJSON(res, 400, { ok: false, error: '发布前请先选择「是否允许他人改编这个作品」', needRemix: true });
      }
      if (remixOpt === 'yes' || remixOpt === 'no') { /* 更新时也可以改 */ }
      const fromRaw = (body.from && typeof body.from === 'object') ? body.from : null;
      const fromTitle = fromRaw ? String(fromRaw.title || '').slice(0, 40) : '';
      const fromAuthor = fromRaw ? String(fromRaw.author || '').slice(0, 20) : '';
      const fromId = fromRaw ? String(fromRaw.id || '').slice(0, 20) : '';
      if (ex) {
        ex.code = code; ex.time = nowIso; ex.desc = desc2; ex.sub = sub; ex.version = version; ex.updatedAt = nowIso;
        if (body.flow !== undefined) ex.flow = String(body.flow || '').slice(0, 4000);
        if (cover) ex.cover = cover;
        if (remixOpt === 'yes' || remixOpt === 'no') ex.remix = remixOpt;
        if (fromId) { ex.fromId = fromId; ex.fromTitle = fromTitle; ex.fromAuthor = fromAuthor; }
        pubInfo = { id: ex.id, cat: ex.cat || cat, sub: ex.sub || sub, cover: ex.cover || '', updated: true, version: version, title: ex.title };
      } else {
        const id = nextId('c', comm);
        const rec = { id: id, sid: sid, title: title2, desc: desc2, cat: cat, sub: sub, cover: cover,
                      code: code, flow: String(body.flow || '').slice(0, 4000), time: nowIso, likes: [], favs: [], comments: [], version: version,
                      remix: remixOpt === 'no' ? 'no' : 'yes',
                      fromId: fromId, fromTitle: fromTitle, fromAuthor: fromAuthor };
        comm.push(rec);
        award(students, sid, '🌟作品上墙');
        pubInfo = { id: id, cat: cat, sub: sub, cover: cover, updated: false, version: version, title: title2 };
      }
      saveCommunity(comm);
    }
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, version: version, published: pubInfo, cat: pubInfo ? pubInfo.cat : '' });
  }

  /* 重命名个人空间版本 */
  if (pathname === '/api/stu/space/rename' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const us = loadUSpace(); const list = us[sid] || [];
    const it = list.find(x => x.version === Number(body.version));
    if (!it) return sendJSON(res, 404, { ok: false, error: '没有这个版本' });
    it.title = String(body.title || '').trim().slice(0, 30);
    saveUSpace(us);
    return sendJSON(res, 200, { ok: true });
  }

  /* 把个人空间某版本分享到小组空间 */
  if (pathname === '/api/stu/space/to-group' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const groups = loadGroups(); const mg = myGroup(groups, sid);
    if (!mg) return sendJSON(res, 400, { ok: false, error: '你还没有小组' });
    const us = loadUSpace(); const list = us[sid] || [];
    const it = list.find(x => x.version === Number(body.version));
    if (!it) return sendJSON(res, 404, { ok: false, error: '没有这个版本' });
    const gs = loadGSpace();
    gs[mg.id] = gs[mg.id] || [];
    const gv = gs[mg.id].length ? gs[mg.id][gs[mg.id].length - 1].version + 1 : 1;
    gs[mg.id].push({ version: gv, from: sid, type: it.type, title: it.title, idea: it.idea, rules: it.rules, code: it.code, time: new Date().toISOString() });
    while (gs[mg.id].length > 200) gs[mg.id].shift();
    saveGSpace(gs);
    return sendJSON(res, 200, { ok: true, groupVersion: gv });
  }

  /* ================= 小组空间 ================= */

  if (pathname === '/api/stu/gspace' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const groups = loadGroups(); const mg = myGroup(groups, sid);
    if (!mg) return sendJSON(res, 200, { ok: true, group: null, programs: [] });
    const students = loadStudents();
    const list = (loadGSpace()[mg.id]) || [];
    var _mids = (mg.members || []).slice();
    if (mg.leader && _mids.indexOf(mg.leader) > 0) { _mids.splice(_mids.indexOf(mg.leader), 1); _mids.unshift(mg.leader); }
    return sendJSON(res, 200, { ok: true,
      group: { id: mg.id, name: mg.name, no: groupNo(groups, mg), label: groupLabel(groups, mg), leader: mg.leader, credits: mg.credits || 0,
        members: _mids.map(id => { const x = students[id]; return x ? { id: x.id, name: x.name, nick: x.nick || x.name, avatar: x.avatar || '🙂', isLeader: mg.leader === id } : null; }).filter(Boolean) },
      programs: list.map(it => Object.assign({}, it, { fromName: (students[it.from] ? (students[it.from].nick || students[it.from].name) : '同学') })) });
  }

  /* ================= 对话式创意引导（v3.0） ================= */

  /* 我的会话列表 */
  if (pathname === '/api/stu/chats' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const idx = loadChatsIndex().filter(c => c.sid === sid);
    idx.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    return sendJSON(res, 200, { ok: true, chats: idx.map(c => ({ id: c.id, title: c.title, updated: c.updated, rounds: c.rounds || 0 })) });
  }

  /* 新建会话 */
  if (pathname === '/api/stu/chats/new' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const st = loadStudents()[sid]; if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const id = newChatId();
    const now = new Date().toISOString();
    const chat = { id: id, sid: sid, title: '新对话', created: now, messages: [], flow: '', code: '' };
    if (!saveChat(chat)) return sendJSON(res, 500, { ok: false, error: '保存失败' });
    const idx = loadChatsIndex();
    idx.push({ id: id, sid: sid, title: '新对话', created: now, updated: now, rounds: 0 });
    saveChatsIndex(idx);
    return sendJSON(res, 200, { ok: true, chatId: id });
  }

  /* 拉取会话内容 */
  if (pathname === '/api/stu/chats/messages' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const chat = loadChat(String(u.searchParams.get('chatId') || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    let _tk = null; if (chat.taskId) { try { _tk = loadTasks().find(x => x.id === chat.taskId) || null; } catch (e) {} }
    return sendJSON(res, 200, { ok: true, prediction: chat.prediction || "", title: chat.title, messages: chat.messages, flow: chat.flow || '', code: chat.code || '',
      hints: Number(chat.hints) || 0,
      taskType: _tk ? (_tk.type === 'group' ? 'group' : 'personal') : '', taskTitle: _tk ? _tk.title : '' });
  }

  /* 重命名会话 */
  if (pathname === '/api/stu/chats/rename' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    const t = String(body.title || '').trim().slice(0, 20);
    if (!t) return sendJSON(res, 400, { ok: false, error: '标题不能为空' });
    chat.title = t; saveChat(chat);
    const idx = loadChatsIndex(); const it = idx.find(c => c.id === chat.id); if (it) { it.title = t; saveChatsIndex(idx); }
    return sendJSON(res, 200, { ok: true });
  }

  /* 删除会话 */
  if (pathname === '/api/stu/chats/del' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    delChatFile(chat.id);
    saveChatsIndex(loadChatsIndex().filter(c => c.id !== chat.id));
    return sendJSON(res, 200, { ok: true });
  }

  /* 发消息（多轮对话，带轮数限制） */
  if (pathname === '/api/stu/chat' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const text = String(body.text || '').trim();
    if (!text) return sendJSON(res, 400, { ok: false, error: '先说点什么吧' });
    if (text.length > 500) return sendJSON(res, 400, { ok: false, error: '一次最多说 500 字哦' });
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (isMuted(st)) return sendJSON(res, 403, { ok: false, muted: true, error: MUTED_MSG });
    const _badChat = await badTextHit(text);
    if (_badChat) logSensitive(sid, 'AI 对话', text, _badChat);
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    const today = new Date().toISOString().slice(0, 10);
    if (st.chatDay !== today) { st.chatDay = today; st.chatCount = 0; }
    const lim = chatDailyLimit();
    if (lim > 0 && (st.chatCount || 0) >= lim) {
      return sendJSON(res, 429, { ok: false, error: '今天的对话次数用完啦，明天再来吧', left: 0 });
    }
    const _rl = chatRoundLimit();
    const _effRl = effRoundLimit(st);
    if (_rl > 0 && (Number(st.rounds) || 0) >= _effRl) {
      return sendJSON(res, 429, { ok: false, error: '你的对话轮数用完啦（已用 ' + (Number(st.rounds) || 0) + ' 轮）。可以点「申请加轮数」，老师同意后就能继续聊。', roundLimit: true, used: Number(st.rounds) || 0, limit: _effRl });
    }
    const apiKey = effectiveKey();
    if (!apiKey) return sendJSON(res, 400, { ok: false, error: 'AI 还没配置好，请告诉老师' });
    const _chatCost = costOf('chatCost');
    if (!chargeCheck(st, _chatCost, res)) return;
    const guideTask = currentGuideTask(sid);
    if (!chat.taskId && guideTask) chat.taskId = guideTask.id;
    chat.messages.push({ role: 'user', text: text, ts: new Date().toISOString() });
    const recent = chat.messages.slice(-20);
    const msgs = [{ role: 'system', content: buildChatSystemPrompt(st, guideTask) }]
      .concat(recent.map(m => ({ role: m.role, content: m.text })));
    try {
      const r = await callArkMessages({ apiKey: apiKey, model: effectiveModel(), base: effectiveBase(), messages: msgs, timeoutMs: 90000, maxTokens: 2048 });
      const reply = String(r.reply || '').trim().slice(0, 1500);
      chat.messages.push({ role: 'assistant', text: reply, ts: new Date().toISOString() });
      if (chat.messages.filter(m => m.role === 'user').length === 1) chat.title = text.slice(0, 16);
      chat.rounds = (Number(chat.rounds) || 0) + 1;
      saveChat(chat);
      st.rounds = (Number(st.rounds) || 0) + 1;
      st.chatCount = (st.chatCount || 0) + 1;
      chargeSettle(st, _chatCost, '对话提问');
      const mon = new Date().toISOString().slice(0, 7);
      if (st.chatMonth !== mon) { st.chatMonth = mon; st.chatMonthCount = 0; }
      st.chatMonthCount = (st.chatMonthCount || 0) + 1;
      saveStudents(students);
      const idx = loadChatsIndex(); const it = idx.find(c => c.id === chat.id);
      if (it) { it.title = chat.title; it.updated = new Date().toISOString(); it.rounds = (it.rounds || 0) + 1; saveChatsIndex(idx); }
      return sendJSON(res, 200, { ok: true, reply: reply, left: lim > 0 ? Math.max(0, lim - st.chatCount) : -1, balance: fmtBal(st),
        rounds: { used: Number(st.rounds) || 0, limit: _effRl } });
    } catch (e) {
      chat.messages.pop();
      return sendJSON(res, 502, { ok: false, error: e.message || 'AI 暂时没回应，稍后再试' });
    }
  }

  /* 求助：扣 hintCost 积分，AI 给一条不直接给答案的提示 */
  if (pathname === '/api/stu/chat/hint' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const apiKey = effectiveKey(); if (!apiKey) return sendJSON(res, 400, { ok: false, error: 'AI 还没配置好，请告诉老师' });
    const _hintCost = costOf('hintCost');
    if (!chargeCheck(st, _hintCost, res)) return;
    const guideTask = currentGuideTask(sid);
    const sys = '你是一名小学信息科技老师。学生正在设计一个掌控板作品，卡住了来求助。\n'
      + '【怎么给提示】只给 1 条具体、马上能做的小提示（20~50 字，小学生能懂）：告诉他下一步可以想什么或做什么，不要直接给出完整做法，更不要写代码。\n'
      + '用「可以试试：」开头。\n'
      + '如果学生已经说得比较完整了，就提示他去点「整理流程」按钮。\n'
      + '这次提示要给 2~3 个「接下来可以做什么」的选项（不是注意事项），按【选项｜单选】A=…；B=…；C=… 的格式单独写在最后一行。\n\n'
      + '【当前对话】\n' + convoText(chat.messages.slice(-10), 2500) + '\n\n' + buildChatSystemPrompt(st, guideTask, null, true);
    try {
      const r = await callArkMessages({ apiKey: apiKey, model: effectiveModel(), base: effectiveBase(),
        messages: [{ role: 'system', content: sys }, { role: 'user', content: '我不会了，给我一点提示吧。' }], timeoutMs: 60000, maxTokens: 600 });
      const hint = String(r.reply || '').trim().slice(0, 500);
      chat.messages.push({ role: 'assistant', text: hint, ts: new Date().toISOString(), kind: 'hint' });
      chat.hints = (Number(chat.hints) || 0) + 1;
      saveChat(chat);
      chargeSettle(st, _hintCost, '求助提示');
      st.hintCount = (Number(st.hintCount) || 0) + 1;
      saveStudents(students);
      return sendJSON(res, 200, { ok: true, hint: hint, hints: chat.hints, balance: fmtBal(st), cost: _hintCost });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '提示没拿到，稍后再试' }); }
  }

  /* 生成系统运行流程（基于整段对话） */
  if (pathname === '/api/stu/chat/genflow' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    if (!chat.messages.length) return sendJSON(res, 400, { ok: false, error: '先和老师聊聊你的创意吧' });
    const apiKey = effectiveKey(); if (!apiKey) return sendJSON(res, 400, { ok: false, error: 'AI 还没配置好，请告诉老师' });
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const _flowCost = costOf('flowCost');
    if (!chargeCheck(st, _flowCost, res)) return;
    const msgs = [
      { role: 'system', content: buildFlowSystemPrompt() },
      { role: 'user', content: '【对话记录】\n' + convoText(chat.messages, 6000) }
    ];
    try {
      const r = await callArkMessages({ apiKey: apiKey, model: effectiveModel(), base: effectiveBase(), messages: msgs, timeoutMs: 90000, maxTokens: 2048 });
      const flow = String(r.reply || '').trim();
      chat.flow = flow; saveChat(chat);
      chargeSettle(st, _flowCost, '生成流程' + (chat.title ? ' · ' + chat.title : '')); saveStudents(students);
      return sendJSON(res, 200, { ok: true, flow: flow, balance: fmtBal(st) });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '生成失败，稍后再试' }); }
  }

  /* 生成程序代码（基于对话 + 流程） */
  if (pathname === '/api/stu/chat/gencode' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    if (!chat.messages.length) return sendJSON(res, 400, { ok: false, error: '先和老师聊聊你的创意吧' });
    const apiKey = effectiveKey(); if (!apiKey) return sendJSON(res, 400, { ok: false, error: 'AI 还没配置好，请告诉老师' });
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (_isTest()) {
      const prediction=String(body.prediction||'').trim().slice(0,240);
      const flow=String(body.flow||'').trim().slice(0,4000);
      if(!prediction||!flow)return sendJSON(res,400,{ok:false,error:'先确认流程和验证方法。'});
      chat.prediction=prediction;
      chat.flow=flow;
    }
    const _codeCost = costOf('codeCost');
    if (!chargeCheck(st, _codeCost, res)) return;
    const userText = '【学生的创意对话记录】\n' + convoText(chat.messages, 5000)
      + (chat.flow ? '\n\n【系统运行流程】\n' + chat.flow : '')
      + '\n\n请根据以上创意生成完整 main.py。';
    const _gt = currentGuideTask(sid);
    let _extra = null;
    if (releaseTaskOf(_gt)) {
      const _cc = await getReleaseClasses(cleanSysCfg(_gt.sysCfg).url);
      _extra = buildReleaseExtra(_gt, _cc);
    }
    const msgs = [{ role: 'system', content: buildSystemPrompt(_extra) }, { role: 'user', content: userText }];
    try {
      const r = await callArkMessages({ apiKey: apiKey, model: effectiveModel(), base: effectiveBase(), messages: msgs, timeoutMs: 120000 });
      const reply = String(r.reply || '');
      const code = extractCode(reply);
      if (!code) return sendJSON(res, 502, { ok: false, error: 'AI 没有给出代码，请再点一次试试' });
      chat.code = code; saveChat(chat);
      chargeSettle(st, _codeCost, '生成代码' + (chat.title ? ' · ' + chat.title : '')); saveStudents(students);
      return sendJSON(res, 200, { ok: true, reply: reply, code: code, balance: fmtBal(st) });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '生成失败，稍后再试' }); }
  }

  /* 调整代码：学生说想改哪里，AI 基于当前代码修改（每次扣 adjustCost 积分） */
  if (pathname === '/api/stu/chat/adjust' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 128 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    if (!chat.code) return sendJSON(res, 400, { ok: false, error: '还没有代码可以调整，先生成代码吧' });
    const instruction = String(body.instruction || '').trim().slice(0, 300);
    if (!instruction) return sendJSON(res, 400, { ok: false, error: '先说说想改哪里吧' });
    const apiKey = effectiveKey(); if (!apiKey) return sendJSON(res, 400, { ok: false, error: 'AI 还没配置好，请告诉老师' });
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const _adjCost = costOf('adjustCost');
    if (!chargeCheck(st, _adjCost, res)) return;
    const _gt = currentGuideTask(sid);
    let _extra = null;
    if (releaseTaskOf(_gt)) {
      const _cc = await getReleaseClasses(cleanSysCfg(_gt.sysCfg).url);
      _extra = buildReleaseExtra(_gt, _cc);
    }
    const msgs = [
      { role: 'system', content: buildSystemPrompt(_extra) },
      { role: 'user', content: '这是现在的 main.py 代码：\n```python\n' + chat.code + '\n```\n\n学生想调整：' + instruction + '\n\n请修改后输出完整的 main.py（保留顶部注释头，行数风格与原来一致），代码前用一句话说明改了什么。' }
    ];
    try {
      const r = await callArkMessages({ apiKey: apiKey, model: effectiveModel(), base: effectiveBase(), messages: msgs, timeoutMs: 120000 });
      const reply = String(r.reply || '');
      const code = extractCode(reply);
      if (!code) return sendJSON(res, 502, { ok: false, error: 'AI 没有给出代码，请换个说法再试' });
      chat.code = code; saveChat(chat);
      st.chatCount = (st.chatCount || 0) + 1;
      chargeSettle(st, _adjCost, '调整代码' + (chat.title ? ' · ' + chat.title : '')); saveStudents(students);
      return sendJSON(res, 200, { ok: true, code: code, reply: String(r.reply || '').slice(0, 500), balance: fmtBal(st) });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '调整失败，稍后再试' }); }
  }

  /* 保存当前流程/代码（前端编辑后同步） */
  if (pathname === '/api/stu/chat/savestate' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 128 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    if (body.flow !== undefined) chat.flow = String(body.flow || '').slice(0, 4000);
    if (body.code !== undefined) chat.code = String(body.code || '').slice(0, 20000);
    saveChat(chat);
    return sendJSON(res, 200, { ok: true });
  }

  /* 仿真联网代理（转发学生的网络请求，防浏览器跨域；仅 GET/POST，限 64KB） */
  if (pathname === '/api/sim/proxy' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const url = String(body.url || '').trim().slice(0, 500);
    if (!/^https?:\/\//i.test(url)) return sendJSON(res, 400, { ok: false, error: '只支持 http/https 地址' });
    const method = String(body.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    let dataOut = null;
    if (method === 'POST' && body.data !== undefined) {
      try { dataOut = typeof body.data === 'string' ? body.data : JSON.stringify(body.data); } catch (e) { dataOut = null; }
    }
    try {
      const u2 = new URL(url);
      const isHttps = u2.protocol !== 'http:';
      const lib = isHttps ? https : require('http');
      const opt = {
        hostname: u2.hostname, port: u2.port || (isHttps ? 443 : 80), path: u2.pathname + u2.search,
        method: method, timeout: 10000,
        headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (mPython-Sim)', 'Accept': '*/*' },
          dataOut ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(dataOut) } : {})
      };
      const result = await new Promise((resolve, reject) => {
        const rq = lib.request(opt, (resp) => {
          let data = '';
          resp.setEncoding('utf8');
          resp.on('data', (d) => { if (data.length < 65536) data += d; });
          resp.on('end', () => resolve({ status: resp.statusCode, text: data.slice(0, 65536) }));
        });
        rq.on('timeout', () => { rq.destroy(new Error('请求超时')); });
        rq.on('error', (err) => reject(err));
        if (dataOut) rq.write(dataOut);
        rq.end();
      });
      return sendJSON(res, 200, { ok: true, status: result.status, text: result.text });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: '联网请求失败：' + (e.message || '未知错误') }); }
  }

  /* 报错修复（免费）：把报错 + 当前代码交给 AI，只修坏的地方 */
  if (pathname === '/api/stu/chat/fix' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 128 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const chat = loadChat(String(body.chatId || ''));
    if (!chat || chat.sid !== sid) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    if (!chat.code) return sendJSON(res, 400, { ok: false, error: '还没有代码可以修，先生成代码' });
    const errText = String(body.error || '').trim().slice(0, 2000);
    if (!errText) return sendJSON(res, 400, { ok: false, error: '没看到报错内容' });
    const apiKey = effectiveKey(); if (!apiKey) return sendJSON(res, 400, { ok: false, error: 'AI 还没配置好，请告诉老师' });
    const _gt = currentGuideTask(sid);
    let _extra = null;
    if (releaseTaskOf(_gt)) { const _cc = await getReleaseClasses(cleanSysCfg(_gt.sysCfg).url); _extra = buildReleaseExtra(_gt, _cc); }
    const msgs = [
      { role: 'system', content: buildSystemPrompt(_extra) },
      { role: 'user', content: buildFixPrompt(errText, chat.code) }
    ];
    try {
      const r = await callArkMessages({ apiKey: apiKey, model: effectiveModel(), base: effectiveBase(), messages: msgs, timeoutMs: 120000 });
      const reply = String(r.reply || '');
      const code = extractCode(reply);
      if (!code) return sendJSON(res, 502, { ok: false, error: 'AI 没给出修好的代码，再试一次' });
      chat.code = code; chat.fixCount = (Number(chat.fixCount) || 0) + 1; saveChat(chat);
      const note = reply.replace(/```(?:python|py)?\s*\n[\s\S]*?```/, '').trim().slice(0, 600);
      return sendJSON(res, 200, { ok: true, code: code, note: note, free: true });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '修复失败，稍后再试' }); }
  }

  /* ================= 任务系统 ================= */

  /* 学生：任务列表 + 我的提交 */
  if (pathname === '/api/stu/tasks' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const mg = myGroup(loadGroups(), sid);
    const tasks = loadTasks().filter(t => !t.draft).map(t => {
      const isG = t.type === 'group';
      const key = isG ? (mg ? 'g:' + mg.id : '') : sid;
      const sub = (key && t.submissions) ? t.submissions[key] : null;
      return {
        id: t.id, title: t.title, desc: t.desc, deadline: t.deadline, deadlineAt: t.deadlineAt || '', created: t.created,
        must: !!t.must, released: !!t.released,
        type: isG ? 'group' : 'personal', groupName: (isG && mg) ? mg.name : '', needGroup: isG && !mg,
        my: sub ? {
          version: sub.version, time: sub.time, by: sub.byName || '',
          level: sub.level || '', comment: sub.comment || ''
        } : null
      };
    });
    tasks.sort((a, b) => String(b.created).localeCompare(String(a.created)));
    /* 当前强制任务：必做 + 未结束 + 未到截止时间 + 该生未提交 */
    let force = null;
    const all = loadTasks();
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      if (t.draft) continue;
      if (!taskMustOn(t)) continue;
      if (taskDone(t, sid, mg ? mg.id : '')) continue;
      force = { id: t.id, title: t.title, desc: t.desc, deadlineAt: t.deadlineAt || '', type: t.type === 'group' ? 'group' : 'personal' };
      break;
    }
    return sendJSON(res, 200, { ok: true, tasks: tasks, force: force });
  }

  /* 学生：提交任务（从个人空间选一个版本） */
  if (pathname === '/api/stu/tasks/submit' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 256 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const tasks = loadTasks();
    const t = tasks.find(x => x.id === String(body.taskId || ''));
    if (!t) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    const us = loadUSpace(); const list = us[sid] || [];
    const it = list.find(x => x.version === Number(body.version));
    if (!it) return sendJSON(res, 404, { ok: false, error: '个人空间里没这个版本，先去编程页生成' });
    t.submissions = t.submissions || {};
    let key = sid; const meta = {};
    if (t.type === 'group') {
      const mg = myGroup(loadGroups(), sid);
      if (!mg) return sendJSON(res, 400, { ok: false, error: '这是小组任务，你还没加入小组，先到「课堂分组」里加入' });
      key = 'g:' + mg.id;
      meta.gid = mg.id; meta.gname = mg.name || ''; meta.members = (mg.members || []).slice();
    }
    const _students = loadStudents(); const _st = _students[sid];
    const _ch = body.chatId ? loadChat(String(body.chatId)) : null;
    const _mine = (_ch && _ch.sid === sid) ? _ch : null;
    t.submissions[key] = { version: it.version, title: it.title || (it.idea || '').slice(0, 30), code: it.code, time: new Date().toISOString(),
      level: '', comment: '', aiDone: false,
      submitter: sid, byName: _st ? (_st.nick || _st.name) : sid,
      flow: _mine ? (_mine.flow || '') : '',
      hints: _mine ? (Number(_mine.hints) || 0) : null,
      chatId: _mine ? _mine.id : '' };
    Object.assign(t.submissions[key], meta);
    saveTasks(tasks);
    return sendJSON(res, 200, { ok: true, group: key !== sid });
  }

  /* 管理：布置任务 */
  if (pathname === '/api/admin/tasks' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const title = String(body.title || '').trim().slice(0, 40);
    if (!title) return sendJSON(res, 400, { ok: false, error: '任务标题必填' });
    const tasks = loadTasks();
    const id = nextId('t', tasks);
    tasks.push({ id: id, title: title, desc: String(body.desc || '').trim().slice(0, 1200),
                 deadline: String(body.deadline || '').trim().slice(0, 20),
                 deadlineAt: String(body.deadlineAt || '').trim().slice(0, 24),
                 type: body.type === 'group' ? 'group' : 'personal', must: !!body.must,
                 draft: !!body.draft, pushed: body.draft ? 0 : Date.now(),
                 created: new Date().toISOString(), submissions: {},
                 sys: body.sys === 'release' ? 'release' : '',
                 sysCfg: body.sys === 'release' ? cleanSysCfg(body.sysCfg) : null });
    saveTasks(tasks);
    return sendJSON(res, 200, { ok: true, id: id });
  }

  /* 管理：任务列表 + 提交明细 */
  if (pathname === '/api/admin/tasks' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const allGroups = loadGroups();
    const tasks = loadTasks().map(t => ({
      id: t.id, title: t.title, desc: t.desc, deadline: t.deadline, deadlineAt: t.deadlineAt || '', created: t.created,
      type: t.type === 'group' ? 'group' : 'personal', must: !!t.must, released: !!t.released,
      draft: !!t.draft, pushed: t.pushed || 0,
      sys: t.sys || '', sysCfg: t.sysCfg || null,
      submissions: Object.keys(t.submissions || {}).map(sid => {
        const sub = t.submissions[sid]; const st = students[sid];
        let nm = st ? (st.nick || st.name) : sid, cl = st ? st.cls : '';
        if (sid.indexOf('g:') === 0) {
          const g = allGroups[sid.slice(2)];
          nm = '小组：' + (sub.gname || (g && g.name) || sid.slice(2)) + (sub.byName ? '（' + sub.byName + ' 提交）' : '');
          cl = (sub.members || (g && g.members) || []).map(id => students[id] ? students[id].name : '').filter(Boolean).join('、').slice(0, 60);
        }
        return { sid: sid, name: nm, cls: cl,
                 version: sub.version, title: sub.title, time: sub.time,
                 level: sub.level || '', comment: sub.comment || '', evaluated: !!sub.aiDone,
                 score: (sub.score === undefined ? null : sub.score), hints: (sub.hints === undefined ? null : sub.hints),
                 flow: sub.flow || '', parts: sub.parts || null, manual: !!sub.manual };
      })
    }));
    tasks.sort((a, b) => String(b.created).localeCompare(String(a.created)));
    return sendJSON(res, 200, { ok: true, tasks: tasks, totalStudents: Object.keys(students).length });
  }

  /* 管理：把任务库里的任务推送到学生端（可同时附带一条消息） */
  if (pathname === '/api/admin/tasks/push' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const tasks = loadTasks(); const t = tasks.find(x => x.id === String(body.id || ''));
    if (!t) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    t.draft = false; t.pushed = Date.now();
    if (body.must !== undefined) t.must = !!body.must;
    if (body.deadlineAt !== undefined) t.deadlineAt = String(body.deadlineAt || '').slice(0, 24);
    if (body.deadline !== undefined) t.deadline = String(body.deadline || '').slice(0, 20);
    if (body.type) t.type = body.type === 'group' ? 'group' : 'personal';
    saveTasks(tasks);
    let msgId2 = '';
    if (body.withMsg) {
      const scope = ['class', 'group', 'person'].indexOf(String(body.scope || '')) >= 0 ? String(body.scope) : 'class';
      const students = loadStudents();
      const m = { id: msgId(), from: '', fromName: '老师', scope: scope, target: String(body.target || ''),
        text: String(body.text || ('📌 新任务：' + t.title)).slice(0, 800), level: body.level === 'strong' ? 'strong' : 'normal',
        time: new Date().toISOString(), read: {},
        task: { id: t.id, title: t.title, desc: t.desc, type: t.type, must: !!t.must, deadline: t.deadline || '', deadlineAt: t.deadlineAt || '' } };
      if (scope === 'class') m.targetName = m.target + '班';
      else if (scope === 'group') { const g = loadGroups()[m.target]; if (g) { m.members = (g.members || []).slice(); m.targetName = g.name || ''; } }
      else { const st = students[m.target]; m.targetName = st ? (st.cls + ' · ' + st.name) : ''; }
      const msgs = loadMsgs(); msgs.push(m); if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000); saveMsgs(msgs);
      msgId2 = m.id;
    }
    return sendJSON(res, 200, { ok: true, id: t.id, msgId: msgId2 });
  }

  /* 管理：我发出去的消息（按班级/小组/个人分类，含已读/未读） */
  if (pathname === '/api/admin/msgs' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const scope = String(u.searchParams.get('scope') || '');
    const students = loadStudents();
    const groups = loadGroups();
    const list = loadMsgs().filter(m => !scope || m.scope === scope).map(m => {
      let total = 0, tn = m.targetName || '';
      if (m.scope === 'class') { total = Object.keys(students).filter(k => students[k].cls === m.target && !students[k].teacher).length; tn = m.target + '班'; }
      else if (m.scope === 'group') { total = (m.members || []).length; tn = m.targetName || (groups[m.target] && groups[m.target].name) || '小组'; }
      else { total = 1; const st = students[m.target]; tn = st ? (st.cls + ' · ' + (st.nick || st.name)) : m.target; }
      const readN = Object.keys(m.read || {}).length;
      return { id: m.id, scope: m.scope, target: m.target, targetName: tn, text: m.text, level: m.level || 'normal',
               time: m.time, total: total, read: Math.min(readN, total), task: m.task || null };
    }).reverse();
    return sendJSON(res, 200, { ok: true, list: list.slice(0, 200) });
  }
  if (pathname === '/api/admin/msgs/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const msgs = loadMsgs(); const n0 = msgs.length;
    const left = msgs.filter(m => m.id !== String(body.id || ''));
    if (left.length === n0) return sendJSON(res, 404, { ok: false, error: '消息不存在' });
    saveMsgs(left);
    return sendJSON(res, 200, { ok: true });
  }

  /* 管理：AI 整理任务要求（用文字模型把老师的原话改成学生看得懂的表述） */
  if (pathname === '/api/admin/tasks/polish' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) return sendJSON(res, 400, { ok: false, error: '先把任务要求的草稿写进去，再点 AI 整理' });
    if (!effectiveKey()) return sendJSON(res, 400, { ok: false, error: '还没配置文字模型 Key，先去「模型配置 → 文字模型」填好' });
    const prompt = [
      '你是小学信息科技老师，请把下面这段「掌控板编程任务要求」的大人式草稿，改写成六年级小学生能直接看懂的课堂任务说明。',
      '【要求】',
      '1. 老师写到的要求一个都不能丢，也不要编造老师没说的新要求；',
      '2. 分成 2~4 条，每条一句短句，用「1. 」「2. 」开头；',
      '3. 用词简单、口语化，12 岁孩子一听就明白；',
      '4. 总字数不超过 220 字；',
      '5. 只输出整理后的正文，不要标题、不要解释、不要代码块。',
      '',
      '【老师草稿】',
      text
    ].join('\n');
    try {
      const r = await callArk({ apiKey: effectiveKey(), model: effectiveModel(), base: effectiveBase(), prompt: prompt, timeoutMs: 90000 });
      const out = String(r.reply || '').trim().slice(0, 1200);
      if (!out) return sendJSON(res, 502, { ok: false, error: 'AI 没返回内容，再点一次' });
      return sendJSON(res, 200, { ok: true, text: out });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || 'AI 整理失败，稍后再试' }); }
  }

  /* 管理：改任务（含放学系统配置） */
  if (pathname === '/api/admin/tasks/update' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const tasks = loadTasks();
    const t = tasks.find(x => x.id === String(body.id || ''));
    if (!t) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    if (body.title !== undefined) t.title = String(body.title || '').trim().slice(0, 40) || t.title;
    if (body.desc !== undefined) t.desc = String(body.desc || '').trim().slice(0, 1200);
    if (body.deadline !== undefined) t.deadline = String(body.deadline || '').trim().slice(0, 20);
    if (body.deadlineAt !== undefined) t.deadlineAt = String(body.deadlineAt || '').trim().slice(0, 24);
    if (body.type !== undefined) t.type = body.type === 'group' ? 'group' : 'personal';
    if (body.must !== undefined) t.must = !!body.must;
    if (body.sys !== undefined) t.sys = body.sys === 'release' ? 'release' : '';
    if (body.sysCfg !== undefined) t.sysCfg = cleanSysCfg(body.sysCfg);
    saveTasks(tasks);
    return sendJSON(res, 200, { ok: true });
  }

  /* 管理：删任务 */
  if (pathname === '/api/admin/tasks/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const tasks = loadTasks();
    const i = tasks.findIndex(x => x.id === String(body.id || ''));
    if (i < 0) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    tasks.splice(i, 1); saveTasks(tasks);
    return sendJSON(res, 200, { ok: true });
  }

  /* 管理：批量 AI 批改某任务全部提交（逐条调用，老师口吻，不暴露 AI） */
  /* 管理：读取放学系统在线行政班名单（配任务时用） */
  if (pathname === '/api/admin/release/classes' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const _u = cleanSysCfg({ url: String(u.searchParams.get('url') || '') }).url;
    const _r = await getReleaseClasses(_u);
    return sendJSON(res, 200, { ok: true, url: _r.base, list: _r.list || [], err: _r.err || '' });
  }

  if (pathname === '/api/admin/tasks/evaluate' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const tasks = loadTasks();
    const t = tasks.find(x => x.id === String(body.taskId || ''));
    if (!t) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    if (!effectiveKey()) return sendJSON(res, 400, { ok: false, error: '还没配置模型 Key' });
    const students = loadStudents();
    const sids = Object.keys(t.submissions || {}).filter(sid => body.force || !t.submissions[sid].aiDone);
    if (!sids.length) return sendJSON(res, 200, { ok: true, evaluated: 0, msg: '没有需要评分的提交' });
    let done = 0, failed = 0;
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i]; const sub = t.submissions[sid];
      const st = students[sid];
      const parts = gradeParts(sub);
      const hintsTxt = (sub.hints === null || sub.hints === undefined) ? '没有记录（按 0.5 折算）' : (sub.hints + ' 次');
      const prompt = [
        '你是一位小学信息科技老师，正在给学生的掌控板 MicroPython 作品打"细节分"。',
        '【任务】' + t.title + (t.desc ? '：' + t.desc : ''),
        '【学生的设计流程】' + (String(sub.flow || '').replace(/\s+/g, ' ').slice(0, 600) || '（没有写流程）'),
        '【学生程序】',
        '```python', String(sub.code || '').slice(0, 4000), '```',
        '【系统已测】完整度 ' + parts.complete + '、流程 ' + parts.flow + '、独立度 ' + parts.indep + '；求助次数 ' + hintsTxt + '。',
        '【你要评的：细节分，满分 ' + CONFIG.grade.wDetail + ' 分】看下面这些细节做到了几项，做得到的多、做得美，分就高；1 项都没有给 0~2 分。',
        '- 防误触：按键/触摸有"等松开再判断"或延时消抖，不会一按就连续触发；',
        '- 严谨逻辑：状态有变量记录、不会反复重复执行同一动作、有边界条件（如列表到头、阈值判断）；',
        '- 异常保护：网络/传感器读数有 try/except 或范围判断，出错不会死机；',
        '- 体验细节：OLED 有清楚的状态提示、灯光/声音反馈不刺眼不吵闹、注释或命名清楚。',
        '【输出格式，严格照做】',
        '第一行：细节分：数字（0 到 ' + CONFIG.grade.wDetail + '，可以是整数或 0.5 档）',
        '第二行：评语：60~100 字，先说 1 个做得好的具体点，再说 1 个可以更好的具体建议，语气温暖鼓励，像老师面对面讲，不要出现「AI」「人工智能」「模型」这些词。',
        '不要输出别的任何内容。'
      ].join('\n');
      try {
        const r = await callArk({ apiKey: effectiveKey(), model: effectiveModel(), base: effectiveBase(), prompt: prompt, timeoutMs: 90000 });
        const txt = String(r.reply || '').trim();
        const dm = /细节分\s*[:：]\s*(\d+(?:\.\d+)?)/.exec(txt);
        const cm = /评语\s*[:：]\s*([\s\S]+)/.exec(txt);
        let detail = dm ? Number(dm[1]) : Math.round(CONFIG.grade.wDetail * 0.5);
        if (!isFinite(detail)) detail = Math.round(CONFIG.grade.wDetail * 0.5);
        detail = Math.max(0, Math.min(CONFIG.grade.wDetail, detail));
        const comment = (cm ? cm[1] : txt).replace(/\s+/g, ' ').trim().slice(0, 300);
        parts.detail = detail;
        sub.score = Math.round((parts.complete + parts.flow + parts.indep + parts.detail) * 10) / 10;
        sub.parts = parts;
        sub.comment = comment;
        sub.level = levelOf(sub.score, parts.hints);
        sub.aiDone = true;
        done++;
        if (sub.level === 'S') {
          if (st) award(students, sid, '⭐S级作品');
          else if (sid.indexOf('g:') === 0) (sub.members || []).forEach(m => { if (students[m]) award(students, m, '⭐S级作品'); });
        }
      } catch (e) {
        failed++;
      }
      saveTasks(tasks);
    }
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, evaluated: done, failed: failed, total: sids.length });
  }

  /* 管理：老师手动改等级 / 评语 */
  if (pathname === '/api/admin/tasks/grade' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const tasks = loadTasks();
    const t = tasks.find(x => x.id === String(body.taskId || ''));
    if (!t) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    const sub = t.submissions && t.submissions[String(body.sid || '')];
    if (!sub) return sendJSON(res, 404, { ok: false, error: '没找到这份提交' });
    if (body.level !== undefined) {
      const lv = String(body.level || '').toUpperCase();
      if (['S', 'A', 'B', 'C', ''].indexOf(lv) < 0) return sendJSON(res, 400, { ok: false, error: '等级只能是 S/A/B/C' });
      sub.level = lv;
    }
    if (body.comment !== undefined) sub.comment = String(body.comment || '').slice(0, 300);
    sub.manual = true;
    saveTasks(tasks);
    return sendJSON(res, 200, { ok: true });
  }

  /* ============ 对话轮数申请 ============ */
  if (pathname === '/api/stu/round/request' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const reqs = loadRoundReqs();
    const pend = reqs.find(r => r.sid === sid && r.status === 'pending');
    if (pend) return sendJSON(res, 200, { ok: true, pending: true, id: pend.id, message: '已经申请过啦，等老师同意' });
    const it = { id: nextId('rr', reqs), sid: sid, name: st.name || '', cls: st.cls || '', chatId: String(body.chatId || ''),
      reason: String(body.reason || '').trim().slice(0, 120), time: new Date().toISOString(), status: 'pending', granted: 0 };
    reqs.push(it); saveRoundReqs(reqs);
    try {
      pushInbox({ type: 'round', sid: sid, name: st.name || '', cls: st.cls || '', refId: it.id,
        text: (it.reason ? ('理由：' + it.reason) : '申请解除对话轮数限制') });
    } catch (e) {}
    return sendJSON(res, 200, { ok: true, pending: true, id: it.id, message: '已告诉老师，等老师同意' });
  }

  if (pathname === '/api/admin/round/requests' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const reqs = loadRoundReqs().map(function (r) {
      const st = students[r.sid] || {};
      return Object.assign({}, r, { credits: st.credits || 0, rounds: st.rounds || 0, bonusRounds: st.bonusRounds || 0 });
    }).reverse();
    return sendJSON(res, 200, { ok: true, requests: reqs, limit: chatRoundLimit() });
  }

  if ((pathname === '/api/admin/round/approve' || pathname === '/api/admin/round/reject') && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const reqs = loadRoundReqs();
    const r = reqs.find(x => x.id === String(body.id || ''));
    if (!r) return sendJSON(res, 404, { ok: false, error: '没有这条申请' });
    if (r.status !== 'pending') return sendJSON(res, 400, { ok: false, error: '这条申请已经处理过了' });
    r.doneTime = new Date().toISOString();
    if (pathname === '/api/admin/round/approve') {
      const n = (body.rounds === undefined || body.rounds === '' || body.rounds === null) ? 20 : Math.max(1, Math.floor(Number(body.rounds) || 20));
      const students = loadStudents(); const st = students[r.sid];
      if (!st) return sendJSON(res, 404, { ok: false, error: '学生不存在' });
      st.bonusRounds = (Number(st.bonusRounds) || 0) + n;
      r.status = 'ok'; r.granted = n;
      saveStudents(students);
    } else { r.status = 'no'; r.granted = 0; }
    saveRoundReqs(reqs);
    return sendJSON(res, 200, { ok: true, status: r.status, granted: r.granted || 0 });
  }


  /* ================= v4.4 新接口 ================= */

  /* 学生：AI 生图权限（决定界面显示哪些按钮） */
  if (pathname === '/api/stu/aicaps' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const st = loadStudents()[sid]; if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    return sendJSON(res, 200, { ok: true, cards: cardList(st), caps: {
      avatar: aiImgCap(st, 'avatar'), cover: aiImgCap(st, 'cover'), pattern: aiImgCap(st, 'pattern'), work: aiImgCap(st, 'cover') } });
  }

  /* 学生：AI 生成头像（固定卡通风格，1:1） */
  if (pathname === '/api/stu/avatar/gen' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (!aiImgCap(st, 'avatar')) return sendJSON(res, 403, { ok: false, error: '你的「AI 头像生成卡」用完了，找老师领卡', noCap: true });
    const things = ['小熊猫','小狐狸','小兔子','小老虎','小鲸鱼','小企鹅','小恐龙','小熊','小松鼠','小海豚','小狮子','小柴犬'];
    const colors = ['天蓝','薄荷绿','暖橙','淡紫','浅粉','柠檬黄'];
    const thing = things[Math.floor(Math.random() * things.length)];
    const col = colors[Math.floor(Math.random() * colors.length)];
    const prompt = '一个圆圆的儿童卡通头像：一只可爱的' + thing + '，' + col + '纯色背景，扁平插画风，粗线条，大眼睛，表情友善开心，正面半身，主体居中饱满，正方形 1:1 构图，干净简洁，不要出现任何文字、字母、水印。';
    try {
      const url = await genWorkCover('', '', { rawPrompt: prompt });
      st.avatar = url; useCard(st, 'avatar'); saveStudents(students);
      return sendJSON(res, 200, { ok: true, avatar: url, cards: cardList(st) });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '头像生成失败，稍后再试' }); }
  }

  /* 学生：AI 生成工作台花纹背景 */
  if (pathname === '/api/stu/pattern/gen' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (!aiImgCap(st, 'pattern')) return sendJSON(res, 403, { ok: false, error: '你的「AI 个性化工作台卡（花纹卡）」用完了，找老师领卡', noCap: true });
    const prompt = '一张用于小学生编程学习页面的装饰背景图：浅色柔和渐变底，上面是圆润的几何图形和植物小图案做成的平铺花纹，颜色清爽明亮、不刺眼，整体宽屏 16:9 构图，画面中间留白多一些，不要出现任何文字、字母、人物、水印。';
    try {
      const url = await genWorkCover('', '', { rawPrompt: prompt });
      useCard(st, 'pattern'); saveStudents(students);
      return sendJSON(res, 200, { ok: true, bg: url, cards: cardList(st) });
    } catch (e) { return sendJSON(res, 502, { ok: false, error: e.message || '背景生成失败，稍后再试' }); }
  }

  /* 学生：保存工作台外观偏好（背景色 / 背景图） */
  if (pathname === '/api/stu/me/pref' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[sid];
    if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    st.pref = st.pref || {};
    if (body.bg !== undefined) st.pref.bg = String(body.bg || '').slice(0, 40);
    if (body.bgImg !== undefined) {
      const v = String(body.bgImg || '').trim();
      st.pref.bgImg = /^\/covers\/[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(v) ? v : '';
    }
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, pref: st.pref });
  }

  /* 学生：我的消息（老师发给我的） */
  if (pathname === '/api/stu/msgs' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const st = loadStudents()[sid]; if (!st) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    const _tasks = loadTasks(); const _mg = myGroup(loadGroups(), sid);
    let _pend = [];
    try { _pend = loadInbox().filter(x => (x.type === 'round' || x.type === 'borrow') && x.status === 'pending'); } catch (e) {}
    const list = loadMsgs().filter(m => msgTargets(st, m)).map(m => {
      let tk = m.task || null;
      if (tk) { const t2 = _tasks.find(x => x.id === tk.id); tk = Object.assign({}, tk, { done: t2 ? taskDone(t2, sid, _mg ? _mg.id : '') : false, online: !!t2 && !t2.draft }); }
      return { id: m.id, text: m.text, level: m.level || 'normal', time: m.time, fromName: m.fromName || '老师',
        scope: m.scope, kind: m.kind || '', gid: m.gid || '', task: tk, read: !!(m.read && m.read[sid]) };
    }).reverse();
    const unread = list.filter(x => !x.read).length;
    return sendJSON(res, 200, { ok: true, list: list.slice(0, 100), unread: unread });
  }
  if (pathname === '/api/stu/msgs/read' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const msgs = loadMsgs(); let n = 0;
    msgs.forEach(m => {
      if (body.all || m.id === String(body.id || '')) { m.read = m.read || {}; if (!m.read[sid]) { m.read[sid] = new Date().toISOString(); n++; } }
    });
    if (n) saveMsgs(msgs);
    return sendJSON(res, 200, { ok: true, marked: n });
  }

  /* 老师：给学生发消息（班级 / 小组 / 个人，强提醒 / 普通提醒） */
  if (pathname === '/api/admin/msg/send' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const scope = ['class', 'group', 'person'].indexOf(String(body.scope || '')) >= 0 ? String(body.scope) : 'class';
    const text = String(body.text || '').trim().slice(0, 500);
    if (!text) return sendJSON(res, 400, { ok: false, error: '消息内容不能为空' });
    const students = loadStudents();
    const msg = { id: msgId(), from: '', fromName: String(body.fromName || '老师').slice(0, 12), scope: scope, target: String(body.target || ''),
                  text: text, level: body.level === 'strong' ? 'strong' : 'normal', time: new Date().toISOString(), read: {} };
    if (body.taskId) {
      const tk = loadTasks().find(x => x.id === String(body.taskId));
      if (tk) {
        if (tk.draft) { const ts = loadTasks(); const t2 = ts.find(x => x.id === tk.id); if (t2) { t2.draft = false; t2.pushed = Date.now(); saveTasks(ts); } }
        msg.task = { id: tk.id, title: tk.title, desc: tk.desc, type: tk.type === 'group' ? 'group' : 'personal', must: !!tk.must, deadline: tk.deadline || '', deadlineAt: tk.deadlineAt || '' };
      }
    }
    let n = 0;
    if (scope === 'class') { if (!msg.target) return sendJSON(res, 400, { ok: false, error: '请选择班级' }); n = Object.keys(students).filter(k => students[k].cls === msg.target && !students[k].teacher).length; msg.targetName = msg.target + '班'; }
    else if (scope === 'group') {
      const g = loadGroups()[msg.target];
      if (!g) return sendJSON(res, 400, { ok: false, error: '没有这个小组' });
      msg.members = (g.members || []).slice(); msg.targetName = g.name || ''; n = msg.members.length;
    } else {
      if (!students[msg.target]) return sendJSON(res, 400, { ok: false, error: '没有这个学生' });
      const st1 = students[msg.target]; msg.targetName = st1.cls + ' · ' + st1.name;
      n = 1;
    }
    const msgs = loadMsgs(); msgs.push(msg);
    if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000);
    saveMsgs(msgs);
    return sendJSON(res, 200, { ok: true, id: msg.id, count: n });
  }

  /* 管理：任务提前结束（解除强制） */
  if (pathname === '/api/admin/tasks/release' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const tasks = loadTasks(); const t = tasks.find(x => x.id === String(body.id || ''));
    if (!t) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    t.released = !!body.released;
    saveTasks(tasks);
    return sendJSON(res, 200, { ok: true, released: !!t.released });
  }

  /* 管理：导出作业情况（CSV） */
  if (pathname === '/api/admin/tasks/export' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const t = loadTasks().find(x => x.id === String(u.searchParams.get('id') || ''));
    if (!t) return sendJSON(res, 404, { ok: false, error: '没有这个任务' });
    const students = loadStudents();
    const subs = t.submissions || {};
    const rows = [['班级', '姓名/小组', '是否提交', '作品版本', '作品名', '等级', '提交时间', '评语']];
    if (t.type === 'group') {
      const groups = loadGroups();
      Object.keys(groups).forEach(gid => {
        const g = groups[gid]; const sub = subs['g:' + gid];
        const nm = (g.members || []).map(id => students[id] ? students[id].name : '').filter(Boolean).join('、');
        rows.push([g.cls || '', g.name + '（' + nm + '）', sub ? '已提交' : '未提交', sub ? sub.version : '', sub ? (sub.title || '') : '', sub ? (sub.level || '') : '', sub ? sub.time : '', sub ? (sub.comment || '') : '']);
      });
    } else {
      Object.keys(students).forEach(id => {
        const st = students[id]; if (!st || st.teacher || st.guest) return;
        const sub = subs[id];
        rows.push([st.cls || '', st.name, sub ? '已提交' : '未提交', sub ? sub.version : '', sub ? (sub.title || '') : '', sub ? (sub.level || '') : '', sub ? sub.time : '', sub ? (sub.comment || '') : '']);
      });
    }
    const csv = '\ufeff' + rows.map(r => r.map(x => '"' + String(x == null ? '' : x).replace(/"/g, '""') + '"').join(',')).join('\r\n');
    const fn = encodeURIComponent((t.title || '任务') + '_作业情况.csv');
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': "attachment; filename*=UTF-8''" + fn });
    res.end(csv);
    return;
  }

  /* 管理：给社区作品评级（S/A/B/C），可手动干预 */
  if (pathname === '/api/admin/community/grade' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const comm = loadCommunity(); const c = comm.find(x => x.id === String(body.id || ''));
    if (!c) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    const g = String(body.grade || '').toUpperCase();
    if (['S', 'A', 'B', 'C', ''].indexOf(g) < 0) return sendJSON(res, 400, { ok: false, error: '评级只能是 S / A / B / C' });
    c.grade = g; c.gradeManual = true; c.gradeAt = new Date().toISOString();
    saveCommunity(comm);
    return sendJSON(res, 200, { ok: true, grade: g });
  }

  /* 管理：分组完成（锁定 + 推送「选组长」信息框） */
  if (pathname === '/api/admin/groups/complete' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const cls = String(body.cls || '').trim();
    if (!cls) return sendJSON(res, 400, { ok: false, error: '缺班级' });
    const s2 = loadSite2(); s2.groupMode = s2.groupMode || {};
    const gm = s2.groupMode[cls] || { open: false, max: 0, locked: false };
    gm.open = true; gm.locked = true;
    s2.groupMode[cls] = gm; saveSite2(s2);
    /* v4.7：组长只由老师指定，不再给学生推送「选组长」消息 */
    return sendJSON(res, 200, { ok: true, pushed: 0 });
  }

  /* 管理：拖动调整小组成员顺序 */
  if (pathname === '/api/admin/groups/reorder' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const groups = loadGroups(); const g = groups[String(body.gid || '')];
    if (!g) return sendJSON(res, 404, { ok: false, error: '没有这个组' });
    const arr = Array.isArray(body.members) ? body.members.map(String) : [];
    const ok = arr.length === (g.members || []).length && arr.every(id => g.members.indexOf(id) >= 0);
    if (!ok) return sendJSON(res, 400, { ok: false, error: '名单不一致，刷新后再试' });
    g.members = arr; saveGroups(groups);
    return sendJSON(res, 200, { ok: true });
  }

  /* 学生：小组选组长（本人必须是组员） */
  if (pathname === '/api/stu/group/leader' && req.method === 'POST') {
    return sendJSON(res, 403, { ok: false, error: '组长由老师指定，学生不能自己选' });
  }

  /* 管理：新建小组（空组，随后往里加未分组同学） */
  if (pathname === '/api/admin/groups/new' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const cls = String(body.cls || '').trim();
    if (!cls) return sendJSON(res, 400, { ok: false, error: '缺班级' });
    const groups = loadGroups();
    const gid = nextId('g', groups);
    const gno = nextFreeGroupNo(groups, cls);
    groups[gid] = { id: gid, cls: cls, name: '第' + gno + '组', members: [], leader: null, credits: Math.max(0, Number(CONFIG.defaultGroupCredits) || 0), created: new Date().toISOString() };
    saveGroups(groups);
    return sendJSON(res, 200, { ok: true, gid: gid, no: gno, label: groupLabel(groups, groups[gid]) });
  }

  /* 管理：改小组名（只有老师能改；留空 = 恢复「第N组」） */
  if (pathname === '/api/admin/groups/rename' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const groups = loadGroups(); const g = groups[String(body.gid || '')];
    if (!g) return sendJSON(res, 404, { ok: false, error: '没有这个组' });
    let nm = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 16);
    if (/^第\s*\d+\s*组$/.test(nm)) nm = '';
    g.name = nm || ('第' + groupNo(groups, g) + '组');
    saveGroups(groups);
    return sendJSON(res, 200, { ok: true, name: g.name, label: groupLabel(groups, g) });
  }

  /* 管理：整班统一设小组积分（mode=set 全部设为 number，mode=add 全部加） */
  if (pathname === '/api/admin/groups/credits/class' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const cls = String(body.cls || '').trim();
    const amount = Number(body.amount);
    if (!cls) return sendJSON(res, 400, { ok: false, error: '缺班级' });
    if (!(amount >= 0)) return sendJSON(res, 400, { ok: false, error: '积分数量不对' });
    const groups = loadGroups(); let n = 0;
    Object.keys(groups).forEach(k => { const g = groups[k]; if (g.cls !== cls) return;
      if (body.mode === 'add') g.credits = Math.max(0, Math.round(((g.credits || 0) + amount) * 100) / 100);
      else g.credits = amount;
      n++;
    });
    saveGroups(groups);
    return sendJSON(res, 200, { ok: true, count: n });
  }

  /* 管理：奖励积分（个人 / 小组 / 班级，全部可多选），同时发消息通知 */
  if (pathname === '/api/admin/credits/reward' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const amount = Number(body.amount);
    if (!(amount > 0)) return sendJSON(res, 400, { ok: false, error: '奖励积分要大于 0' });
    const amt = Math.round(amount * 100) / 100;
    const reason = String(body.reason || '').trim().slice(0, 40);
    const notify = body.notify !== false;
    const students = loadStudents(); const groups = loadGroups();
    const classes = (Array.isArray(body.classes) ? body.classes : []).map(String);
    const gids = (Array.isArray(body.groups) ? body.groups : []).map(String);
    const uids = (Array.isArray(body.users) ? body.users : []).map(String);
    const msgs = loadMsgs(); const now = new Date().toISOString();
    let hitStu = {}, hitGrp = 0, hitCls = 0;
    const rtxt = reason ? ('（' + reason + '）') : '';
    /* 班级：全班每人加分 + 发班级消息 */
    classes.forEach(cls => {
      Object.keys(students).forEach(k => { const x = students[k]; if (x.cls === cls && !x.teacher) { addCredits(x, amt, '班级奖励' + rtxt); hitStu[k] = 1; } });
      hitCls++;
      if (notify) msgs.push({ id: msgId(), from: '', fromName: '老师', scope: 'class', target: cls, targetName: cls + '班',
        text: '🎉 班集体奖励：每个同学 +' + amt + ' 积分' + rtxt + '，继续加油！', level: 'normal', kind: 'reward', time: now, read: {} });
    });
    /* 小组：小组积分 + 组员个人积分 + 发小组消息 */
    gids.forEach(gid => {
      const g = groups[gid]; if (!g) return;
      g.credits = Math.round(((g.credits || 0) + amt) * 100) / 100; hitGrp++;
      (g.members || []).forEach(id => { const x = students[id]; if (x && !hitStu[id]) { addCredits(x, amt, '小组奖励' + rtxt); hitStu[id] = 1; } });
      if (notify) msgs.push({ id: msgId(), from: '', fromName: '老师', scope: 'group', target: gid, members: (g.members || []).slice(),
        targetName: groupLabel(groups, g), text: '🎉 你们小组获得奖励：小组积分 +' + amt + '，每位组员 +' + amt + ' 积分' + rtxt + '，干得漂亮！', level: 'normal', kind: 'reward', gid: gid, time: now, read: {} });
    });
    /* 个人：个人加分 + 发私信 */
    uids.forEach(sid => {
      const x = students[sid]; if (!x || x.teacher) return;
      if (hitStu[sid]) return;
      addCredits(x, amt, '老师奖励' + rtxt); hitStu[sid] = 1;
      if (notify) msgs.push({ id: msgId(), from: '', fromName: '老师', scope: 'person', target: sid, targetName: x.cls + ' · ' + x.name,
        text: '🎉 老师奖励你 +' + amt + ' 积分' + rtxt + '，继续加油！', level: 'normal', kind: 'reward', time: now, read: {} });
    });
    if (Object.keys(hitStu).length) saveStudents(students);
    if (hitGrp) saveGroups(groups);
    if (notify && msgs.length) { if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000); saveMsgs(msgs); }
    return sendJSON(res, 200, { ok: true, students: Object.keys(hitStu).length, groups: hitGrp, classes: hitCls });
  }

  /* 管理：发 AI 权限卡（头像卡 / 作品封面卡 / 工作台花纹卡），个人 / 小组 / 班级 可多选 */
  if (pathname === '/api/admin/cards/grant' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const kind = _kind(body.kind);
    if (!kind) return sendJSON(res, 400, { ok: false, error: '卡种类不对' });
    const count = Math.floor(Number(body.count));
    if (!(count > 0) || count > 100) return sendJSON(res, 400, { ok: false, error: '张数要在 1~100 之间' });
    const students = loadStudents(); const groups = loadGroups();
    const classes = (Array.isArray(body.classes) ? body.classes : []).map(String);
    const gids = (Array.isArray(body.groups) ? body.groups : []).map(String);
    const uids = (Array.isArray(body.users) ? body.users : []).map(String);
    const hit = {};
    classes.forEach(c => Object.keys(students).forEach(k => { if (students[k].cls === c && !students[k].teacher) hit[k] = 1; }));
    gids.forEach(gid => { const g = groups[gid]; (g && g.members || []).forEach(id => { if (students[id]) hit[id] = 1; }); });
    uids.forEach(id => { if (students[id] && !students[id].teacher) hit[id] = 1; });
    const ids = Object.keys(hit);
    if (!ids.length) return sendJSON(res, 400, { ok: false, error: '还没选给谁发卡' });
    const msgs = loadMsgs(); const now = new Date().toISOString();
    ids.forEach(id => {
      const st = students[id]; addCards(st, kind, count);
      msgs.push({ id: msgId(), from: '', fromName: '老师', scope: 'person', target: id, targetName: st.cls + ' · ' + st.name,
        text: '🎁 老师发给你 ' + count + ' 张「' + CARD_NAMES[kind] + '」，快去用吧！', level: 'normal', kind: 'card', time: now, read: {} });
    });
    saveStudents(students);
    if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000);
    saveMsgs(msgs);
    return sendJSON(res, 200, { ok: true, count: ids.length, kind: kind, cards: count });
  }

  /* 管理：不用密码直接进入某个学生的空间（代登录，拿到学生 token） */
  if (pathname === '/api/admin/impersonate' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[String(body.id || '')];
    if (!st) return sendJSON(res, 404, { ok: false, error: '没有这个学生' });
    if (st.disabled) return sendJSON(res, 400, { ok: false, error: '这个账号已停用，先启用再进' });
    const tk = issueStuToken(st.id);
    return sendJSON(res, 200, { ok: true, token: tk, id: st.id, cls: st.cls, name: st.name });
  }

  /* 管理：把某个学生的昵称重置为真实姓名，并给学生发一条提示消息 */
  if (pathname === '/api/admin/students/resetnick' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents(); const st = students[String(body.id || '')];
    if (!st) return sendJSON(res, 404, { ok: false, error: '没有这个学生' });
    const old = st.nick || st.name;
    st.nick = st.name; saveStudents(students);
    const msgs = loadMsgs();
    msgs.push({ id: msgId(), from: '', fromName: '老师', scope: 'person', target: st.id, targetName: st.cls + ' · ' + st.name,
      text: '老师把你的昵称「' + old + '」重置成了你的真实姓名「' + st.name + '」，以后显示真实姓名。', level: 'normal', kind: 'nick', time: new Date().toISOString(), read: {} });
    if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000);
    saveMsgs(msgs);
    return sendJSON(res, 200, { ok: true, name: st.name, old: old });
  }

  /* ================= 编程社区 ================= */

  /* 学生：社区列表 */
  if (pathname === '/api/stu/community' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const _s2 = loadSite2();
    const _cats = (Array.isArray(_s2.freeCats) && _s2.freeCats.length) ? _s2.freeCats : FREE_CATS_DEFAULT;
    const qcat = String(u.searchParams.get('cat') || '').trim();
    const qsub = String(u.searchParams.get('sub') || '').trim();
    const list = loadCommunity().map(c => {
      const st = students[c.sid];
      const isG = !!(st && st.guest);
      return { id: c.id, title: c.title, desc: c.desc || '', code: c.code, time: c.time,
               cat: isG ? 'guest' : (c.cat === 'group' ? 'group' : 'free'), sub: c.sub || '', cover: c.cover || '',
               author: st ? (st.nick || st.name) : '同学', name: st ? st.name : '', nick: st ? (st.nick || '') : '',
               isTeacher: !!(st && st.teacher), cls: st ? st.cls : '', avatar: st ? (st.avatar || '🙂') : '🙂',
               likes: (c.likes || []).length, liked: (c.likes || []).indexOf(sid) >= 0,
               favs: (c.favs || []).length, faved: (c.favs || []).indexOf(sid) >= 0,
               comments: (c.comments || []).length, star: !!c.star, hasFlow: !!(c.flow && String(c.flow).trim()),
               version: c.version || 1, mine: c.sid === sid,
               remix: c.remix === 'no' ? 'no' : 'yes', fromTitle: c.fromTitle || '', fromAuthor: c.fromAuthor || '',
               grade: c.grade || '' };
    }).filter(x => (!qcat || x.cat === qcat) && (!qsub || x.sub === qsub));
    list.sort((a, b) => ((b.star ? 1 : 0) - (a.star ? 1 : 0)) || (b.likes - a.likes) || String(b.time).localeCompare(String(a.time)));
    return sendJSON(res, 200, { ok: true, list: list, freeCats: _cats });
  }

  /* 学生：点赞 / 取消点赞 */
  if (pathname === '/api/stu/community/like' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const comm = loadCommunity();
    const c = comm.find(x => x.id === String(body.id || ''));
    if (!c) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    c.likes = c.likes || [];
    const i = c.likes.indexOf(sid);
    let liked;
    const students = loadStudents();
    const rw = CONFIG.reward || {};
    if (i >= 0) { c.likes.splice(i, 1); liked = false; if (c.sid !== sid) addCredits(students[c.sid], -(Number(rw.like) || 0), '作品被取消点赞'); }
    else { c.likes.push(sid); liked = true; if (c.sid !== sid) addCredits(students[c.sid], Number(rw.like) || 0, '作品被点赞'); }
    saveCommunity(comm);
    if (liked && c.likes.length >= 5) award(students, c.sid, '❤️人气作品');
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, liked: liked, likes: c.likes.length });
  }

  /* 社区作品详情（代码 + 流程 + 评论） */
  if (pathname === '/api/stu/community/work' && req.method === 'GET') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const c = loadCommunity().find(x => x.id === String(u.searchParams.get('id') || ''));
    if (!c) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    const st = students[c.sid] || {};
    const me = students[sid] || {};
    return sendJSON(res, 200, { ok: true, work: {
      id: c.id, title: c.title, desc: c.desc || '', code: c.code || '', flow: c.flow || '', time: c.time, version: c.version || 1,
      cat: st.guest ? 'guest' : (c.cat === 'group' ? 'group' : 'free'), sub: c.sub || '', cover: c.cover || '',
      author: st.nick || st.name || '同学', name: st.name || '', nick: st.nick || '', cls: st.cls || '',
      avatar: st.avatar || '🙂', isTeacher: !!st.teacher,
      likes: (c.likes || []).length, liked: (c.likes || []).indexOf(sid) >= 0,
      favs: (c.favs || []).length, faved: (c.favs || []).indexOf(sid) >= 0,
      star: !!c.star, mine: c.sid === sid, canStar: !!me.teacher, canDel: !!me.teacher,
      remix: c.remix === 'no' ? 'no' : 'yes', fromTitle: c.fromTitle || '', fromAuthor: c.fromAuthor || '', grade: c.grade || '',
      comments: (c.comments || []).map(function (x) { return { id: x.id, name: x.name || '同学', text: x.text, time: x.time, isTeacher: !!x.isTeacher, mine: x.sid === sid }; })
    } });
  }

  /* 评论（走 AI 敏感词检测） */
  if (pathname === '/api/stu/community/comment' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const text = String(body.text || '').trim().slice(0, 120);
    if (!text) return sendJSON(res, 400, { ok: false, error: '评论不能是空的' });
    const students = loadStudents(); const me = students[sid];
    if (!me) return sendJSON(res, 404, { ok: false, error: '账号不存在' });
    if (isMuted(me)) return sendJSON(res, 403, { ok: false, muted: true, error: MUTED_MSG });
    const bad = await badTextHit(text); if (bad) logSensitive(sid, '社区评论', text, bad);
    const comm = loadCommunity();
    const c = comm.find(x => x.id === String(body.id || ''));
    if (!c) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    c.comments = c.comments || [];
    const cm = { id: 'm' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), sid: sid,
                 name: me.teacher ? (me.name + '老师') : (me.nick || me.name), text: text,
                 time: new Date().toISOString(), isTeacher: !!me.teacher };
    c.comments.push(cm);
    if (c.comments.length > 200) c.comments = c.comments.slice(-200);
    saveCommunity(comm);
    return sendJSON(res, 200, { ok: true, comment: cm });
  }

  /* 收藏 / 取消收藏 */
  if (pathname === '/api/stu/community/fav' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const comm = loadCommunity();
    const c = comm.find(x => x.id === String(body.id || ''));
    if (!c) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    c.favs = c.favs || [];
    const i = c.favs.indexOf(sid);
    let faved;
    const students = loadStudents();
    const rw = CONFIG.reward || {};
    if (i >= 0) { c.favs.splice(i, 1); faved = false; if (c.sid !== sid) addCredits(students[c.sid], -(Number(rw.fav) || 0), '作品被取消收藏'); }
    else { c.favs.push(sid); faved = true; if (c.sid !== sid) addCredits(students[c.sid], Number(rw.fav) || 0, '作品被收藏'); }
    saveCommunity(comm);
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, faved: faved, favs: c.favs.length });
  }

  /* 老师评优（⭐优秀作业 → 社区置顶） */
  if (pathname === '/api/stu/community/star' && req.method === 'POST') {
    const sid = stuAuth(req); if (!sid) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents(); const me = students[sid];
    if (!me || !me.teacher) return sendJSON(res, 403, { ok: false, error: '只有老师能评优' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const comm = loadCommunity();
    const c = comm.find(x => x.id === String(body.id || ''));
    if (!c) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    const _wasStar = !!c.star;
    if (body.on === false) delete c.star; else c.star = { by: sid, at: Date.now() };
    if (_wasStar !== !!c.star) {
      const rw = CONFIG.reward || {};
      addCredits(students[c.sid], c.star ? (Number(rw.star) || 0) : -(Number(rw.star) || 0), c.star ? '老师评优奖励' : '取消评优');
      saveStudents(students);
    }
    saveCommunity(comm);
    return sendJSON(res, 200, { ok: true, star: !!c.star });
  }

  /* 管理：删除社区评论 */
  if (pathname === '/api/admin/community/comment/del' && req.method === 'POST') {
    let _cmOk = adminOk(req);
    if (!_cmOk) { const _csid = stuAuth(req); if (_csid) { const _cst = loadStudents()[_csid]; if (_cst && _cst.teacher) _cmOk = true; } }
    if (!_cmOk) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const comm = loadCommunity();
    const c = comm.find(x => x.id === String(body.id || ''));
    if (!c) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    c.comments = c.comments || [];
    const i = c.comments.findIndex(x => x.id === String(body.cid || ''));
    if (i < 0) return sendJSON(res, 404, { ok: false, error: '评论不存在' });
    c.comments.splice(i, 1); saveCommunity(comm);
    return sendJSON(res, 200, { ok: true });
  }

  /* 管理：把学生空间作品精选到社区 */
  if (pathname === '/api/admin/community/add' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 256 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const sid = String(body.sid || '');
    const us = loadUSpace(); const list = us[sid] || [];
    const it = list.find(x => x.version === Number(body.version));
    if (!it) return sendJSON(res, 404, { ok: false, error: '这个学生空间里没有该版本' });
    const comm = loadCommunity();
    const id = nextId('c', comm);
    comm.push({ id: id, sid: sid, title: String(body.title || it.title || (it.idea || '').slice(0, 30) || ('程序 v' + it.version)).slice(0, 40),
                desc: String(body.desc || it.idea || '').slice(0, 120),
                cat: body.cat === 'group' ? 'group' : 'free', sub: String(body.sub || '').slice(0, 12),
                cover: String(body.cover || ''), code: it.code, flow: it.flow || (it.rules || []).join('\n'), time: new Date().toISOString(), likes: [], favs: [], comments: [] });
    saveCommunity(comm);
    const students = loadStudents(); award(students, sid, '🌟作品上墙'); saveStudents(students);
    return sendJSON(res, 200, { ok: true, id: id });
  }

  /* 管理：下架社区作品 */
  if (pathname === '/api/admin/community/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const comm = loadCommunity();
    const i = comm.findIndex(x => x.id === String(body.id || ''));
    if (i < 0) return sendJSON(res, 404, { ok: false, error: '作品不存在' });
    comm.splice(i, 1); saveCommunity(comm);
    return sendJSON(res, 200, { ok: true });
  }

  /* ================= 管理：对话记录 / 访客账号 ================= */

  /* 全部会话列表（按时间倒序，含学生信息） */
  if (pathname === '/api/admin/chats' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const idx = loadChatsIndex().slice();
    idx.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    return sendJSON(res, 200, { ok: true, chats: idx.slice(0, 500).map(c => {
      const st = students[c.sid];
      return { id: c.id, sid: c.sid, cls: st ? st.cls : '?', name: st ? st.name : '已删除', nick: st ? (st.nick || '') : '', guest: !!(st && st.guest),
               title: c.title, updated: c.updated, rounds: c.rounds || 0 };
    }) });
  }

  /* 查看某会话内容 */
  if (pathname === '/api/admin/chats/messages' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const chat = loadChat(String(u.searchParams.get('chatId') || ''));
    if (!chat) return sendJSON(res, 404, { ok: false, error: '没有这个对话' });
    const st = loadStudents()[chat.sid];
    return sendJSON(res, 200, { ok: true, title: chat.title, messages: chat.messages, flow: chat.flow || '', code: chat.code || '',
      cls: st ? st.cls : '?', name: st ? st.name : '已删除' });
  }

  /* 删除会话（管理不当内容） */
  if (pathname === '/api/admin/chats/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const id = String(body.chatId || '');
    delChatFile(id);
    saveChatsIndex(loadChatsIndex().filter(c => c.id !== id));
    return sendJSON(res, 200, { ok: true });
  }

  /* 本月对话消耗统计 */
  if (pathname === '/api/admin/chatstats' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const mon = new Date().toISOString().slice(0, 7);
    const today = new Date().toISOString().slice(0, 10);
    const students = loadStudents();
    let total = 0, todayTotal = 0;
    const per = [];
    Object.keys(students).forEach(id => {
      const st = students[id];
      const mc = (st.chatMonth === mon) ? (st.chatMonthCount || 0) : 0;
      const tc = (st.chatDay === today) ? (st.chatCount || 0) : 0;
      if (mc > 0 || tc > 0) {
        per.push({ cls: st.cls, name: st.nick || st.name, guest: !!st.guest, month: mc, today: tc });
        total += mc; todayTotal += tc;
      }
    });
    per.sort((a, b) => b.month - a.month);
    return sendJSON(res, 200, { ok: true, month: mon, totalRounds: total, todayRounds: todayTotal, limit: chatDailyLimit(), perStudent: per });
  }

  /* 批量创建访客账号 */
  if (pathname === '/api/admin/guests/create' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body = {}; try { body = JSON.parse(await readBody(req)); } catch (e) {}
    const students = loadStudents();
    const rawNames = String(body.names || '').split(/\n|,|，/).map(x => x.trim()).filter(x => x).slice(0, 50);
    const days = Number(body.days || 0);
    const expireAt = (isFinite(days) && days > 0) ? Date.now() + Math.min(days, 365) * 86400000 : 0;
    const names = [];
    if (rawNames.length) {
      rawNames.forEach(nm => {
        const name = nm.slice(0, 12);
        if (name && !names.includes(name) && !Object.keys(students).some(k => students[k].guest && students[k].name === name)) names.push(name);
      });
    } else {
      const count = Math.max(1, Math.min(20, Number(body.count) || 5));
      let maxN = 0;
      Object.keys(students).forEach(id => { const s = students[id]; if (s.guest) { const m = /^(?:访客|游客)(\d+)$/.exec(s.name); if (m) maxN = Math.max(maxN, parseInt(m[1], 10)); } });
      for (let i = 0; i < count; i++) names.push('游客' + String(maxN + 1 + i).padStart(2, '0'));
    }
    if (!names.length) return sendJSON(res, 400, { ok: false, error: '没有可用的名字（可能和现有访客重名了）' });
    const added = [];
    names.forEach((name, i) => {
      const id = 'g' + Date.now().toString(36) + '_' + i + '_' + Math.random().toString(36).slice(2, 6);
      students[id] = { id: id, cls: '游客', name: name, pwd: pwdHash('123456'), credits: 0, guest: true,
                       expireAt: expireAt, created: new Date().toISOString() };
      added.push({ cls: '游客', name: name, expireAt: expireAt });
    });
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, added: added });
  }

  /* 重置访客：密码归位 + 清空对话与计数 */
  if (pathname === '/api/admin/guests/reset' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    let n = 0;
    Object.keys(students).forEach(id => { const s = students[id]; if (s.guest) { s.pwd = pwdHash('123456'); s.chatCount = 0; s.chatMonthCount = 0; n++; } });
    saveStudents(students);
    const idx = loadChatsIndex();
    const keep = idx.filter(c => !(students[c.sid] && students[c.sid].guest));
    const removed = idx.filter(c => students[c.sid] && students[c.sid].guest);
    removed.forEach(c => delChatFile(c.id));
    saveChatsIndex(keep);
    return sendJSON(res, 200, { ok: true, reset: n, chatsRemoved: removed.length });
  }

  /* 访客续期：days>0 顺延，days=0 设为永久 */
  if (pathname === '/api/admin/guests/renew' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents();
    const st = students[String(body.sid || '')];
    if (!st || !st.guest) return sendJSON(res, 404, { ok: false, error: '没有这个游客' });
    const days = Number(body.days);
    if (!isFinite(days) || days < 0) return sendJSON(res, 400, { ok: false, error: '天数不对' });
    const base = Math.max(Date.now(), st.expireAt || 0);
    st.expireAt = days === 0 ? 0 : base + Math.min(days, 365) * 86400000;
    saveStudents(students);
    return sendJSON(res, 200, { ok: true, expireAt: st.expireAt });
  }

  /* 删除某个访客 */
  if (pathname === '/api/admin/guests/del' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const students = loadStudents();
    const st = students[String(body.sid || '')];
    if (!st || !st.guest) return sendJSON(res, 404, { ok: false, error: '没有这个游客' });
    delete students[st.id];
    saveStudents(students);
    saveChatsIndex(loadChatsIndex().filter(c => c.sid !== st.id));
    return sendJSON(res, 200, { ok: true });
  }

  /* 云端持久化：状态 / 手动全量推送 */
  if (pathname === '/api/admin/cloud' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    return sendJSON(res, 200, { ok: true, cloud: CLOUD ? CLOUD.status() : { enabled: false } });
  }
  if (pathname === '/api/admin/cloud' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body = {}; try { body = JSON.parse(await readBody(req, 1024 * 1024)) || {}; } catch (e) {}
    if (!CLOUD || !CLOUD.enabled) return sendJSON(res, 200, { ok: false, error: '云端存储未启用' });
    if (body.action === 'push') { const r = await CLOUD.pushAll(DATA_DIR); return sendJSON(res, 200, r); }
    return sendJSON(res, 400, { ok: false, error: '未知操作' });
  }

  /* 数据备份：导出全部数据快照（防部署重建丢数据） */
  if (pathname === '/api/admin/snapshot' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const files = {};
    try {
      if (_tdir() && fs.existsSync(_tdir())) {
        fs.readdirSync(_tdir()).forEach(f => {
          if (f === 'testdata') return;
          const fp = path.join(_tdir(), f);
          if (fs.statSync(fp).isFile() && /\.json$/.test(f)) files[f] = fs.readFileSync(fp, 'utf8');
        });
        const cd = path.join(_tdir(), 'chats');
        if (fs.existsSync(cd)) fs.readdirSync(cd).forEach(f => {
          if (/\.json$/.test(f)) files['chats/' + f] = fs.readFileSync(path.join(cd, f), 'utf8');
        });
      }
    } catch (e) { return sendJSON(res, 500, { ok: false, error: '读取失败：' + e.message }); }
    return sendJSON(res, 200, { ok: true, time: new Date().toISOString(), files: files });
  }

  /* 数据备份：从快照文件恢复（整量覆盖数据目录） */
  if (pathname === '/api/admin/restore' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req, 64 * 1024 * 1024)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对或文件太大' }); }
    if (!_tdir()) return sendJSON(res, 500, { ok: false, error: '数据目录不可用' });
    const files = body.files || {};
    let n = 0, skipped = 0;
    Object.keys(files).forEach(k => {
      if (!/^(chats\/)?[\w.-]+\.json$/.test(k) || k.indexOf('..') >= 0) { skipped++; return; }
      try {
        if (k.indexOf('chats/') === 0) { const cd = path.join(_tdir(), 'chats'); if (!fs.existsSync(cd)) fs.mkdirSync(cd, { recursive: true }); }
        fs.writeFileSync(path.join(_tdir(), k), String(files[k]));
        n++;
      } catch (e) { skipped++; }
    });
    return sendJSON(res, 200, { ok: true, restored: n, skipped: skipped });
  }

  /* 管理：查看某学生个人空间（精选 / 了解学情用） */
  if (pathname === '/api/admin/students/space' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const sid = String(u.searchParams.get('sid') || '');
    const list = (loadUSpace()[sid]) || [];
    return sendJSON(res, 200, { ok: true, programs: list });
  }


  /* 管理：社区列表（含点赞数，老师只读视图） */
  if (pathname === '/api/admin/community' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    const students = loadStudents();
    const list = loadCommunity().map(c => {
      const st = students[c.sid];
      return { id: c.id, title: c.title, desc: c.desc || '', time: c.time,
               cat: (st && st.guest) ? 'guest' : (c.cat === 'group' ? 'group' : 'free'), sub: c.sub || '', cover: c.cover || '',
               author: st ? (st.nick || st.name) + '（' + st.cls + '）' : '已删除的学生',
               likes: (c.likes || []).length, star: !!c.star, version: c.version || 1,
               comments: (c.comments || []).map(function (x) { return { id: x.id, name: x.name, text: x.text, time: x.time, isTeacher: !!x.isTeacher }; }) };
    });
    list.sort((a, b) => ((b.star ? 1 : 0) - (a.star ? 1 : 0)) || (b.likes - a.likes) || String(b.time).localeCompare(String(a.time)));
    return sendJSON(res, 200, { ok: true, list: list });
  }

    /* ===== 后台接口 ===== */
  if (pathname === '/api/admin/state' && req.method === 'GET') {
    return sendJSON(res, 200, {
      ok: true,
      initialized: !!adminPassword(),
      envPassword: !!ENV_ADMIN_PWD
    });
  }

  if (pathname === '/api/admin/init' && req.method === 'POST') {
    if (adminPassword()) return sendJSON(res, 403, { ok: false, error: '后台已经设置过密码了' });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const pwd = String(body.password || '');
    if (pwd.length < 6) return sendJSON(res, 400, { ok: false, error: '密码至少 6 位' });
    CONFIG.adminPassword = pwd;
    if (!saveConfig()) {
      return sendJSON(res, 500, {
        ok: false,
        error: '保存失败：服务器没有可写目录。请改用环境变量 ARK_API_KEY 配置（详见后台说明）',
        tried: DATA_DIR_TRIED
      });
    }
    return sendJSON(res, 200, { ok: true, token: issueToken() });
  }

  if (pathname === '/api/admin/login' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const pwd = String(body.password || '');
    const real = adminPassword();
    if (!real) return sendJSON(res, 400, { ok: false, error: '后台还没有设置密码，请刷新页面完成首次设置' });
    if (pwd !== real) return sendJSON(res, 401, { ok: false, error: '密码不对' });
    return sendJSON(res, 200, { ok: true, token: issueToken() });
  }

  if (pathname === '/api/admin/status' && req.method === 'GET') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    return sendJSON(res, 200, {
      ok: true,
      hasKey: !!effectiveKey(),
      keySource: keySource(),
      model: effectiveModel(),
      defaultModel: effectiveModel(),
      providerKey: providerKey(effectiveBase()),
      modelCandidates: (PROVIDERS[providerKey(effectiveBase())] || {}).models || [],
      apiBase: effectiveBase(),
      provider: providerName(effectiveBase()),
      imgKeySet: !!String(CONFIG.imgKey || '').trim(),
      imgKeyFrom: String(CONFIG.imgKey || '').trim() ? 'config' : (imgKeyEff() ? 'text-key' : ''),
      imgModel: imgModelEff(), imgModelDefault: IMG_MODEL_DEFAULT,
      imgBase: imgBaseEff(), imgBaseDefault: IMG_BASE_DEFAULT,
      imgProv: imgProvOf(imgBaseEff()), imgProviders: imgProvidersInfo(),
      sensitiveAI: CONFIG.sensitiveAI !== false,
      sensitiveWords: Array.isArray(CONFIG.sensitiveWords) ? CONFIG.sensitiveWords : [],
      defaultCredits: defaultCredits(),
      chatDailyLimit: chatDailyLimit(),
      chatCost: costOf('chatCost'), flowCost: costOf('flowCost'), codeCost: costOf('codeCost'), adjustCost: costOf('adjustCost'),
      hintCost: costOf('hintCost'), chatRoundLimit: chatRoundLimit(), grade: CONFIG.grade,
      reward: CONFIG.reward, aiImg: CONFIG.aiImg,
      taskGuideOn: CONFIG.taskGuideOn !== false,
      dataDir: DATA_DIR || null,
      dataDirTried: DATA_DIR_TRIED,
      configSource: CONFIG_SOURCE,
      bundledConfig: !!readCfgFile(BUNDLED_CONFIG_FILE),
      providers: Object.keys(PROVIDERS).map(function (k) { return { key: k, name: PROVIDERS[k].name, base: PROVIDERS[k].base, model: PROVIDERS[k].model, models: PROVIDERS[k].models || [] }; }),
      envPassword: !!ENV_ADMIN_PWD,
      arkBase: ARK_BASE
    });
  }

  if (pathname === '/api/admin/save' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    if (typeof body.apiKey === 'string') CONFIG.apiKey = body.apiKey.trim();
    if (typeof body.apiBase === 'string') CONFIG.apiBase = body.apiBase.trim().replace(/\/+$/, '');
    if (body.defaultCredits !== undefined && body.defaultCredits !== '') { const dc = Number(body.defaultCredits); if (isFinite(dc) && dc >= 0 && dc <= 1000) CONFIG.defaultCredits = dc; }
    if (body.chatDailyLimit !== undefined && body.chatDailyLimit !== '') { const cl = Number(body.chatDailyLimit); if (isFinite(cl) && cl >= 0 && cl <= 10000) CONFIG.chatDailyLimit = Math.floor(cl); }
    ['chatCost', 'flowCost', 'codeCost', 'adjustCost', 'hintCost'].forEach(function (k) {
      if (body[k] !== undefined && body[k] !== '') { const v = Number(body[k]); if (isFinite(v) && v >= 0 && v <= 100) CONFIG[k] = Math.round(v * 100) / 100; }
    });
    if (body.chatRoundLimit !== undefined && body.chatRoundLimit !== '') { const rl = Number(body.chatRoundLimit); if (isFinite(rl) && rl >= 0 && rl <= 1000) CONFIG.chatRoundLimit = Math.floor(rl); }
    if (body.grade && typeof body.grade === 'object') {
      Object.keys(CONFIG.grade).forEach(function (k) {
        if (body.grade[k] !== undefined && body.grade[k] !== '') { const v = Number(body.grade[k]); if (isFinite(v) && v >= 0) CONFIG.grade[k] = v; }
      });
    }
    if (body.taskGuideOn !== undefined) CONFIG.taskGuideOn = !!body.taskGuideOn;
    if (body.defaultGroupCredits !== undefined && body.defaultGroupCredits !== '') { const dg = Number(body.defaultGroupCredits); if (isFinite(dg) && dg >= 0 && dg <= 10000) CONFIG.defaultGroupCredits = Math.round(dg * 100) / 100; }
    if (typeof body.imgKey === 'string') CONFIG.imgKey = body.imgKey.trim();
    if (typeof body.imgModel === 'string') CONFIG.imgModel = body.imgModel.trim() || IMG_MODEL_DEFAULT;
    if (typeof body.imgBase === 'string') CONFIG.imgBase = (body.imgBase.trim() || IMG_BASE_DEFAULT).replace(/\/+$/, '');
    if (body.sensitiveAI !== undefined) CONFIG.sensitiveAI = !!body.sensitiveAI;
    if (body.reward && typeof body.reward === 'object') {
      ['like', 'fav', 'star'].forEach(function (k) { if (body.reward[k] !== undefined && body.reward[k] !== '') { const v = Number(body.reward[k]); if (isFinite(v) && v >= 0 && v <= 1000) CONFIG.reward[k] = Math.round(v * 100) / 100; } });
    }
    if (body.aiImg && typeof body.aiImg === 'object') {
      ['avatar', 'cover', 'pattern', 'work', 'all'].forEach(function (k) { if (body.aiImg[k] !== undefined) CONFIG.aiImg[k] = !!body.aiImg[k]; });
      ['classes', 'groups', 'users'].forEach(function (k) { if (Array.isArray(body.aiImg[k])) CONFIG.aiImg[k] = body.aiImg[k].map(String).slice(0, 500); });
    }
    if (body.sensitiveWords !== undefined) {
      let arr = body.sensitiveWords;
      if (typeof arr === 'string') arr = arr.split(/[,，\n\r]+/);
      CONFIG.sensitiveWords = (Array.isArray(arr) ? arr : []).map(function (w) { return String(w || '').trim().slice(0, 20); }).filter(function (w) { return !!w; });
    }
    let modelFixed = '';
    if (typeof body.model === 'string') {
      const rm = resolveModel(CONFIG.apiBase || ARK_BASE, body.model);
      CONFIG.model = rm.model;
      if (rm.fixed) modelFixed = rm.reason;
    }
    if (!saveConfig()) return sendJSON(res, 500, { ok: false, error: '保存失败，服务器文件系统不可写' });
    return sendJSON(res, 200, {
      ok: true,
      hasKey: !!effectiveKey(),
      keySource: keySource(),
      model: effectiveModel(),
      apiBase: effectiveBase(),
      provider: providerName(effectiveBase()),
      imgKeySet: !!String(CONFIG.imgKey || '').trim(),
      imgModel: imgModelEff(), imgBase: imgBaseEff(),
      sensitiveWords: Array.isArray(CONFIG.sensitiveWords) ? CONFIG.sensitiveWords : [],
      modelFixed: modelFixed
    });
  }

  /* 管理：测试图片模型（生成一张测试封面） */
  if (pathname === '/api/admin/imgtest' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const tBase = (String(body.imgBase || '').trim() || imgBaseEff()).replace(/\/+$/, '');
    const tModel = String(body.imgModel || '').trim() || imgModelEff();
    const ownKey = String(body.imgKey || '').trim();
    const tKey = ownKey || imgKeyEff();
    const tProv = imgProvOf(tBase);
    if (!tKey) return sendJSON(res, 400, { ok: false, error: '还没填图片模型的 API Key：先在上面粘贴 Key，再点「测试」' });
    /* 方舟：先试页面上选的模型，它没开通/不存在就自动换下一个候选；能出图就把这套配置直接保存绑定 */
    let list = [tModel];
    if (tProv === 'ark') list = list.concat((IMG_PROVIDERS.ark.models || []).filter(function (m) { return m !== tModel; }));
    let cover = null, used = tModel, lastErr = '', tried = [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      try {
        cover = await genWorkCover('测试封面', '一块发光的掌控板开发板，上面有彩色小灯', { key: tKey, model: m, base: tBase });
        used = m; break;
      } catch (e) {
        lastErr = (e && e.message) || '图片模型调用失败';
        tried.push(m);
        if (tProv !== 'ark' || !modelUnavailable(lastErr)) break;
      }
    }
    if (!cover) {
      let hint = '';
      if (tProv === 'ark' && /api[\s_-]?key|authenticat|unauthori|401|403/i.test(lastErr)) hint = '（Key 不对：方舟的 Key 在 ark.volcengine.com → API Key 管理里复制）';
      else if (tProv === 'ark' && tried.length > 1) hint = '（方舟这边的 Seedream 模型挨个试了 ' + tried.length + ' 个都不行：去「火山方舟 → 开通管理」把 Seedream 开通一下）';
      return sendJSON(res, 502, { ok: false, error: lastErr + hint });
    }
    /* 测试成功 → 直接落盘绑定，不用再点一次保存 */
    if (ownKey) CONFIG.imgKey = ownKey;
    CONFIG.imgBase = tBase;
    CONFIG.imgModel = used;
    saveConfig();
    return sendJSON(res, 200, { ok: true, cover: cover, model: used, prov: tProv, saved: true, switched: used !== tModel });
  }

  if (pathname === '/api/admin/password' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    if (ENV_ADMIN_PWD) return sendJSON(res, 400, { ok: false, error: '密码由服务器环境变量管理，后台不能修改' });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return sendJSON(res, 400, { ok: false, error: '格式不对' }); }
    const np = String(body.newPassword || '');
    if (np.length < 6) return sendJSON(res, 400, { ok: false, error: '新密码至少 6 位' });
    CONFIG.adminPassword = np;
    if (!saveConfig()) return sendJSON(res, 500, { ok: false, error: '保存失败' });
    adminTokens().clear();
    return sendJSON(res, 200, { ok: true, message: '密码已修改，请重新登录' });
  }

  if (pathname === '/api/admin/test' && req.method === 'POST') {
    if (!adminOk(req)) return sendJSON(res, 401, { ok: false, error: '未登录' });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const key = effectiveKey(body.apiKey);
    const base = effectiveBase(body.apiBase);
    const rm = resolveModel(base, effectiveModel(body.model, base));
    const model = rm.model;
    if (!key) return sendJSON(res, 400, { ok: false, error: '还没有 Key' });
    try {
      const r = await callArk({ apiKey: key, model, base, text: '你好，请回复四个字：连接成功', timeoutMs: 60000 });
      return sendJSON(res, 200, { ok: true, reply: String(r.reply).slice(0, 200), model, modelFixed: rm.fixed ? rm.reason : '' });
    } catch (e) {
      const msg = e.message || '调用失败';
      const hints = parseModelHint(msg);
      let tip = '';
      if (hints.length) tip = '这个接口支持的模型名是：' + hints.join(' / ') + '，把上面的「模型名称」改成其中一个再试。';
      else if (/401|Authentication|invalid.*key|api key/i.test(msg)) tip = 'Key 不对或者已失效，请重新复制一次。';
      else if (/404|not found/i.test(msg)) tip = '接口地址可能填错了，检查是否以 /v1 这类版本号结尾。';
      return sendJSON(res, 502, { ok: false, error: msg, tip: tip, hintModels: hints, model: model });
    }
  }

  /* ===== 作品封面文件（存在数据目录 covers/ 下） ===== */
  if (pathname.indexOf('/covers/') === 0 && (req.method === 'GET' || req.method === 'HEAD')) {
    const nm = pathname.slice(8);
    if (!/^[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(nm) || nm.indexOf('..') >= 0) { res.writeHead(404); res.end('Not Found'); return; }
    const fp = path.join(PF.covers, nm);
    fs.stat(fp, function (err, st) {
      if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
      res.writeHead(200, { 'Content-Type': /png$/i.test(nm) ? 'image/png' : (/webp$/i.test(nm) ? 'image/webp' : 'image/jpeg'), 'Cache-Control': 'public, max-age=86400' });
      fs.createReadStream(fp).pipe(res);
    });
    return;
  }

  /* ===== 静态 ===== */
  if (req.method === 'GET' || req.method === 'HEAD') {
    /* 测试页面：/test/xxx = 正式页面同一份文件，只是链接不同（仅在后台有入口） */
    let sp = pathname, tmode = false;
    if (/^\/test(\/|$)/.test(sp)) { sp = sp.replace(/^\/test/, '') || '/'; tmode = true; }
    return serveStatic(req, res, sp, tmode);
  }

  sendJSON(res, 405, { ok: false, error: 'Method Not Allowed' });
};

const server = http.createServer((req, res) => {
  /* 测试页面的请求带 x-test-mode: 1 → 走 testdata 独立数据 */
  if (req.headers['x-test-mode'] === '1') return ALS.run({ test: true }, () => serve(req, res));
  return serve(req, res);
});

try { saveClasses(loadClasses()); } catch (e) {}
// 教师由管理员在后台添加。
try { loadSess(); } catch (e) {}
try { loadStuSess(); } catch (e) {}
// 新测试会话只留在独立的内存表，服务重启后重新登录，不导入旧版混合会话。
try { migrateGuests(); } catch (e) {}
try { if (repairCommunityIds()) console.log('[community] 已修复重复作品 id'); } catch (e) {}
server.listen(PORT, () => {
  console.log('[掌控板小助手] config dir = ' + (DATA_DIR || ('NONE ' + JSON.stringify(DATA_DIR_TRIED)))
    + ' | source = ' + CONFIG_SOURCE);
  console.log('[cloud] status=' + JSON.stringify(CLOUD ? CLOUD.status() : { enabled: false }));
  console.log('[掌控板小助手] listening on ' + PORT + ' | key=' + keySource() + ' | provider=' + providerName(effectiveBase()) + ' | model=' + effectiveModel()
    + ' | adminPwd=' + (adminPassword() ? 'set' : 'unset'));
});
