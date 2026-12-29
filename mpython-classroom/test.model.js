/* 测模型名与服务商对齐的逻辑（这次线上报 400 的根因） */
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

let pass = 0, fail = 0;
function eq(name, actual, expect) {
  const a = JSON.stringify(actual), e = JSON.stringify(expect);
  if (a === e) pass++;
  else { fail++; console.log('✗ ' + name + '\n   期望 ' + e + '\n   实际 ' + a); }
}
function ok(name, cond) { eq(name, !!cond, true); }

function grabFn(name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('找不到 ' + name);
  let depth = 0, k = src.indexOf('{', i);
  for (; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (!depth) break; }
  }
  return src.slice(i, k + 1);
}

const provStart = src.indexOf('const PROVIDERS = {');
const provEnd = src.indexOf('};', provStart) + 2;
const PROVIDERS_SRC = src.slice(provStart, provEnd);
const DEFAULT_MODEL_SRC = "const DEFAULT_MODEL = 'doubao-seed-2-1-pro-260915';";

const factory = new Function([
  DEFAULT_MODEL_SRC,
  PROVIDERS_SRC,
  grabFn('providerKey'),
  grabFn('modelBelongsTo'),
  grabFn('resolveModel'),
  grabFn('parseModelHint'),
  'return { providerKey, modelBelongsTo, resolveModel, parseModelHint, PROVIDERS };'
].join('\n'));

const M = factory();
const ARK = 'https://ark.cn-beijing.volces.com/api/v3';
const DS = 'https://api.deepseek.com/v1';
const CUSTOM = 'https://api.some-gateway.com/v1';

/* providerKey */
eq('识别方舟', M.providerKey(ARK), 'ark');
eq('识别 DeepSeek', M.providerKey(DS), 'deepseek');
eq('识别自定义网关', M.providerKey(CUSTOM), 'custom');

/* 这次线上的真实场景：DeepSeek 地址 + 残留的豆包模型名 */
const bug = M.resolveModel(DS, 'doubao-seed-2-1-pro-260915');
eq('串台时改用 DeepSeek 默认模型', bug.model, 'deepseek-flash');
eq('串台时标记已纠正', bug.fixed, true);
ok('纠正原因说清楚', /不属于DeepSeek/.test(bug.reason));

/* 反向串台 */
eq('方舟地址配 DeepSeek 模型名也会纠正',
  M.resolveModel(ARK, 'deepseek-chat').model, 'doubao-seed-2-1-pro-260915');

/* 留空 → 按地址选默认 */
eq('DeepSeek 地址留空 → deepseek-flash', M.resolveModel(DS, '').model, 'deepseek-flash');
eq('方舟地址留空 → 豆包', M.resolveModel(ARK, '').model, 'doubao-seed-2-1-pro-260915');
eq('自定义地址留空 → 兜底默认', M.resolveModel(CUSTOM, '').model, 'doubao-seed-2-1-pro-260915');

/* 正确的名字不能被乱改 */
eq('DeepSeek 地址配 deepseek-reasoner 保留', M.resolveModel(DS, 'deepseek-reasoner').model, 'deepseek-reasoner');
eq('DeepSeek 地址配第三方名 deepseek-v4-pro 保留', M.resolveModel(DS, 'deepseek-v4-pro').model, 'deepseek-v4-pro');
eq('方舟地址配 doubao-lite 保留', M.resolveModel(ARK, 'doubao-seed-2-1-lite-250915').model, 'doubao-seed-2-1-lite-250915');
eq('自定义地址不干预模型名', M.resolveModel(CUSTOM, 'any-model-x').model, 'any-model-x');
eq('自定义地址配豆包名也保留（用户自己的网关）', M.resolveModel(CUSTOM, 'doubao-x').model, 'doubao-x');

/* 解析上游「支持哪些模型名」——用线上那条真实报错 */
const realErr = 'The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed doubao-seed-2-1-pro-260915. (request_id: 3da478ba-f558-46af-ade6-605eb3d14d35)';
eq('从真实报错里抓出候选模型名', M.parseModelHint(realErr), ['deepseek-flash', 'deepseek-v4-pro']);

eq('单数形式也能抓', M.parseModelHint('The supported model name is gpt-4o, but you passed x'), ['gpt-4o']);
eq('没有提示时返回空数组', M.parseModelHint('Authentication Fails'), []);
eq('空字符串安全', M.parseModelHint(''), []);

/* 候选列表存在且不含空值 */
['ark', 'deepseek'].forEach(function (k) {
  ok(k + ' 有候选模型列表', Array.isArray(M.PROVIDERS[k].models) && M.PROVIDERS[k].models.length > 0);
  ok(k + ' 默认模型在候选列表里', M.PROVIDERS[k].models.indexOf(M.PROVIDERS[k].model) >= 0);
});

console.log('\n模型名对齐测试：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
