/* 模拟一台掌控板（MicroPython raw REPL），验证 serial.js 的协议实现是否正确 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, 'serial.js');
const code = fs.readFileSync(SRC, 'utf8');

/* ---------- 假的串口设备 ---------- */
class FakeBoard {
  constructor() {
    this.file = '';           // 板子上的 main.py
    this.inRaw = false;
    this.lineBuf = '';
    this.rebooted = 0;
    this.ctrlCPresses = 0;
    this.stubbornLeft = 0;    // >0 时 Ctrl-C 要按这么多次才生效（模拟死循环）
    this.deaf = false;        // true 时 Ctrl-C 和 Ctrl-A 全都没反应（模拟固件卡死）
    this.removed = false;
    this.ctrl = null;
    let ctrlRef = null;
    this.readable = new ReadableStream({ start: (c) => { ctrlRef = c; } });
    this.ctrl = ctrlRef;
    this.writable = new WritableStream({ write: (chunk) => this.onBytes(new TextDecoder().decode(chunk)) });
  }
  getInfo() { return { usbVendorId: 0x1a86, usbProductId: 0x7523 }; }
  async open() {}
  async close() {}
  emit(s) { this.ctrl.enqueue(new TextEncoder().encode(s)); }

  onBytes(str) {
    for (const ch of str) {
      if (ch === '\x01') {                      // Ctrl-A → raw REPL
        if (this.deaf) continue;                 // 固件卡死时连 Ctrl-A 都没反应
        this.inRaw = true; this.lineBuf = '';
        this.emit('raw REPL; CTRL-B to exit\r\n>');
        continue;
      }
      if (ch === '\x02') { this.inRaw = false; continue; }   // Ctrl-B 退出 raw
      if (ch === '\x03') {                                    // Ctrl-C
        if (this.deaf) continue;                               // 卡死，没反应
        this.ctrlCPresses++;
        if (this.stubbornLeft > 0) {                           // 死循环，要按几次才停
          this.stubbornLeft--;
          if (this.stubbornLeft > 0) continue;
        }
        this.emit('\r\n>>> ');
        continue;
      }
      if (ch === '\x04') {                                    // Ctrl-D
        if (this.inRaw) {
          const py = this.lineBuf.replace(/[\r\n]+$/, '');
          this.lineBuf = '';
          if (py.trim()) this.runPy(py);
        } else {
          this.rebooted++;
          this.deaf = false;                  // 软复位把卡死状态救回来
          this.stubbornLeft = 0;
          this.emit('\r\nMicroPython v1.22.0 on 2024-01-01; ESP32 module\r\n>>> ');
        }
        continue;
      }
      if (this.inRaw) this.lineBuf += ch;
    }
  }

  runPy(py) {
    let out = '';
    try {
      py.split('\n').forEach((line) => {
        const L = line.trim();
        if (!L) return;
        if (/^f\s*=\s*open\(['"]main\.py['"],\s*['"]w['"]\)$/.test(L)) { this.file = ''; return; }
        if (L.startsWith('f.write(')) {
          const inner = L.slice(8, L.lastIndexOf(')'));
          this.file += JSON.parse(inner);
          return;
        }
        if (/^f\.close\(\)$/.test(L)) return;
        if (/os\.remove\(['"]main\.py['"]\)/.test(L)) { this.file = ''; this.removed = true; return; }
        if (/^print\(['"]GONE['"]\)$/.test(L)) { out += 'GONE\r\n'; return; }
        if (L.startsWith('print(os.stat')) { out += Buffer.byteLength(this.file, 'utf8') + '\r\n'; return; }
        if (L.startsWith('print(sys.implementation')) {
          out += 'micropython (1, 22, 0)\r\n'; return;
        }
        if (L.startsWith('import ')) return;
        if (L.startsWith('print(')) { out += 'x\r\n'; return; }
      });
    } catch (e) {
      this.emit('OK\r\nTraceback (most recent call last):\r\n  SyntaxError: ' + e.message + '\r\n\x04');
      return;
    }
    this.emit('OK\r\n' + out + '\x04');
  }
}

/* ---------- 把 serial.js 装到假 window 上 ---------- */
function loadMBSerial() {
  const fakeWindow = {};
  const fn = new Function('window', 'navigator', 'TextDecoder', 'TextEncoder', 'setTimeout',
    code + '\n; return window.MBSerial;');
  const fakeNav = { serial: { getPorts: async () => [BOARD], requestPort: async () => BOARD } };
  return fn(fakeWindow, fakeNav, TextDecoder, TextEncoder, setTimeout);
}

let BOARD = new FakeBoard();
const MBSerial = loadMBSerial();

/* ---------- 断言 ---------- */
let pass = 0, fail = 0;
function eq(name, actual, expect) {
  if (actual === expect) { pass++; }
  else { fail++; console.log('✗ ' + name + '：期望 ' + JSON.stringify(expect) + ' 实际 ' + JSON.stringify(actual)); }
}
function ok(name, cond) { eq(name, !!cond, true); }

(async function main() {
  /* 测试用的程序：含中文、含引号、含换行，故意凑到 3000+ 字节 */
  const demo = [
    '# ============================================',
    '# 红绿灯小屋',
    '# 学生说：按下按键A就打开红灯，按下按键B就打开绿灯',
    '# ============================================',
    'from mpython import *',
    'from time import sleep_ms, ticks_ms, ticks_diff',
    '',
    'RED = (255, 0, 0)',
    'GREEN = (0, 120, 0)',
    'OFF = (0, 0, 0)',
    '',
    'def set_all(c):',
    '    rgb[0] = c',
    '    rgb[1] = c',
    '    rgb[2] = c',
    '    rgb.write()',
    '',
    'def show_text(text):',
    '    oled.fill(0)',
    '    for i in range(min(4, (len(text) + 7) // 8)):',
    '        oled.DispChar(text[i*8:(i+1)*8], 0, i * 16)',
    '    oled.show()',
    '',
    'a_last = 1',
    'b_last = 1',
    'while True:',
    '    a_now = button_a.value()',
    '    if a_now == 0 and a_last == 1:',
    '        set_all(RED)',
    '        show_text("红灯亮了")',
    '    a_last = a_now',
    '    b_now = button_b.value()',
    '    if b_now == 0 and b_last == 1:',
    '        set_all(GREEN)',
    '        show_text("绿灯亮了")',
    '    b_last = b_now',
    '    sleep_ms(50)',
    ''
  ].join('\n');

  const demoBytes = Buffer.byteLength(demo, 'utf8');
  ok('测试程序足够长（' + demoBytes + ' 字节）', demoBytes > 700);

  /* 1. 连接 */
  const ser = new MBSerial({
    onStatus: () => {},
    onOutput: () => {},
    onError: (e) => console.log('  串口错误:', e.message)
  });
  await ser.connect();
  ok('连接后 connected=true', ser.connected);

  /* 2. 写入程序 */
  const prog = [];
  const r = await ser.writeProgram(demo, (p) => prog.push(p.percent));
  ok('writeProgram 返回字节数正确', r.bytes === demoBytes);
  ok('写入内容与原文完全一致（含中文）', BOARD.file === demo);
  ok('板子上文件字节数一致', Buffer.byteLength(BOARD.file, 'utf8') === demoBytes);
  ok('分块数 > 1（确实是分块传输）', r.blocks > 1);
  ok('进度回调覆盖 0→100', prog[0] === 0 && prog[prog.length - 1] === 100);
  ok('板子被重启', BOARD.rebooted >= 1);

  /* 3. 再写一次（覆盖，不追加） */
  const demo2 = '# 第二版\nfrom mpython import *\nprint("你好")\n';
  await ser.writeProgram(demo2);
  ok('覆盖写入不残留旧内容', BOARD.file === demo2);

  /* 4. 空代码应报错 */
  let threw = false;
  try { await ser.writeProgram('   '); } catch (e) { threw = true; }
  ok('空程序会报错', threw);

  /* 5. 读板子信息 */
  const info = await ser.readBoardInfo();
  ok('读到固件版本', info && /micropython/i.test(info.firmware || ''));

  /* 6. 断开 */
  await ser.disconnect();
  ok('断开后 connected=false', ser.connected === false);

  /* ---------- 板子卡死时的自救 ---------- */
  // 场景一：main.py 在死循环里跑，Ctrl-C 要按好几次才停
  const b1 = new FakeBoard(); BOARD = b1;
  const S1 = loadMBSerial();
  b1.stubbornLeft = 4;
  const s1 = new S1();
  let ok1 = false;
  try { await s1.connect(); ok1 = true; } catch (e) { ok1 = false; }
  ok('死循环时连按 Ctrl-C 能进编程模式', ok1 && s1._inRaw === true);

  // 场景二：固件彻底卡死，Ctrl-C 和 Ctrl-A 都没反应，靠软复位救回来
  const b2 = new FakeBoard(); BOARD = b2;
  const S2 = loadMBSerial();
  b2.deaf = true;
  const s2 = new S2();
  let ok2 = false;
  try { await s2.connect(); ok2 = true; } catch (e) { ok2 = false; }
  ok('固件卡死时软复位能救回来', ok2 && s2._inRaw === true);
  ok('确实做了一次软复位', b2.rebooted >= 1);

  // 场景三：不许软复位时，应该报错并说清楚下一步
  const b3 = new FakeBoard(); BOARD = b3;
  const S3 = loadMBSerial();
  b3.deaf = true;
  const s3 = new S3();
  s3.port = b3;
  s3.writer = b3.writable.getWriter();
  s3.connected = true; s3._reading = true; s3._readLoop();
  await new Promise((r) => setTimeout(r, 30));
  let errMsg = '';
  try { await s3._enterRepl({ soft: false }); } catch (e) { errMsg = e.message || ''; }
  ok('救不回来时给出明确提示', /没有响应/.test(errMsg));
  ok('提示里告诉老师下一步怎么做', /清空板子程序|mPython/.test(errMsg));
  try { await s3.disconnect(); } catch (e) {}

  // 场景四：叫停程序
  const b4 = new FakeBoard(); BOARD = b4;
  const S4 = loadMBSerial();
  const s4 = new S4();
  await s4.connect();
  await s4.stopProgram();
  ok('叫停程序会连发 Ctrl-C', b4.ctrlCPresses >= 3);

  // 场景五：清空板子上的 main.py
  const b5 = new FakeBoard(); BOARD = b5;
  b5.file = 'while True:\n    pass\n';
  const S5 = loadMBSerial();
  const s5 = new S5();
  await s5.connect();
  const r5 = await s5.eraseProgram();
  ok('清空板子程序会删掉 main.py', r5.erased === true && b5.file === '');
  ok('清空后板子重启', b5.rebooted >= 1);

  console.log('\n串口协议测试：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('测试异常:', e && e.message);
  console.log(e && e.stack);
  process.exit(1);
});
