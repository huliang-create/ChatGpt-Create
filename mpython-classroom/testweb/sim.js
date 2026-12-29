/* ============================================================
 * 掌控板仿真器 SIM v1 · 掌控AI编程平台
 * 在网页上模拟掌控板：OLED 文字 / RGB 灯 / 按键A/B / 触摸键P-Y-T-H-O-N
 * 光线、声音传感器可自定义数值或随机；WiFi 请求经服务器代理真实联网。
 * 用法：SIM.init(container, { token }) 创建；SIM.run(code) 运行；SIM.stop() 停止。
 * ============================================================ */
(function (global) {
'use strict';

/* 热点坐标（相对底图 1288×1278 的像素） */
var BOARD_W = 1288, BOARD_H = 1278;
var HOT = {
  btnA:   { x1: 150, y1: 80,  x2: 450,  y2: 270 },
  btnB:   { x1: 830, y1: 80,  x2: 1160, y2: 270 },
  mic:    { x1: 95,  y1: 480, x2: 215,  y2: 700 },
  light:  { x1: 1080,y1: 490, x2: 1205, y2: 680 },
  leds: [ { x1: 445, y1: 238, x2: 515, y2: 300 },
          { x1: 608, y1: 238, x2: 680, y2: 300 },
          { x1: 770, y1: 238, x2: 840, y2: 300 } ],
  oled:   { x1: 305, y1: 365, x2: 975,  y2: 712 },
  touch: {
    P: { x1: 80,  y1: 1050, x2: 250,  y2: 1215 },
    Y: { x1: 265, y1: 1050, x2: 415,  y2: 1215 },
    T: { x1: 450, y1: 1050, x2: 605,  y2: 1215 },
    H: { x1: 620, y1: 1050, x2: 775,  y2: 1215 },
    O: { x1: 785, y1: 1050, x2: 940,  y2: 1215 },
    N: { x1: 955, y1: 1050, x2: 1220, y2: 1215 }
  }
};
var TOUCH_NAMES = ['P', 'Y', 'T', 'H', 'O', 'N'];

/* ---------------- 状态 ---------------- */
var S = null; // 每次 init 重建
function freshState() {
  return {
    root: null, token: '',
    aDown: false, bDown: false,
    touchDown: { P: false, Y: false, T: false, H: false, O: false, N: false },
    lightVal: 2000, lightRandom: false,
    soundVal: 1000, soundRandom: false,
    oledCells: blankCells(), oledFill: 0, accel: { x: 0, y: 0, z: 1 }, leds: [null, null, null],
    running: false, stopFlag: false, curLine: 0,
    soundOn: true, audioBlocked: false, lastTone: { freq: 523, ms: 200 },
    unsupSaid: {}, startTs: 0,
    els: {}
  };
}

/* ---------------- 小工具 ---------------- */
function el(tag, cls, style) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (style) for (var k in style) e.style[k] = style[k];
  return e;
}
function pct(v, total) { return (v / total * 100) + '%'; }
function hotStyle(b) {
  return { position: 'absolute', left: pct(b.x1, BOARD_W), top: pct(b.y1, BOARD_H),
           width: pct(b.x2 - b.x1, BOARD_W), height: pct(b.y2 - b.y1, BOARD_H) };
}
function delay(ms) {
  return new Promise(function (resolve, reject) {
    var t0 = Date.now();
    (function step() {
      if (S.stopFlag) { reject({ __stop: true }); return; }
      if (Date.now() - t0 >= ms) resolve(); else setTimeout(step, Math.min(25, ms));
    })();
  });
}

/* ---------------- 日志 ---------------- */
function log(msg, color) {
  var c = S.els.console; if (!c) return;
  var line = el('div', null, { color: color || '#e6edf3', whiteSpace: 'pre-wrap', wordBreak: 'break-all' });
  line.textContent = msg;
  c.appendChild(line);
  c.scrollTop = c.scrollHeight;
}
function simNote(msg) {
  if (!S || !S.els || !S.els.note) return;
  S.notes = S.notes || {};
  if (S.notes[msg]) return; S.notes[msg] = 1;
  var box = S.els.note; box.style.display = 'block';
  var d = el('div'); d.textContent = '⚠️ ' + msg; box.appendChild(d);
}
function logSkip(what) {
  log('⊘ 跳过：' + what + '（仿真暂不支持）', '#e3b341');
  simNote('这个程序用到了「' + what + '」，仿真里做不了，已经跳过（真掌控板上有这个功能）。');
}
function unsupOnce(what, ret) {
  if (!S.unsupSaid[what]) { S.unsupSaid[what] = 1; logSkip(what); }
  return ret;
}

function fireErr(msg) {
  if (S && S.opts && typeof S.opts.onError === 'function') { try { S.opts.onError(msg); } catch (e) {} }
}

/* ---------------- 硬件模拟对象 ---------------- */
/* 128×64 屏幕按「字符格子」存：16 列 × 4 行，每格 8×16 像素。
   汉字（宽字符）占 2 格，英文数字标点占 1 格，和真板子 oled.DispChar 的位置一致。 */
function blankCells() {
  var rows = [];
  for (var r = 0; r < 4; r++) { var row = []; for (var c = 0; c < 16; c++) row.push(''); rows.push(row); }
  return rows;
}
function charCells(ch) { return ch.codePointAt(0) > 255 ? 2 : 1; }
function oledWrite(text, x, y) {
  var row = Math.max(0, Math.min(3, Math.round(y / 16)));
  var col = Math.max(0, Math.min(15, Math.round(x / 8)));
  var chars = Array.from ? Array.from(String(text)) : String(text).split('');
  var cells = S.oledCells[row];
  for (var i = 0; i < chars.length; i++) {
    var ch = chars[i];
    var w = charCells(ch);
    if (col >= 16) break;
    for (var k = 0; k < w; k++) { if (col + k < 16) cells[col + k] = (k === 0 ? ch : ''); }
    col += w;
  }
  renderOled();
}
function drawOledChar(ctx, ch, px, py) {
  if (!ch) return;
  if (ch.codePointAt(0) > 255) {
    ctx.font = '16px "PingFang SC","Microsoft YaHei",sans-serif';
    ctx.fillText(ch, px, py);
  } else {
    ctx.font = 'bold 15px Consolas,monospace';
    var w = ctx.measureText(ch).width || 8;
    ctx.save();
    ctx.translate(px, py + 1);
    ctx.scale(Math.min(1, 8 / w), 1);
    ctx.fillText(ch, 0, 0);
    ctx.restore();
  }
}
function renderOled() {
  var cv = S.els.oled; if (!cv) return;
  var ctx = cv.getContext('2d');
  ctx.fillStyle = S.oledFill ? '#fff' : '#000';
  ctx.fillRect(0, 0, 128, 64);
  ctx.fillStyle = S.oledFill ? '#000' : '#fff';
  ctx.textBaseline = 'top';
  for (var r = 0; r < 4; r++) {
    for (var c = 0; c < 16; c++) {
      var ch = S.oledCells[r][c];
      if (ch) { try { drawOledChar(ctx, ch, c * 8, r * 16); } catch (e) {} }
    }
  }
}
function makeOled() {
  var target = {
    DispChar: async function (t, x, y) {
      oledWrite(t === undefined || t === null ? '' : String(t), Number(x) || 0, Number(y) || 0);
    },
    show: async function () { renderOled(); },
    fill: async function (v) {
      S.oledFill = Number(v) === 0 ? 0 : 1;
      S.oledCells = blankCells();
      renderOled();
    }
  };
  return new Proxy(target, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { return unsupOnce('oled.' + String(k)); };
    }
  });
}
function makeRgb() {
  var arr = [null, null, null];
  arr.write = async function () { renderLeds(); };
  return new Proxy(arr, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { return unsupOnce('rgb.' + String(k)); };
    },
    set: function (t, k, v) { t[k] = v; return true; }
  });
}
function renderLeds() {
  for (var i = 0; i < 3; i++) {
    var d = S.els['led' + i]; if (!d) continue;
    var v = S.els.rgbArr ? S.els.rgbArr[i] : null;
    if (v && Array.isArray(v) && v.length >= 3) {
      var c = 'rgb(' + (v[0] | 0) + ',' + (v[1] | 0) + ',' + (v[2] | 0) + ')';
      d.style.background = c;
      d.style.boxShadow = '0 0 14px 4px ' + c;
    } else {
      d.style.background = 'rgba(255,255,255,0.85)';
      d.style.boxShadow = 'none';
    }
  }
}
function makeButton(getDown) {
  return new Proxy({ value: async function () { return getDown() ? 0 : 1; } }, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { return unsupOnce('按键方法 ' + String(k)); };
    }
  });
}
function makeTouch(name) {
  return new Proxy({
    is_pressed: async function () { return !!S.touchDown[name]; },
    is_touched: async function () { return !!S.touchDown[name]; }
  }, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { return unsupOnce('touchPad_' + name + '.' + String(k)); };
    }
  });
}
function makeSensor(kind) {
  return new Proxy({
    read: async function () {
      if (kind === 'light') {
        if (S.lightRandom) return Math.floor(Math.random() * 4096);
        return S.lightVal | 0;
      }
      if (S.soundRandom) return Math.floor(Math.random() * 4096);
      return S.soundVal | 0;
    }
  }, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { return unsupOnce('传感器方法 ' + String(k)); };
    }
  });
}
var NOTE_FREQ = { C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5, 'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11 };
var BUILTIN_SOUNDS = { BA_DING: [800, 250], DADADADUM: [392, 600], ENTERTAINER: [523, 500], PRELUDE: [440, 500], ODE: [392, 600] };
/* 掌控板 music 模块自带的音效名字（都能响，给个声音 + 中文名） */
var SOUND_CN = {
  BA_DING: '叮咚', DADADADUM: '噔噔噔', ENTERTAINER: '娱乐者', PRELUDE: '前奏曲', ODE: '欢乐颂',
  NYAN: '彩虹猫', RINGTONE: '铃声', FUNK: '放克', BLUES: '蓝调', BIRTHDAY: '生日快乐',
  WEDDING: '婚礼进行曲', FUNERAL: '葬礼进行曲', PUNCHLINE: '俏皮话', BADDY: '坏蛋来了', CHASE: '追逐',
  WAWAWAWAA: '哇哇哇', JUMP_UP: '跳上去', JUMP_DOWN: '跳下去', POWER_UP: '开机', POWER_DOWN: '关机'
};
function noteFreq(name) {
  var m = /^([A-G]#?)(\d)$/.exec(String(name).trim());
  if (!m) return 0;
  return 440 * Math.pow(2, (NOTE_FREQ[m[1]] + (Number(m[2]) - 4) * 12 - 9) / 12);
}
var AC = null, OSCS = [];
function ensureAC() {
  if (AC) return AC;
  try {
    var Ctx = global.AudioContext || global.webkitAudioContext;
    if (!Ctx) return null;
    AC = new Ctx();
    return AC;
  } catch (e) { return null; }
}
/* 浏览器不让网页自己放声音，要在用户点一下之后才能解锁 */
function unlockAudio() {
  var c = ensureAC(); if (!c) return false;
  try { if (c.state === 'suspended' && c.resume) c.resume(); } catch (e) {}
  return true;
}
function hardStop() {
  for (var i = 0; i < OSCS.length; i++) { try { OSCS[i].stop(); } catch (e) {} }
  OSCS = [];
}
/* 放一声：返回 ok=放出来了 / off=静音中 / blocked=被浏览器拦住 / na=设备放不出 */
function beep(freq, ms) {
  try {
    if (!freq) return 'ok';
    if (S && S.soundOn === false) return 'off';
    var c = ensureAC();
    if (!c) return 'na';
    if (c.state === 'suspended' && c.resume) { try { c.resume(); } catch (e) {} }
    var o = c.createOscillator(), g = c.createGain();
    o.type = 'square';
    o.frequency.value = freq;
    g.gain.value = 0.04;
    o.connect(g); g.connect(c.destination);
    var t0 = c.currentTime;
    o.start(t0);
    o.stop(t0 + Math.max(0.03, (ms || 100) / 1000));
    OSCS.push(o);
    (function (osc) { osc.onended = function () { var i = OSCS.indexOf(osc); if (i >= 0) OSCS.splice(i, 1); }; })(o);
    if (S) { S.lastTone = { freq: freq, ms: ms || 100 }; }
    if (c.state === 'suspended') { if (S) S.audioBlocked = true; return 'blocked'; }
    if (S) S.audioBlocked = false;
    return 'ok';
  } catch (e) { return 'na'; }
}
/* 声音没放出来时，用学生看得懂的话说清楚（每种情况每次运行只说一次） */
function afterSound(res) {
  if (!S) return;
  if (res === 'blocked') {
    if (!S.unsupSaid.sndBlocked) {
      S.unsupSaid.sndBlocked = 1;
      log('🔇 浏览器把声音拦住了。点一下仿真区右上角的 🔊 喇叭图标，再点「运行仿真」就能听到', '#e3b341');
    }
  } else if (res === 'na') {
    if (!S.unsupSaid.sndNa) {
      S.unsupSaid.sndNa = 1;
      log('🔇 这台设备放不出声音，但蜂鸣器要响什么，上面的文字已经写出来了（真掌控板上会真的响）', '#e3b341');
    }
  } else if (res === 'off') {
    if (!S.unsupSaid.sndOff) {
      S.unsupSaid.sndOff = 1;
      log('🔇 现在是静音，只显示文字不出声（点右上角的 🔊 喇叭图标可以打开声音）', '#e3b341');
    }
  }
  setSpkIcon();
}
function setSpkIcon() {
  if (!S || !S.els || !S.els.spk) return;
  var on = S.soundOn && !S.audioBlocked;
  S.els.spk.textContent = on ? '🔊' : '🔇';
  S.els.spk.title = on ? '声音开着，点一下可以静音'
    : (S.audioBlocked ? '声音被浏览器拦住了，点一下打开声音' : '现在是静音，点一下打开声音');
}
function makeMusic() {
  var t = {
    pitch: async function (freq, ms) {
      var f = Number(freq) || 0, d = Number(ms) || 100;
      log('♪ 蜂鸣器响：' + f + 'Hz，' + (Math.round(d) / 1000) + ' 秒', '#d2a8ff');
      afterSound(beep(f, d));
      await delay(Math.min(d > 0 ? d : 100, 3000));
    },
    play: async function (melody, duration) {
      var str = String(melody === undefined || melody === null ? '' : melody);
      if (SOUND_CN[str]) {
        log('♪ 蜂鸣器播放音效：' + SOUND_CN[str] + '（' + str + '）', '#d2a8ff');
        var bs = BUILTIN_SOUNDS[str] || [523, 300];
        afterSound(beep(bs[0], bs[1]));
        await delay(bs[1]);
        return;
      }
      log('♪ 蜂鸣器播放：' + str, '#d2a8ff');
      var tokens = str.split(/\s+/);
      for (var i = 0; i < tokens.length; i++) {
        var tk = tokens[i]; if (!tk) continue;
        var p = tk.split(':');
        var f = noteFreq(p[0]);
        var beats = Number(p[1] || 4) || 4;
        var ms = Math.round(500 * (4 / beats));
        if (f) {
          log('  ♪ 音符 ' + p[0] + '（' + Math.round(f) + 'Hz，' + (ms / 1000) + ' 秒）', '#d2a8ff');
          afterSound(beep(f, ms));
        }
        await delay(Math.min(ms, 2000));
      }
    },
    stop: function () { hardStop(); log('♪ 蜂鸣器停止发声', '#d2a8ff'); },
    reset: function () { hardStop(); },
    set_tempo: function () { return undefined; },
    get_tempo: function () { return 4; }
  };
  Object.keys(SOUND_CN).forEach(function (n) { t[n] = n; });
  return new Proxy(t, {
    get: function (tt, k) {
      if (k in tt) return tt[k];
      return function () {
        var key = 'music.' + String(k);
        if (S && !S.unsupSaid[key]) {
          S.unsupSaid[key] = 1;
          log('♪ 蜂鸣器的 ' + String(k) + ' 这个用法仿真里做不了，已经跳过（真掌控板上照常生效）', '#e3b341');
        }
        return undefined;
      };
    }
  });
}
function makeAccel() {
  return new Proxy({
    get_x: async function () { return S.accel.x; },
    get_y: async function () { return S.accel.y; },
    get_z: async function () { return S.accel.z; }
  }, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { return unsupOnce('加速度传感器方法 ' + String(k)); };
    }
  });
}
function makeUrequests() {
  function wrap(resp) {
    return {
      status_code: resp.status, status: resp.status, text: resp.text,
      json: function () { try { return JSON.parse(resp.text); } catch (e) { return {}; } },
      close: function () {}, content: resp.text
    };
  }
  return new Proxy({
    get: async function (url) {
      simNote('这个程序在联网取数据：仿真里由平台代为联网，能看到真实结果；真掌控板必须先连上 WiFi 才能联网。');
      log('⇢ 联网 GET ' + url, '#79c0ff');
      try { var r = await simFetch(url, 'GET'); log('⇠ ' + r.status + '（' + r.text.length + ' 字节）', '#79c0ff'); return wrap(r); }
      catch (e) { log('✕ 联网失败：' + e.message, '#ff7b72'); return wrap({ status: -1, text: '' }); }
    },
    post: async function (url, opts) {
      simNote('这个程序在联网取数据：仿真里由平台代为联网，能看到真实结果；真掌控板必须先连上 WiFi 才能联网。');
      log('⇢ 联网 POST ' + url, '#79c0ff');
      var data = opts && opts.json !== undefined ? opts.json : (opts && opts.data !== undefined ? opts.data : null);
      try { var r = await simFetch(url, 'POST', data); log('⇠ ' + r.status, '#79c0ff'); return wrap(r); }
      catch (e) { log('✕ 联网失败：' + e.message, '#ff7b72'); return wrap({ status: -1, text: '' }); }
    }
  }, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { return unsupOnce('urequests.' + String(k)); };
    }
  });
}
function simFetch(url, method, data) {
  return fetch('/api/sim/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Stu-Token': S.token },
    body: JSON.stringify({ url: String(url), method: method, data: data })
  }).then(function (r) { return r.json(); }).then(function (j) {
    if (!j.ok) throw new Error(j.error || '代理失败');
    return { status: j.status, text: j.text };
  });
}
/* WiFi：仿真环境里连不上 WiFi（网页里没有 WiFi 模块，在家打开的电脑/手机也连不到掌控板的 WiFi）。
   调用时会明确提示「WiFi 连不上」，连 WiFi 的方法统一返回 false / 未连接状态。 */
function makeWifiShim() {
  function noWifi() {
    log('✕ WiFi 连不上：仿真环境里没有 WiFi 模块（真掌控板也要连上家里的 WiFi 才能用）', '#ff7b72');
    simNote('这个程序用了 WiFi 功能：仿真里连不上 WiFi（在家的电脑/手机上也没法模拟连 WiFi），WiFi 相关的部分会跳过。真掌控板连上家里的 WiFi 后才能用。');
  }
  var sta = {
    isconnected: function () { return false; },
    status: function () { return 1; },
    ifconfig: function () { return ''; }
  };
  return new Proxy({
    connectWiFi: async function (ssid, pwd) {
      log('📶 正在连 WiFi：' + String(ssid || '') + ' …', '#79c0ff');
      await delay(300);
      noWifi();
      return false;
    },
    disconnect: async function () { log('📶 WiFi 已断开（仿真）', '#79c0ff'); },
    sta: sta,
    config: function () {},
    active: function () { return true; }
  }, {
    get: function (t, k) {
      if (k in t) return t[k];
      return function () { noWifi(); return false; };
    }
  });
}
function makeWifiModule() {
  var shim = makeWifiShim();
  function w() { return shim; }
  w.connectWiFi = function (ssid, pwd) { return shim.connectWiFi(ssid, pwd); };
  w.disconnect = function () { return shim.disconnect(); };
  w.sta = shim.sta;
  return w;
}
/* Python 的 "%d" % x / "%d %s" % (a, b) 字符串格式化 */
function pyFormat(fmt, args) {
  var list = Array.isArray(args) ? args.slice() : [args];
  var i = 0;
  return String(fmt === undefined || fmt === null ? '' : fmt).replace(/%(%|[-+0 ]?\d*(?:\.\d+)?[sdifxXr])/g, function (m, spec) {
    if (spec === '%') return '%';
    var v = list[i++];
    var conv = spec.charAt(spec.length - 1);
    if (conv === 'd' || conv === 'i') { var n = Number(v); return String(isNaN(n) ? 0 : Math.trunc(n)); }
    if (conv === 'f') {
      var mm = /\.(\d+)/.exec(spec);
      var prec = mm ? Number(mm[1]) : 6;
      var fv = Number(v); if (isNaN(fv)) fv = 0;
      return fv.toFixed(prec);
    }
    if (conv === 'x') { var xv = Number(v); return (isNaN(xv) ? 0 : xv).toString(16); }
    if (conv === 'X') { var xv2 = Number(v); return (isNaN(xv2) ? 0 : xv2).toString(16).toUpperCase(); }
    if (conv === 'r') { try { return JSON.stringify(v); } catch (e) { return String(v); } }
    return String(v === undefined ? '' : v);
  });
}

/* 按顶层逗号拆分参数（忽略括号里的逗号）：a, b(c, d) → ['a', 'b(c, d)'] */
function splitTop(txt) {
  var out = [], depth = 0, cur = '';
  for (var i = 0; i < txt.length; i++) {
    var c = txt.charAt(i);
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}
/* Python 的整除 a // b → Math.floor(a / b)，按括号配对找左右操作数 */
function fixIntDiv(s) {
  var guard = 0;
  while (s.indexOf('//') >= 0 && guard++ < 20) {
    var i = s.indexOf('//');
    var j = i + 2;
    while (j < s.length && s.charAt(j) === ' ') j++;
    var rEnd = j;
    if (s.charAt(j) === '(') {
      var d = 0;
      for (; rEnd < s.length; rEnd++) {
        var c = s.charAt(rEnd);
        if (c === '(') d++;
        else if (c === ')') { d--; if (d === 0) { rEnd++; break; } }
      }
    } else {
      while (rEnd < s.length && /[\w.\[\]()$]/.test(s.charAt(rEnd))) rEnd++;
    }
    var k = i - 1;
    while (k >= 0 && s.charAt(k) === ' ') k--;
    var lStart = k + 1;
    if (s.charAt(k) === ')') {
      var d2 = 0;
      for (var t = k; t >= 0; t--) {
        var c2 = s.charAt(t);
        if (c2 === ')') d2++;
        else if (c2 === '(') { d2--; if (d2 === 0) { lStart = t; break; } }
      }
    } else {
      while (k >= 0 && /[\w.\[\]$]/.test(s.charAt(k))) k--;
      lStart = k + 1;
    }
    var L = s.slice(lStart, i).trim();
    var R = s.slice(j, rEnd).trim();
    if (!L || !R) break;
    s = s.slice(0, lStart) + 'Math.floor(' + L + ' / ' + R + ')' + s.slice(rEnd);
  }
  return s;
}

/* ---------------- MicroPython → JS 转换器 ---------------- */
function convert(src) {
  var lines = String(src).split('\n');
  var out = [];
  var stack = [];      // 块头缩进栈
  var vars = {};       // 需声明的变量
  var fns = {};

  function indentOf(line) {
    var n = 0;
    for (var i = 0; i < line.length; i++) {
      if (line[i] === ' ') n++;
      else if (line[i] === '\t') n += 4;
      else break;
    }
    return n;
  }

  function convertExpr(s0) {
    /* 1. 字符串字面量先占位保护，防止里面的 and/or/True 等被误转换 */
    var strs = [];
    var s = ' ' + s0.replace(/(f?"(?:[^"\\\n]|\\.)*"|f?'(?:[^'\\\n]|\\.)*')/g, function (m) {
      strs.push(m); return '\u0001S' + (strs.length - 1) + '\u0001';
    }) + ' ';
    /* 1.2 去掉行尾 # 注释（字符串已经占位保护，不会误伤） */
    s = s.replace(/#[^\n]*$/, '');
    /* 1.3 urequests 的 timeout= 参数（网页代理超时另有控制，直接去掉） */
    s = s.replace(/(urequests\.(?:get|post)\s*\([^()]*?)\s*,\s*timeout\s*=\s*[\w.]+/g, '$1');
    /* 2. urequests.post(url, json=..., headers=...) → post(url, {json:..., headers:...}) */
    s = s.replace(/urequests\.post\s*\(\s*([^,()]+?)\s*,\s*json\s*=\s*(\{[^{}]*\}|\[[^\[\]]*\]|\u0001S\d+\u0001|[\w.]+)\s*(?:,\s*headers\s*=\s*(\{[^{}]*\}))?\s*\)/g,
      function (m, url, j, h) { return 'urequests.post(' + url.trim() + ', {json:' + j + (h ? ', headers:' + h : '') + '})'; });
    s = s.replace(/urequests\.post\s*\(\s*([^,()]+?)\s*,\s*data\s*=\s*([^,()]+?)\s*(?:,\s*headers\s*=\s*(\{[^{}]*\}))?\s*\)/g,
      function (m, url, d, h) { return 'urequests.post(' + url.trim() + ', {data:' + d.trim() + (h ? ', headers:' + h : '') + '})'; });
    s = s.replace(/urequests\.get\s*\(\s*([^,()]+?)\s*,\s*headers\s*=\s*(\{[^{}]*\})\s*\)/g,
      function (m, url, h) { return 'urequests.get(' + url.trim() + ', {headers:' + h + '})'; });
    /* 2.5 Python 的 is None / is not None（必须放在 not → ! 之前） */
    s = s.replace(/([\w.\]\)]+)\s+is\s+not\s+None\b/g, '($1 !== null)');
    s = s.replace(/([\w.\]\)]+)\s+is\s+None\b/g, '($1 === null)');
    /* 3. 关键字与运算符 */
    s = s.replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/\bNone\b/g, 'null');
    s = s.replace(/\band\b/g, '&&').replace(/\bor\b/g, '||').replace(/\bnot\b/g, '!');
    /* 4. 无参硬件调用（加括号防运算符优先级问题） */
    s = s.replace(/button_a\.value\(\s*\)/g, '(await button_a.value())');
    s = s.replace(/button_b\.value\(\s*\)/g, '(await button_b.value())');
    s = s.replace(/\btouchpad_([pyhton])\.is_(?:pressed|touched)\(\s*\)/gi, function (m, L) { return '(await touchPad_' + L.toUpperCase() + '.is_pressed())'; });
    s = s.replace(/light\.read\(\s*\)/g, '(await light.read())');
    s = s.replace(/sound\.read\(\s*\)/g, '(await sound.read())');
    s = s.replace(/accelerometer\.get_([xyz])\(\s*\)/g, '(await accelerometer.get_$1())');
    /* 5. 带参调用（规则只执行一次，不会自我重复） */
    s = s.replace(/\boled\.DispChar\s*\(/g, 'await oled.DispChar(');
    s = s.replace(/\boled\.show\s*\(/g, 'await oled.show(');
    s = s.replace(/\boled\.fill\s*\(/g, 'await oled.fill(');
    s = s.replace(/\brgb\.write\s*\(/g, 'await rgb.write(');
    s = s.replace(/\bmusic\.pitch\s*\(/g, 'await music.pitch(');
    s = s.replace(/\bmusic\.play\s*\(/g, 'await music.play(');
    s = s.replace(/\burequests\.get\s*\(/g, 'await urequests.get(');
    s = s.replace(/\burequests\.post\s*\(/g, 'await urequests.post(');
    /* wifi() / wifi.connectWiFi() 由注入的 wifi 函数对象直接提供，无需转换 */
    /* 6. sleep 系列：先占位，最后统一加 await（避免 time.sleep 转换链冲突） */
    s = s.replace(/\btime\.sleep_ms\s*\(/g, '__ASLPMS__(');
    s = s.replace(/\btime\.sleep\s*\(/g, '__ASLP__(');
    s = s.replace(/\bsleep_ms\s*\(/g, '__ASLPMS__(');
    s = s.replace(/\bsleep\s*\(/g, '__ASLP__(');
    /* 7. 常用内建函数 */
    s = s.replace(/\bstr\s*\(/g, 'String(');
    s = s.replace(/\bint\s*\(/g, '__int(');
    s = s.replace(/\bfloat\s*\(/g, 'Number(');
    s = s.replace(/\blen\s*\(/g, '__len(');
    s = s.replace(/\babs\s*\(/g, 'Math.abs(');
    s = s.replace(/\bmax\s*\(/g, 'Math.max(');
    s = s.replace(/\bmin\s*\(/g, 'Math.min(');
    s = s.replace(/\bround\s*\(/g, 'Math.round(');
    s = s.replace(/\bprint\s*\(/g, '__print(');
    s = s.replace(/\bticks_ms\s*\(\s*\)/g, 'ticks_ms()');
    /* 7.5 元组赋值 a = (1, 2, 3) → 数组；切片 text[0:8] → text.slice(0, 8) */
    s = s.replace(/(^|[^=!<>+\-*/])=\s*\(([^()]*,[^()]*)\)/g, '$1= [$2]');
    s = s.replace(/([A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff]*(?:\[[^\]]*\])?)\[\s*([^\[\]:]*?)\s*:\s*([^\[\]]*?)\s*\]/g, function (m, obj, a, b) {
      return obj + '.slice(' + (a ? a : '0') + ', ' + (b ? b : '') + ')';
    });
    /* 8. rgb[i] = (r,g,b) 元组 → 数组；整除 a // b */
    s = s.replace(/\brgb\[([^\]]+)\]\s*=\s*\(([^()]*)\)/g, 'rgb[$1] = [$2]');
    s = fixIntDiv(s);
    s = s.replace(/([\w.\]"'\u0001\)]+)\s*\/\/\s*([\w.\(\)"'\u0001]+)/g, 'Math.floor($1/$2)');
    /* 9. 还原 sleep await */
    s = s.replace(/__ASLPMS__\(/g, 'await sleep_ms(');
    s = s.replace(/__ASLP__\(/g, 'await sleep(');
    /* 10. 字符串还原（f-string → 模板字符串） */
    s = s.replace(/\u0001S(\d+)\u0001/g, function (m, i) {
      var raw = strs[Number(i)];
      if (raw.charAt(0) === 'f') {
        var inner = raw.slice(2, -1);
        return '`' + inner.replace(/\{\{|\}\}|\{([^{}]+)\}/g, function (mm, ph) {
          if (mm === '{{') return '{';
          if (mm === '}}') return '}';
          var m2 = /^([^{}]+?):([^{}]+)$/.exec(ph);
          if (m2) {
            var ex = m2[1].trim(), sp = m2[2].trim();
            var conv = 'f';
            if (/[dxX]/.test(sp)) conv = sp.charAt(sp.length - 1);
            else if (/s/.test(sp)) conv = 's';
            var pyspec = '%' + sp.replace(/[doxXsf]$/, '') + conv;
            return '${__pyfmt(' + JSON.stringify(pyspec) + ', ' + ex + ')}';
          }
          return '${' + ph + '}';
        }) + '`';
      }
      return raw;
    });
    /* 11. 字符串 % 格式化："%d" % x / "%d %s" % (a, b) → __pyfmt(格式, 参数) */
    s = s.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*%\s*\(([^()]*)\)/g, '__pyfmt($1, [$2])');
    s = s.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*%\s*([A-Za-z_][\w.]*(?:\([^()]*\))?(?:\[[^\]]*\])?|\d+(?:\.\d+)?|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')/g, '__pyfmt($1, $2)');
    /* 12. 函数参数里的元组字面量：f((255, 0, 0)) → f([255, 0, 0]) */
    s = s.replace(/([A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff]*)\s*\(\s*\(([^()]*,[^()]*)\)/g, '$1([$2]');
    return s.trim();
  }

  for (var ln = 0; ln < lines.length; ln++) {
    var raw = lines[ln];
    var body = raw.replace(/\s+$/, '');
    var noIndent = body.replace(/^[\s\t]+/, '');
    if (noIndent === '' || noIndent.indexOf('#') === 0) { out.push(''); continue; }
    // 文档字符串行 """说明""" 直接跳过（不是要执行的东西）
    if (/^("""|''')/.test(noIndent)) { out.push(''); continue; }

    // 删除 import 行（保持行数不变）
    if (/^(from\s+\S+\s+import\s+\S+|import\s+\S+)/.test(noIndent)) { out.push(''); continue; }

    var ind = indentOf(body);
    while (stack.length && ind <= stack[stack.length - 1]) { stack.pop(); out.push('}'); }

    var js = convertExpr(noIndent);
    var lineNo = ln + 1;
    var isBlock = false;

    var m;
    var noLineNo = false;   // elif/else/except/finally 不能挂 __line 前缀（会打断 if/try 链）
    if ((m = /^if\s+(.+):$/.exec(js))) { js = 'if (' + m[1] + ') {'; isBlock = true; }
    else if ((m = /^elif\s+(.+):$/.exec(js))) { js = 'else if (' + m[1] + ') {'; isBlock = true; noLineNo = true; }
    else if (/^else\s*:$/.test(js)) { js = 'else {'; isBlock = true; noLineNo = true; }
    else if ((m = /^while\s+(.+):$/.exec(js))) { js = 'while (' + m[1] + ') { await __tick();'; isBlock = true; }
    else if ((m = /^for\s+([A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff]*)\s+in\s+range\((.*)\):$/.exec(js))) {
      var v = m[1], arg = splitTop(m[2]);
      var start = '0', end = arg[0], step = '1';
      if (arg.length === 2) { start = arg[0]; end = arg[1]; }
      else if (arg.length >= 3) { start = arg[0]; end = arg[1]; step = arg[2]; }
      js = 'for (let ' + v + ' = ' + start + '; ' + v + ' < ' + end + '; ' + v + ' += ' + step + ') { await __tick();';
      isBlock = true;
    }
    else if ((m = /^def\s+([^\s(]+)\s*\(([^)]*)\)\s*:$/.exec(js))) {
      js = 'async function ' + m[1] + '(' + m[2] + ') {';
      fns[m[1]] = true; isBlock = true;
    }
    else if ((m = /^try\s*:$/.exec(js))) { js = 'try {'; isBlock = true; }
    else if ((m = /^except\s+.*\bas\s+([A-Za-z_]\w*)\s*:$/.exec(js))) { js = 'catch (' + m[1] + ') {'; isBlock = true; noLineNo = true; }
    else if (/^except(\s+.*)?\s*:$/.test(js)) { js = 'catch (__e) {'; isBlock = true; noLineNo = true; }
    else if (/^finally\s*:$/.test(js)) { js = 'finally {'; isBlock = true; noLineNo = true; }

    // 收集变量声明（赋值 / 增强赋值；排除硬件对象与注入环境名，防重复声明）
    var asg = /^([A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff]*)\s*(?:=(?![=><!])|[+\-*/%]=)/.exec(noIndent);
    if (asg && !fns[asg[1]] && !/^(rgb|oled|button_a|button_b|light|sound|music|urequests|touch[Pp]ad_[PYTHONpyhton]|sleep|sleep_ms|ticks_ms|ticks_diff|String|Number|Math|JSON)$/.test(asg[1])) {
      vars[asg[1]] = true;
    }

    out.push((noLineNo ? '' : '__line(' + lineNo + '); ') + js);
    if (isBlock) stack.push(ind);
  }
  while (stack.length) { stack.pop(); out.push('}'); }

  /* 自定义函数都转成了 async function，调用处要补 await，否则拿到的是 Promise */
  var fnNames = Object.keys(fns);
  if (fnNames.length) {
    var callRe = /([A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff]*)\s*\(/g;
    for (var i2 = 0; i2 < out.length; i2++) {
      var L = out[i2];
      if (L.indexOf('async function ') >= 0) continue;
      out[i2] = L.replace(callRe, function (mm, name, off, str) {
        if (!Object.prototype.hasOwnProperty.call(fns, name)) return mm;
        if (off > 0 && str.charAt(off - 1) === '.') return mm;
        if (off >= 6 && str.substr(off - 6, 6) === 'await ') return mm;
        return 'await ' + name + '(';
      });
    }
  }

  var decl = Object.keys(vars).map(function (v) { return 'let ' + v + ';'; }).join(' ');
  return { code: (decl + '\n' + out.join('\n')).replace(/await\s+await\s+/g, 'await ') };
}

/* ---------------- 运行控制 ---------------- */
function run(code) {
  if (S.running) { log('已在运行中，先点「停止仿真」', '#e3b341'); return; }
  if (!code || !code.trim()) { log('还没有代码。先到「代码」页生成一份吧', '#e3b341'); return; }
  resetBoard();
  S.els.console.innerHTML = '';
  S.notes = {};
  delete S.unsupSaid.sndBlocked; delete S.unsupSaid.sndOff; delete S.unsupSaid.sndNa;
  if (S.els.note) { S.els.note.innerHTML = ''; S.els.note.style.display = 'none'; }
  log('▶ 开始仿真运行…', '#d2a8ff');

  var converted;
  try { converted = convert(code); }
  catch (e) { log('✕ 代码转换失败：' + e.message, '#ff7b72'); fireErr('代码转换失败：' + e.message); return; }

  var env = {
    oled: makeOled(),
    rgb: null,
    button_a: makeButton(function () { return S.aDown; }),
    button_b: makeButton(function () { return S.bDown; }),
    light: makeSensor('light'),
    sound: makeSensor('sound'),
    music: makeMusic(),
    accelerometer: makeAccel(),
    wifi: makeWifiModule(),
    urequests: makeUrequests(),
    sleep: async function (sec) { await delay(Number(sec) * 1000); },
    sleep_ms: async function (ms) { await delay(Number(ms)); },
    ticks_ms: function () { return Date.now() - S.startTs; },
    ticks_diff: function (a, b) { return a - b; },
    __print: function () {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) {
        var v = arguments[i];
        parts.push(typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
      log(parts.join(' '));
    },
    __tick: async function () {
      if (S.stopFlag) throw { __stop: true };
      updateSensorPanel();
      await delay(8);
    },
    __line: function (n) { S.curLine = n; },
    __len: function (x) { return (x == null) ? 0 : (x.length !== undefined ? x.length : 0); },
    __int: function (x) { var n = parseInt(x, 10); return isNaN(n) ? 0 : n; },
    __unsupRet: function (what, ret) { return unsupOnce(what, ret); },
    __pyfmt: pyFormat,
    __wifiShim: makeWifiShim
  };
  env.rgb = makeRgb();
  S.els.rgbArr = env.rgb;
  TOUCH_NAMES.forEach(function (n) { env['touchPad_' + n] = makeTouch(n); env['touchpad_' + n.toLowerCase()] = env['touchPad_' + n]; });

  var paramNames = Object.keys(env);
  var paramVals = paramNames.map(function (k) { return env[k]; });

  var fn;
  try {
    fn = Function.apply(null, paramNames.concat(['"use strict"; return (async function () {\n' + converted.code + '\n});']));
  } catch (e) {
    log('✕ 代码里有仿真看不懂的写法：' + e.message, '#ff7b72');
    log('  提示：可以尝试在「代码」页重新生成，或让老师帮忙看看', '#8b949e');
    fireErr('代码写法错误：' + e.message);
    return;
  }

  S.running = true; S.stopFlag = false; S.startTs = Date.now();
  setRunningUI(true);

  var asyncFn = fn.apply(null, paramVals);
  asyncFn().then(function () {
    log('■ 程序运行结束', '#d2a8ff');
  }).catch(function (e) {
    if (e && e.__stop) { log('■ 已手动停止', '#d2a8ff'); }
    else {
      var msg = (e && e.message) ? e.message : String(e);
      log('✕ 运行出错（第 ' + S.curLine + ' 行附近）：' + msg, '#ff7b72');
      if (/is not defined/.test(msg)) {
        log('  这句用了仿真不认识的东西，真板子上可能没问题', '#8b949e');
        simNote('程序里有一句 ' + msg + '，仿真里不认识这个功能，所以没法仿真这一步（真掌控板上可能有这个功能）。');
      }
      if (typeof S.opts.onError === 'function') { try { S.opts.onError('运行出错（第 ' + S.curLine + ' 行附近）：' + msg); } catch (e2) {} }
    }
  }).finally(function () {
    S.running = false;
    setRunningUI(false);
    updateSensorPanel();
  });
}

function stop() {
  if (!S.running) return;
  S.stopFlag = true;
}
function reset() {
  S.stopFlag = true;
  resetBoard();
  S.els.console.innerHTML = '';
  log('↺ 已重置，点「运行仿真」重新开始', '#8b949e');
}
function resetBoard() {
  S.oledCells = blankCells();
  S.oledFill = 0;
  if (S.els.rgbArr) { S.els.rgbArr[0] = null; S.els.rgbArr[1] = null; S.els.rgbArr[2] = null; }
  renderOled(); renderLeds();
}
function setRunningUI(on) {
  var b = S.els.btnRun; if (!b) return;
  b.disabled = on;
  b.style.opacity = on ? 0.5 : 1;
  b.textContent = on ? '运行中…' : '▶ 运行仿真';
}

/* ---------------- 传感器设置浮层 ---------------- */
function openSensorPanel(kind, anchorEl) {
  closeSensorPanel();
  var isLight = kind === 'light';
  var panel = el('div', 'sim-sensor-panel', {
    position: 'absolute', zIndex: 30, background: '#fff', borderRadius: '12px',
    boxShadow: '0 4px 20px rgba(0,0,0,0.25)', padding: '14px 16px', width: '210px',
    fontSize: '13px', color: '#333'
  });
  var title = el('div', null, { fontWeight: '600', marginBottom: '8px' });
  title.textContent = isLight ? '☀ 光线传感器' : '🎤 声音传感器';
  panel.appendChild(title);

  var valLabel = el('div', null, { marginBottom: '6px', color: '#f08c1e', fontWeight: '700', fontSize: '16px' });
  var slider = el('input');
  slider.type = 'range'; slider.min = 0; slider.max = 4095;
  slider.value = isLight ? S.lightVal : S.soundVal;
  slider.style.width = '100%';
  var rndRow = el('label', null, { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px', cursor: 'pointer' });
  var rnd = el('input'); rnd.type = 'checkbox';
  rnd.checked = isLight ? S.lightRandom : S.soundRandom;
  rndRow.appendChild(rnd);
  rndRow.appendChild(document.createTextNode('每次随机取值'));
  function showVal() { valLabel.textContent = '当前值：' + slider.value + (rnd.checked ? '（随机中）' : ''); }
  slider.oninput = function () {
    if (isLight) S.lightVal = Number(slider.value); else S.soundVal = Number(slider.value);
    showVal(); updateSensorPanel();
  };
  rnd.onchange = function () {
    if (isLight) S.lightRandom = rnd.checked; else S.soundRandom = rnd.checked;
    showVal();
  };
  showVal();
  panel.appendChild(valLabel);
  panel.appendChild(slider);
  panel.appendChild(rndRow);
  var tip = el('div', null, { marginTop: '8px', color: '#999', fontSize: '12px', lineHeight: '1.5' });
  tip.textContent = isLight ? '越亮数值越大（0~4095），程序运行时按这里的设置读数。' : '声音越大数值越大（0~4095），程序运行时按这里的设置读数。';
  panel.appendChild(tip);
  var closeBtn = el('button', null, { marginTop: '10px', width: '100%', padding: '6px', border: 'none', borderRadius: '8px', background: '#f08c1e', color: '#fff', cursor: 'pointer' });
  closeBtn.textContent = '完成';
  closeBtn.onclick = closeSensorPanel;
  panel.appendChild(closeBtn);

  var wrap = S.els.boardWrap;
  panel.style.right = '8px';
  panel.style.top = isLight ? '38%' : '38%';
  wrap.appendChild(panel);
  S.els.sensorPanel = panel;
  setTimeout(function () {
    document.addEventListener('click', outsideClose, true);
  }, 0);
}
function outsideClose(e) {
  var p = S.els.sensorPanel;
  if (p && !p.contains(e.target)) closeSensorPanel();
}
function closeSensorPanel() {
  if (S.els.sensorPanel) { S.els.sensorPanel.remove(); S.els.sensorPanel = null; }
  document.removeEventListener('click', outsideClose, true);
}
function updateSensorPanel() {
  if (S.els.lightValEl) S.els.lightValEl.textContent = S.lightRandom ? '随机' : S.lightVal;
  if (S.els.soundValEl) S.els.soundValEl.textContent = S.soundRandom ? '随机' : S.soundVal;
}

/* ---------------- 面板搭建 ---------------- */
function init(container, opts) {
  S = freshState();
  S.token = (opts && opts.token) || '';
  S.opts = opts || {};
  S.root = container;
  container.innerHTML = '';
  container.style.fontFamily = '"PingFang SC","Microsoft YaHei",sans-serif';

  /* 仿真提示条：有功能仿真不了时，直接显示在这里 */
  var noteBox = el('div', 'sim-note', { display: 'none', background: '#fff8e6', border: '1px solid #ffd98a', color: '#8a5a00',
    borderRadius: '10px', padding: '8px 12px', fontSize: '12.5px', lineHeight: '1.7', marginBottom: '8px' });
  container.appendChild(noteBox);
  S.els.note = noteBox;

  /* 玩法小字：放到最上面（原来运行按钮的位置） */
  var tip = el('div', null, { fontSize: '11.5px', color: '#8b949e', marginBottom: '6px', lineHeight: '1.55' });
  tip.textContent = '玩法：点住板子上 A/B 字母或黄钮 = 按下按键；点住底部金色字母 = 触摸；点左边麦克风、右边光线图标 = 设声音/光线数值；板子下面一排的 🧭 下拉框 = 倾斜板子；板子右上角 🔊 喇叭 = 开/关声音。';
  container.appendChild(tip);

  /* 控制条 */
  var bar = el('div', null, { display: 'flex', gap: '6px', marginTop: '8px', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'center' });
  var btnRun = el('button', 'sim-btn', btnStyle('#27ae60'));
  btnRun.textContent = '▶ 运行仿真';
  btnRun.onclick = function () { unlockAudio(); if (opts && opts.getCode) run(opts.getCode()); };
  var btnStop = el('button', 'sim-btn', btnStyle('#e05252'));
  btnStop.textContent = '■ 停止仿真';
  btnStop.onclick = stop;
  var btnReset = el('button', 'sim-btn', btnStyle('#7f8c9b'));
  btnReset.textContent = '↺ 重置';
  btnReset.onclick = reset;
  bar.appendChild(btnRun); bar.appendChild(btnStop); bar.appendChild(btnReset);

  var sensorInfo = el('div', null, { fontSize: '12px', color: '#8b949e', display: 'flex', gap: '10px' });
  var l1 = el('span'); l1.innerHTML = '☀ 光线: <b></b>';
  var l2 = el('span'); l2.innerHTML = '🎤 声音: <b></b>';
  S.els.lightValEl = l1.querySelector('b');
  S.els.soundValEl = l2.querySelector('b');
  sensorInfo.appendChild(l1); sensorInfo.appendChild(l2);
  bar.appendChild(sensorInfo);

  // 加速度（倾斜）模拟：选一个姿态，程序里的 accelerometer 读数就跟着变
  var accSel = el('select', null, { fontSize: '12px', padding: '3px 6px', borderRadius: '6px', border: '1px solid #ccc', color: '#555', background: '#fff' });
  [['平放', '0,0,1'], ['左倾', '-1,0,0'], ['右倾', '1,0,0'], ['前倾', '0,-1,0'], ['后倾', '0,1,0']].forEach(function (o) {
    var op = el('option'); op.value = o[1]; op.textContent = '🧭 ' + o[0];
    accSel.appendChild(op);
  });
  accSel.onchange = function () {
    var p = accSel.value.split(',');
    S.accel = { x: Number(p[0]), y: Number(p[1]), z: Number(p[2]) };
  };
  bar.appendChild(accSel);

  /* 板图区 */
  var bw = el('div', null, { position: 'relative', width: '100%', maxWidth: '380px', margin: '0 auto', userSelect: 'none' });
  var img = el('img');
  img.src = 'assets/board.png';
  img.style.width = '100%';
  img.style.display = 'block';
  img.draggable = false;
  bw.appendChild(img);

  /* 喇叭图标：点一下开/关声音（浏览器拦住声音时，点它也能打开） */
  var spk = el('button', null, { position: 'absolute', right: '4px', top: '4px', zIndex: 25,
    width: '32px', height: '32px', padding: '0', lineHeight: '1', borderRadius: '50%', border: 'none',
    background: 'rgba(255,255,255,0.9)', boxShadow: '0 2px 8px rgba(0,0,0,0.25)', cursor: 'pointer',
    fontSize: '17px' });
  spk.textContent = '🔊';
  spk.title = '声音开着，点一下可以静音';
  spk.onclick = function (e) { e.stopPropagation(); spkClick(); };
  bw.appendChild(spk);
  S.els.spk = spk;

  // OLED canvas
  var cv = el('canvas');
  cv.width = 128; cv.height = 64;
  var os = hotStyle(HOT.oled);
  for (var k in os) cv.style[k] = os[k];
  cv.style.imageRendering = 'pixelated';
  cv.style.background = 'transparent';
  bw.appendChild(cv);
  S.els.oled = cv;

  // RGB 灯
  HOT.leds.forEach(function (b, i) {
    var d = el('div');
    var st = hotStyle(b);
    for (var k in st) d.style[k] = st[k];
    d.style.position = 'absolute';
    d.style.borderRadius = '3px';
    d.style.background = 'rgba(255,255,255,0.0)';
    d.style.pointerEvents = 'none';
    d.style.transition = 'background 0.15s, box-shadow 0.15s';
    bw.appendChild(d);
    S.els['led' + i] = d;
  });

  // 按键热点
  function mkPress(b, onDown, onUp, cursor) {
    var d = el('div');
    var st = hotStyle(b);
    for (var k in st) d.style[k] = st[k];
    d.style.position = 'absolute';
    d.style.cursor = cursor || 'pointer';
    d.style.borderRadius = '10px';
    d.style.touchAction = 'none';
    var down = function (e) { e.preventDefault(); d.style.background = 'rgba(255,255,255,0.18)'; onDown(); };
    var up = function () { d.style.background = 'transparent'; onUp(); };
    d.addEventListener('mousedown', down);
    d.addEventListener('touchstart', down, { passive: false });
    d.addEventListener('mouseup', up);
    d.addEventListener('mouseleave', up);
    d.addEventListener('touchend', up);
    d.addEventListener('touchcancel', up);
    bw.appendChild(d);
    return d;
  }
  mkPress(HOT.btnA, function () { S.aDown = true; }, function () { S.aDown = false; });
  mkPress(HOT.btnB, function () { S.bDown = true; }, function () { S.bDown = false; });
  TOUCH_NAMES.forEach(function (n) {
    mkPress(HOT.touch[n], function () { S.touchDown[n] = true; }, function () { S.touchDown[n] = false; });
  });

  // 传感器热点（点击弹设置）
  function mkSensor(b, kind) {
    var d = el('div');
    var st = hotStyle(b);
    for (var k in st) d.style[k] = st[k];
    d.style.position = 'absolute';
    d.style.cursor = 'pointer';
    d.title = '点击设置数值';
    d.addEventListener('mouseenter', function () { d.style.outline = '2px dashed rgba(240,140,30,0.8)'; });
    d.addEventListener('mouseleave', function () { d.style.outline = 'none'; });
    d.addEventListener('click', function (e) { e.stopPropagation(); openSensorPanel(kind, d); });
    bw.appendChild(d);
  }
  mkSensor(HOT.mic, 'sound');
  mkSensor(HOT.light, 'light');

  S.els.boardWrap = bw;
  container.appendChild(bw);
  container.appendChild(bar);

  /* 控制台：如果页面传了共享终端 term 就写进去，否则自己建一个 */
  if (opts && opts.term) {
    S.els.console = opts.term;
  } else {
    var consTitle = el('div', null, { fontSize: '12px', color: '#8b949e', margin: '10px 0 4px' });
    consTitle.textContent = '仿真输出（板子打印 / 提示信息）';
    container.appendChild(consTitle);
    var cons = el('div', null, {
      background: '#0d1117', color: '#e6edf3', borderRadius: '10px', padding: '10px 12px',
      height: '130px', overflowY: 'auto', fontSize: '12px', fontFamily: 'Consolas,monospace', lineHeight: '1.7'
    });
    container.appendChild(cons);
    S.els.console = cons;
  }

  container.addEventListener('pointerdown', function () { unlockAudio(); }, { passive: true });

  updateSensorPanel();
  setSpkIcon();
  renderOled(); renderLeds();
  log('就绪。点「运行仿真」开始跑当前代码', '#8b949e');
}

/* 点喇叭图标：静音 / 打开声音（顺便放一声试听） */
function spkClick() {
  if (S.audioBlocked || !S.soundOn) {
    S.soundOn = true;
    var ok = unlockAudio();
    if (ok) {
      S.audioBlocked = false;
      delete S.unsupSaid.sndBlocked; delete S.unsupSaid.sndOff; delete S.unsupSaid.sndNa;
      log('🔊 声音打开了（再点「运行仿真」就能听到蜂鸣器响）', '#d2a8ff');
      var t = S.lastTone || { freq: 523, ms: 200 };
      if (beep(t.freq, t.ms) === 'blocked') log('🔇 还是被浏览器拦住：请先点一下页面空白处，再点这个 🔊 图标', '#e3b341');
    } else {
      log('🔇 这台设备放不出声音，蜂鸣器响的内容会用文字显示出来', '#e3b341');
    }
  } else {
    hardStop();
    S.soundOn = false;
    delete S.unsupSaid.sndBlocked; delete S.unsupSaid.sndOff; delete S.unsupSaid.sndNa;
    log('🔇 已经静音：蜂鸣器只显示文字，不出声', '#e3b341');
  }
  setSpkIcon();
}

function btnStyle(bg) {
  return { border: 'none', borderRadius: '8px', padding: '5px 12px', background: bg, color: '#fff',
           fontSize: '12.5px', cursor: 'pointer', fontWeight: '600' };
}

global.SIM = { init: init, run: run, stop: stop, reset: reset, _convert: convert };
})(window);
