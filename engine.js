/* 掌控板自然语言 → MicroPython 规则引擎（纯前端可用，Node 可测） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MBEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var CN_NUM = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  function cn2num(s) {
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    if (!/^[一二两三四五六七八九十]+$/.test(s)) return null;
    if (s === '十') return 10;
    if (s.length === 2 && s[0] === '十') return 10 + CN_NUM[s[1]];
    if (s.length === 2 && s[1] === '十') return CN_NUM[s[0]] * 10;
    if (s.length === 3 && s[1] === '十') return CN_NUM[s[0]] * 10 + CN_NUM[s[2]];
    return CN_NUM[s] || null;
  }

  var COLORS = ['红', '绿', '蓝', '黄', '白'];

  // 解析触发器（一句里找"谁触发"）
  function parseTrigger(s) {
    var m;
    if ((m = s.match(/触摸[按键]*\s*([PYTHON])/))) {
      return { type: 'touch', key: m[1] };
    }
    if (/长按/.test(s)) {
      var km = s.match(/按键?\s*([AB])/) || s.match(/([AB])键/);
      return { type: km ? 'long_' + km[1].toLowerCase() : 'long_any' };
    }
    var k = s.match(/([AB])键/) || s.match(/按键?\s*([AB])/);
    if (k) return { type: 'short_' + k[1].toLowerCase() };
    return null;
  }

  // 解析动作（一句里找"做什么"）
  // 识别单个动作片段（一句话里的一个动作）
  function parseOneAction(s) {
    s = String(s || '').trim();
    if (!s) return null;
    var m;
    // 显示文字
    if ((m = s.match(/(?:显示|写着|屏幕(?:上)?(?:显示|写))\s*(?:上)?\s*["“]?(.+?)["”]?$/))) {
      var txt = (m[1] || '').replace(/(文字|这几个字|这些字)$/, '').trim();
      if (txt) return { kind: 'show', text: txt };
    }
    // 闪烁：颜色 + 秒数
    if (/闪烁|闪动|一闪一闪|闪一下/.test(s)) {
      var cm = s.match(/([红绿蓝黄白])色?灯?/);
      var color = cm ? cm[1] : '红';
      var secs = 3;
      var sm = s.match(/(\d+|[一二两三四五六七八九十]{1,3})\s*秒/);
      if (sm) { var n = cn2num(sm[1]); if (n) secs = n; }
      return { kind: 'blink', color: color, secs: secs };
    }
    // 关灯
    if (/(关闭|熄灭|关掉|关上|全关|关)/.test(s) && /灯/.test(s)) {
      return { kind: 'off' };
    }
    // 开灯
    if (/(打开|点亮|开启|开亮|亮起)/.test(s)) {
      var c = s.match(/([红绿蓝黄白])色?灯/) || (/(灯)/.test(s) ? ['白', '白'] : null);
      if (c) return { kind: 'on', color: c[1] };
    }
    return null;
  }

  // 一句话里可能连着好几个动作：「打开红灯并且显示红灯亮了」
  // 按连接词拆开，逐个识别，全部保留（原来只保留最后一个，会丢动作）
  function parseActions(s) {
    var out = [];
    String(s || '').split(/(?:并且|然后|之后|同时|接着|再|并)/).forEach(function (seg) {
      var one = parseOneAction(seg);
      if (one) out.push(one);
    });
    return out;
  }

  function trigLabel(t) {
    if (!t) return '';
    if (t.type === 'touch') return '触摸键' + t.key;
    if (t.type === 'long_any') return '长按任意按键';
    if (t.type.indexOf('long_') === 0) return '长按按键' + t.type.slice(5).toUpperCase();
    if (t.type.indexOf('short_') === 0) return '短按按键' + t.type.slice(6).toUpperCase();
    return '';
  }

  function actionLabel(a) {
    if (!a) return '';
    if (a.kind === 'on') return '点亮' + a.color + '灯';
    if (a.kind === 'off') return '关闭所有灯';
    if (a.kind === 'blink') return a.color + '灯闪烁' + a.secs + '秒';
    if (a.kind === 'show') return '屏幕显示「' + a.text + '」';
    return '';
  }

  // 整段输入 → 规则列表 + 没看懂的句子
  // 分句后：只有触发的半句 + 只有动作的半句自动合并成一条规则
  function parse(text) {
    var ok = [], fails = [];
    var tokens = [];
    String(text || '').split(/[，,。；;\n\r！!？?]+/).forEach(function (raw) {
      var s = raw.replace(/^\s*(?:然后|接着|并且|那|就|如果|当)\s*/, '').replace(/\s+/g, '').trim();
      if (!s) return;
      tokens.push({ sent: s, trig: parseTrigger(s), acts: parseActions(s) });
    });
    var skipNext = false;
    var lastRuleIdx = -99;   // ok 里最后一条规则对应的最后一句的下标
    tokens.forEach(function (t, i) {
      if (skipNext) { skipNext = false; return; }
      if (t.trig && t.acts.length) {
        ok.push({ sentence: t.sent, trig: t.trig, actions: t.acts });
        lastRuleIdx = i;
      } else if (t.trig && !t.acts.length) {
        var next = tokens[i + 1];
        if (next && !next.trig && next.acts.length) {
          ok.push({ sentence: t.sent + '，' + next.sent, trig: t.trig, actions: next.acts });
          skipNext = true;
          lastRuleIdx = i + 1;
        } else {
          fails.push({ sentence: t.sent, reason: '找到了触发方式（' + trigLabel(t.trig) + '），但没看懂要做什么', hint: '试试：打开红灯 / 关闭所有灯 / 红灯闪烁5秒 / 显示你好' });
          lastRuleIdx = -99;
        }
      } else if (!t.trig && t.acts.length) {
        // 只有动作、没有触发：如果紧挨着上一条规则，就是那句话的延续，接上去
        if (ok.length && lastRuleIdx === i - 1) {
          var prev = ok[ok.length - 1];
          t.acts.forEach(function (a) { prev.actions.push(a); });
          prev.sentence += '，' + t.sent;
          lastRuleIdx = i;
        } else {
          fails.push({ sentence: t.sent, reason: '看懂了动作（' + actionLabel(t.acts[0]) + '），但没看懂谁来触发', hint: '试试：按下按键A / 长按按键B / 按下触摸键P' });
          lastRuleIdx = -99;
        }
      } else {
        fails.push({ sentence: t.sent, reason: '这句话没看懂', hint: '参考格式：按下按键A就打开红灯' });
        lastRuleIdx = -99;
      }
    });
    return { ok: ok, fails: fails };
  }

  var PY_COLOR = { '红': 'RED', '绿': 'GREEN', '蓝': 'BLUE', '黄': 'YELLOW', '白': 'WHITE' };

  function actLines(acts, indent) {
    var out = [];
    acts.forEach(function (a) {
      if (a.kind === 'on') out.push(indent + 'set_all(' + PY_COLOR[a.color] + ')');
      if (a.kind === 'off') out.push(indent + 'set_all(OFF)');
      if (a.kind === 'blink') out.push(indent + 'blink_all(' + PY_COLOR[a.color] + ', ' + a.secs + ')');
      if (a.kind === 'show') out.push(indent + 'show_text(' + JSON.stringify(a.text) + ')');
    });
    return out;
  }

  // 生成 MicroPython 代码
  function generateCode(rules) {
    var byTrig = {};
    rules.forEach(function (r) {
      var k = r.trig.type === 'touch' ? 'touch_' + r.trig.key : r.trig.type;
      (byTrig[k] = byTrig[k] || []).push(r);
    });
    var has = function (k) { return !!byTrig[k]; };
    var longA = has('long_a') || has('long_any');
    var longB = has('long_b') || has('long_any');
    var shortA = has('short_a'), shortB = has('short_b');

    var L = [];
    L.push('# ============================================');
    L.push('#  掌控板程序 main.py');
    L.push('#  由「掌控板编程小助手」根据你的描述生成');
    L.push('#  规则：');
    rules.forEach(function (r) {
      L.push('#   · ' + trigLabel(r.trig) + ' → ' + r.actions.map(actionLabel).join('；'));
    });
    L.push('#  使用：把本文件刷进掌控板即可运行');
    L.push('# ============================================');
    L.push('from mpython import *');
    L.push('from time import sleep_ms, ticks_ms, ticks_diff');
    L.push('');
    L.push('RED    = (255, 0, 0)      # 红');
    L.push('GREEN  = (0, 255, 0)      # 绿');
    L.push('BLUE   = (0, 0, 255)      # 蓝');
    L.push('YELLOW = (255, 255, 0)    # 黄');
    L.push('WHITE  = (255, 255, 255)  # 白');
    L.push('OFF    = (0, 0, 0)        # 熄灭');
    L.push('');
    L.push('def set_all(color):');
    L.push('    """把三颗RGB灯全部设成同一种颜色"""');
    L.push('    for i in range(3):');
    L.push('        rgb[i] = color');
    L.push('    rgb.write()');
    L.push('');
    L.push('def blink_all(color, seconds):');
    L.push('    """让三颗灯一起闪烁，闪完自动熄灭"""');
    L.push('    end_ms = ticks_ms() + seconds * 1000');
    L.push('    while ticks_ms() < end_ms:');
    L.push('        set_all(color)');
    L.push('        sleep_ms(300)');
    L.push('        set_all(OFF)');
    L.push('        sleep_ms(300)');
    L.push('    set_all(OFF)');
    L.push('');
    L.push('def show_text(text):');
    L.push('    """OLED屏幕显示文字（每行最多8个字，最多4行）"""');
    L.push('    oled.fill(0)');
    L.push('    for i in range(0, min(4, (len(text) + 7) // 8)):');
    L.push('        oled.DispChar(text[i*8:(i+1)*8], 0, i * 16)');
    L.push('    oled.show()');
    L.push('');
    L.push('LONG_PRESS_MS = 1000  # 按住超过1秒算长按');
    L.push('');

    // 状态变量
    if (shortA && !longA) L.push('a_last = False  # 按键A上一次状态');
    if (longA) L.push('a_down_ms = None  # 按键A按下的时刻');
    if (longA) L.push('a_long_done = False  # 按键A长按是否已触发');
    if (shortB && !longB) L.push('b_last = False  # 按键B上一次状态');
    if (longB) L.push('b_down_ms = None  # 按键B按下的时刻');
    if (longB) L.push('b_long_done = False  # 按键B长按是否已触发');
    ['P', 'Y', 'T', 'H', 'O', 'N'].forEach(function (k) {
      if (has('touch_' + k)) L.push('touch_' + k.toLowerCase() + '_last = False  # 触摸键' + k + '上一次状态');
    });
    if (L[L.length - 1] !== '') L.push('');
    L.push('while True:');

    var body = [];
    // ---- 按键A ----
    if (shortA && !longA) {
      body.push('    # ---- 按键A：按下就触发 ----');
      body.push('    a_now = (button_a.value() == 0)');
      body.push('    if a_now and (not a_last):');
      body = body.concat(actLines(byTrig['short_a'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '        '));
      body.push('    a_last = a_now');
      body.push('');
    } else if (longA) {
      body.push('    # ---- 按键A：区分短按和长按 ----');
      body.push('    if button_a.value() == 0:  # A被按住');
      body.push('        if a_down_ms is None:');
      body.push('            a_down_ms = ticks_ms()  # 记住按下时刻');
      body.push('        elif (not a_long_done) and ticks_diff(ticks_ms(), a_down_ms) >= LONG_PRESS_MS:');
      body.push('            a_long_done = True');
      if (has('long_a')) {
        body.push('            # 【长按按键A】');
        body = body.concat(actLines(byTrig['long_a'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '            '));
      }
      if (has('long_any')) {
        body.push('            # 【长按任意按键】');
        body = body.concat(actLines(byTrig['long_any'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '            '));
      }
      body.push('    else:  # A被松开');
      body.push('        if (a_down_ms is not None) and (not a_long_done):');
      if (shortA) {
        body.push('            # 【短按按键A】按住不到1秒就松开');
        body = body.concat(actLines(byTrig['short_a'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '            '));
      } else {
        body.push('            pass  # 没定义短按A的动作');
      }
      body.push('        a_down_ms = None');
      body.push('        a_long_done = False');
      body.push('');
    }
    // ---- 按键B ----
    if (shortB && !longB) {
      body.push('    # ---- 按键B：按下就触发 ----');
      body.push('    b_now = (button_b.value() == 0)');
      body.push('    if b_now and (not b_last):');
      body = body.concat(actLines(byTrig['short_b'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '        '));
      body.push('    b_last = b_now');
      body.push('');
    } else if (longB) {
      body.push('    # ---- 按键B：区分短按和长按 ----');
      body.push('    if button_b.value() == 0:  # B被按住');
      body.push('        if b_down_ms is None:');
      body.push('            b_down_ms = ticks_ms()  # 记住按下时刻');
      body.push('        elif (not b_long_done) and ticks_diff(ticks_ms(), b_down_ms) >= LONG_PRESS_MS:');
      body.push('            b_long_done = True');
      if (has('long_b')) {
        body.push('            # 【长按按键B】');
        body = body.concat(actLines(byTrig['long_b'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '            '));
      }
      if (has('long_any')) {
        body.push('            # 【长按任意按键】');
        body = body.concat(actLines(byTrig['long_any'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '            '));
      }
      body.push('    else:  # B被松开');
      body.push('        if (b_down_ms is not None) and (not b_long_done):');
      if (shortB) {
        body.push('            # 【短按按键B】按住不到1秒就松开');
        body = body.concat(actLines(byTrig['short_b'].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '            '));
      } else {
        body.push('            pass  # 没定义短按B的动作');
      }
      body.push('        b_down_ms = None');
      body.push('        b_long_done = False');
      body.push('');
    }
    // ---- 触摸键 ----
    ['P', 'Y', 'T', 'H', 'O', 'N'].forEach(function (k) {
      if (!has('touch_' + k)) return;
      var varName = 'touch_' + k.toLowerCase();
      body.push('    # ---- 触摸键' + k + '：摸到就触发 ----');
      body.push('    ' + varName + '_now = touchPad_' + k + '.is_pressed()');
      body.push('    if ' + varName + '_now and (not ' + varName + '_last):');
      body = body.concat(actLines(byTrig['touch_' + k].reduce(function (acc, r) { return acc.concat(r.actions); }, []), '        '));
      body.push('    ' + varName + '_last = ' + varName + '_now');
      body.push('');
    });
    body.push('    sleep_ms(30)  # 稍微歇一下，防止按键被误判很多次');
    return L.concat(body).join('\n');
  }

  return { parse: parse, generateCode: generateCode, trigLabel: trigLabel, actionLabel: actionLabel };
});
