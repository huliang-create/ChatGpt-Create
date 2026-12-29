/* =========================================================================
 * serial.js —— 掌控板串口通信（Web Serial API）
 * 纯浏览器本地运行，不经过服务器，零流量消耗。
 * 功能：识别串口 / 显示连接状态 / 把 main.py 写进板子并重启运行 / 实时读板子输出
 * 兼容：掌控板 2.0（ESP32 + CH340/CP2102），MicroPython 固件
 * ========================================================================= */
(function (root) {
  'use strict';

  var BAUD = 115200;
  var CHUNK_BYTES = 80;          // 每块字节数，控制在 REPL 输入缓冲区（约 256 字节）以内
  var CTRL_C = '\x03';
  var CTRL_A = '\x01';
  var CTRL_B = '\x02';
  var CTRL_D = '\x04';

  function MBSerial(opts) {
    opts = opts || {};
    this.port = null;
    this.writer = null;
    this.reader = null;
    this.connected = false;
    this._reading = false;
    this._buf = '';                                   // 协议匹配用缓冲区
    this._decoder = new TextDecoder('utf-8', { fatal: false });
    this.onStatus = opts.onStatus || function () {};
    this.onOutput = opts.onOutput || function () {};
    this.onError = opts.onError || function () {};
  }

  /* 浏览器是否支持 */
  MBSerial.isSupported = function () {
    return typeof navigator !== 'undefined' && !!navigator.serial;
  };

  var p = MBSerial.prototype;

  /* ---------- 基础工具 ---------- */
  p._sleep = function (ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  };

  p._status = function (state, info) {
    try { this.onStatus({ state: state, info: info || {} }); } catch (e) {}
  };

  /* 按 UTF-8 字节数分块，避免中文超缓冲区 */
  function chunkByBytes(str, maxBytes) {
    var out = [];
    var cur = '';
    var curLen = 0;
    for (var i = 0; i < str.length; i++) {
      var ch = str[i];
      var code = str.charCodeAt(i);
      // 处理代理对（emoji 等）
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
        ch = str.substr(i, 2);
        i++;
      }
      var b = new TextEncoder().encode(ch).length;
      if (curLen + b > maxBytes && cur) {
        out.push(cur);
        cur = '';
        curLen = 0;
      }
      cur += ch;
      curLen += b;
    }
    if (cur) out.push(cur);
    return out;
  }

  /* ---------- 连接 ---------- */
  p.connect = async function (forcePick) {
    if (!MBSerial.isSupported()) {
      throw new Error('当前浏览器不支持串口，请用 Chrome 或 Edge 打开本页');
    }
    if (this.connected) return true;
    this._status('connecting');

    var port = null;
    try {
      if (!forcePick) {
        var known = await navigator.serial.getPorts();
        if (known && known.length) port = known[0];   // 复用上次授权的板子
      }
      if (!port) port = await navigator.serial.requestPort();   // 弹窗让学生选
      await port.open({ baudRate: BAUD, bufferSize: 8192 });
    } catch (e) {
      var msg = (e && e.message) || String(e);
      if (/No port selected|user cancel|not selected/i.test(msg)) {
        this._status('disconnected');
        throw new Error('没有选择串口');
      }
      if (/Failed to open|NetworkError|InvalidStateError/i.test(msg)) {
        this._status('error', { message: msg });
        throw new Error('串口被占用或打开失败。请先关闭 mPython 等编程软件，再重新连接');
      }
      this._status('error', { message: msg });
      throw e;
    }

    this.port = port;
    this.writer = port.writable.getWriter();
    this.connected = true;
    this._reading = true;
    this._readLoop();

    var info = {};
    try { info = port.getInfo ? port.getInfo() : {}; } catch (e) {}
    this._status('connected', info);

    this._inRaw = false;
    await this._sleep(60);              // 别等太久，趁 main.py 还没跑起来先抢
    await this._enterRepl();
    return true;
  };

  /* ---------- 断开 ---------- */
  p.disconnect = async function () {
    this._reading = false;
    try { if (this.reader) await this.reader.cancel(); } catch (e) {}
    try { if (this.writer) this.writer.releaseLock(); } catch (e) {}
    this.writer = null;
    this.reader = null;
    try { if (this.port) await this.port.close(); } catch (e) {}
    this.port = null;
    this.connected = false;
    this._buf = '';
    this._inRaw = false;
    this._status('disconnected');
  };

  /* ---------- 持续读板子输出 ---------- */
  p._readLoop = async function () {
    while (this._reading && this.port && this.port.readable) {
      var reader = null;
      try {
        reader = this.port.readable.getReader();
        this.reader = reader;
        while (true) {
          var r = await reader.read();
          if (r.done) break;
          if (r.value && r.value.length) {
            var text = this._decoder.decode(r.value, { stream: true });
            if (text) {
              this._buf += text;
              if (this._buf.length > 40000) this._buf = this._buf.slice(-20000);
              try { this.onOutput(text); } catch (e) {}
            }
          }
        }
      } catch (e) {
        if (this._reading) {
          try { this.onError(e); } catch (e2) {}
          // 设备被拔掉
          if (/device has been lost|NetworkError/i.test((e && e.message) || '')) {
            this.connected = false;
            this._reading = false;
            this._status('lost', { message: '掌控板已断开' });
            break;
          }
        }
      } finally {
        try { if (reader) reader.releaseLock(); } catch (e) {}
        this.reader = null;
      }
      if (!this._reading) break;
      await this._sleep(50);
    }
  };

  /* ---------- 底层收发 ---------- */
  p._send = async function (str) {
    if (!this.writer) throw new Error('串口没有打开');
    await this.writer.write(new TextEncoder().encode(str));
  };

  p._waitFor = async function (pat, timeout) {
    var t0 = Date.now();
    timeout = timeout || 5000;
    while (Date.now() - t0 < timeout) {
      var i = this._buf.indexOf(pat);
      if (i >= 0) {
        var before = this._buf.slice(0, i);
        this._buf = this._buf.slice(i + pat.length);
        return before;
      }
      await this._sleep(15);
    }
    var snap = this._buf.slice(-300).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
    this._lastDiag = snap;          // 留给 _enterRepl 拼诊断信息
    this._buf = '';
    throw new Error('板子没有响应（等待 ' + JSON.stringify(pat) + ' 超时）。收到：' + (snap.slice(-160) || '（空）'));
  };

  /* 打断正在跑的程序，进入 raw REPL。
     板子有两种难缠状态：
       1) main.py 在死循环里跑，Ctrl-C 要按好几次才打断；
       2) main.py 一启动就报错，固件不停重跑它，串口被 Traceback 刷屏。
     所以做四层递进，全失败才报错，并把板子最后说的话带出来给老师看。 */
  p._enterRepl = async function (opts) {
    opts = opts || {};
    if (this._inRaw) return true;          // 已经确认在 raw REPL 里

    // 第 1 层：连按 Ctrl-C，把正在跑的程序打断
    this._buf = '';
    for (var i = 0; i < 6; i++) {
      try { await this._send(CTRL_C); } catch (e) {}
      await this._sleep(120);
      if (/raw REPL/i.test(this._buf)) { this._buf = ''; this._inRaw = true; return true; }
      if (/>>>/.test(this._buf)) break;    // 已经回到能输入的提示符
    }

    // 第 2 层：Ctrl-A 进 raw REPL
    this._buf = '';
    try { await this._send(CTRL_A); } catch (e) {}
    try { await this._waitFor('>', 8000); this._inRaw = true; return true; } catch (e1) {}

    // 第 3 层：可能卡在 raw 里出不来，先 Ctrl-B 退出再来一遍
    this._buf = '';
    try { await this._send(CTRL_B); } catch (e) {}
    await this._sleep(200);
    for (var j = 0; j < 3; j++) { try { await this._send(CTRL_C); } catch (e) {} await this._sleep(120); }
    this._buf = '';
    try { await this._send(CTRL_A); } catch (e) {}
    try { await this._waitFor('>', 8000); this._inRaw = true; return true; } catch (e2) {}

    // 第 4 层：软复位，复位后立刻连按 Ctrl-C，抢在 main.py 跑起来之前接管
    if (opts.soft !== false) {
      this._buf = '';
      try { await this._send(CTRL_D); } catch (e) {}
      await this._sleep(60);
      for (var k = 0; k < 10; k++) { try { await this._send(CTRL_C); } catch (e) {} await this._sleep(100); }
      this._buf = '';
      try { await this._send(CTRL_A); } catch (e) {}
      try { await this._waitFor('>', 10000); this._inRaw = true; return true; } catch (e3) {}
    }

    var seen = String(this._lastDiag || this._buf || '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(-180);
    this._lastDiag = '';
    throw new Error(
      '板子没有响应。已经试过打断程序、重进编程模式、软复位，都没成功。' +
      (seen ? '板子最后说：「' + seen + '」' : '串口一个字都没收到。') +
      ' 请先关掉 mPython 软件，再点「🧹 清空板子程序」；还不行就拔掉数据线重新插一次。'
    );
  };

  /* 在 raw REPL 里执行一段 Python，返回输出 */
  p._exec = async function (py, timeout) {
    this._buf = '';
    try { await this._send(py + '\r\n' + CTRL_D); } catch (e) { this._inRaw = false; throw e; }
    var out;
    try { out = await this._waitFor('\x04', timeout || 15000); }
    catch (e) { this._inRaw = false; throw e; }
    // raw REPL 会回 "OK\r\n<stdout>\x04"，再紧跟 stderr 段，尽量一并取走
    await this._sleep(30);
    var k = this._buf.indexOf('\x04');
    if (k >= 0) {
      out += this._buf.slice(0, k);
      this._buf = this._buf.slice(k + 1);
    }
    return out.replace(/^OK\r?\n?/, '');
  };

  /* ---------- 主功能：写入 main.py 并运行 ---------- */
  p.writeProgram = async function (code, onProgress) {
    if (!this.connected) throw new Error('还没有连接掌控板');
    if (!code || !code.trim()) throw new Error('还没有生成程序');
    onProgress = onProgress || function () {};

    onProgress({ phase: 'prepare', percent: 0 });
    await this._enterRepl();

    // 1. 打开文件（覆盖写）
    onProgress({ phase: 'open', percent: 3 });
    var r1 = await this._exec("f=open('main.py','w')");
    if (/Traceback|Error/.test(r1)) {
      throw new Error('创建 main.py 失败：' + r1.trim().slice(0, 150));
    }

    // 2. 分块写入
    var pieces = chunkByBytes(code, CHUNK_BYTES);
    var total = pieces.length;
    for (var i = 0; i < total; i++) {
      var lit = JSON.stringify(pieces[i]);      // 变成 Python 认的双引号字符串字面量
      var out = await this._exec('f.write(' + lit + ')');
      if (/Traceback/.test(out)) {
        try { await this._exec('f.close()'); } catch (e) {}
        throw new Error('写入第 ' + (i + 1) + '/' + total + ' 块失败：' + out.trim().slice(0, 150));
      }
      onProgress({ phase: 'write', percent: 3 + Math.round((i + 1) / total * 87) });
    }

    // 3. 关闭文件
    onProgress({ phase: 'close', percent: 92 });
    var r2 = await this._exec('f.close()');
    if (/Traceback|Error/.test(r2)) {
      throw new Error('保存 main.py 失败：' + r2.trim().slice(0, 150));
    }

    // 4. 校验文件大小
    var chk = await this._exec("import os\nprint(os.stat('main.py')[6])");
    var m = chk.match(/(\d+)/);
    var realSize = m ? parseInt(m[1], 10) : -1;
    var wantSize = new TextEncoder().encode(code).length;
    if (realSize > 0 && Math.abs(realSize - wantSize) > 8) {
      throw new Error('写入不完整（板子上 ' + realSize + ' 字节，应为 ' + wantSize + ' 字节），请重试');
    }

    // 5. 软重启，让 main.py 自动运行
    onProgress({ phase: 'reboot', percent: 97 });
    this._buf = '';
    this._inRaw = false;
    try { await this._send(CTRL_B); } catch (e) {}   // 退出 raw REPL
    await this._sleep(150);
    try { await this._send(CTRL_D); } catch (e) {}   // 软重启
    await this._sleep(600);

    onProgress({ phase: 'done', percent: 100 });
    return { bytes: wantSize, blocks: total };
  };

  /* 单独重启板子（不写文件） */
  p.reboot = async function () {
    if (!this.connected) throw new Error('还没有连接掌控板');
    this._buf = '';
    this._inRaw = false;
    try { await this._send(CTRL_B); } catch (e) {}
    await this._sleep(150);
    try { await this._send(CTRL_D); } catch (e) {}
    await this._sleep(500);
  };

  /* 只打断正在跑的程序，让板子回到能输入的状态（屏幕上的报错会停住） */
  p.stopProgram = async function () {
    if (!this.connected) throw new Error('还没有连接掌控板');
    this._buf = '';
    for (var i = 0; i < 4; i++) {
      try { await this._send(CTRL_C); } catch (e) {}
      await this._sleep(120);
    }
    this._inRaw = false;
    return true;
  };

  /* 清空板子上的 main.py —— 板子一直报错、卡死时的救援手段。
     删掉之后板子开机不再跑那个坏程序，就干净了。 */
  p.eraseProgram = async function () {
    if (!this.connected) throw new Error('还没有连接掌控板');
    await this._enterRepl();
    var py = "import os\nif 'main.py' in os.listdir(): os.remove('main.py')\nprint('GONE')";
    var out = await this._exec(py, 12000);
    var gone = /GONE/.test(out);
    this._inRaw = false;
    this._buf = '';
    try { await this._send(CTRL_B); } catch (e) {}
    await this._sleep(150);
    try { await this._send(CTRL_D); } catch (e) {}
    await this._sleep(700);
    return { erased: gone, raw: out.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 200) };
  };

  /* 读板子基本信息（连接成功后显示） */
  p.readBoardInfo = async function () {
    if (!this.connected) return null;
    try {
      await this._enterRepl();
      var out = await this._exec("import sys\nprint(sys.implementation.name, sys.implementation.version)", 6000);
      var clean = out.replace(/[\x00-\x1f]/g, ' ').trim();
      var mm = clean.match(/(micropython)\s+(\d+\.\d+\.\d+)/i);
      return {
        firmware: mm ? mm[1] + ' ' + mm[2] : clean.slice(0, 60),
        raw: clean
      };
    } catch (e) {
      return null;
    }
  };

  /* 对外暴露 */
  root.MBSerial = MBSerial;
})(typeof window !== 'undefined' ? window : this);
