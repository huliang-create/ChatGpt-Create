/* 引擎自测：node test.node.js */
var E = require('./engine.js');
var pass = 0, fail = 0;
function eq(name, actual, expected) {
  if (actual === expected) { pass++; }
  else { fail++; console.log('✗ ' + name + '：期望[' + expected + '] 实际[' + actual + ']'); }
}

// 用例1：老师原话
var r1 = E.parse('按下按键A就打开红灯。按下按键B就打开绿灯。长按按键A就关闭所有灯。按下触摸键P，红灯闪烁十秒');
eq('用例1句子数', r1.ok.length, 4);
eq('用例1无失败句', r1.fails.length, 0);
var code1 = E.generateCode(r1.ok);
[
  'set_all(RED)', 'set_all(GREEN)', 'set_all(OFF)', 'blink_all(RED, 10)',
  'touchPad_P.is_pressed()', 'LONG_PRESS_MS = 1000',
  'button_a.value() == 0', 'ticks_diff(ticks_ms(), a_down_ms) >= LONG_PRESS_MS',
  'from mpython import *', 'from time import sleep_ms, ticks_ms, ticks_diff',
  'oled.DispChar(', 'rgb.write()'
].forEach(function (frag) {
  eq('代码含 ' + frag, code1.indexOf(frag) >= 0, true);
});

// 掌控板上不存在的 API 绝对不能出现
['rgb.enable()', 'oled.text(', 'touch.P.read()', 'from utime import'].forEach(function (bad) {
  eq('代码不得含错误API ' + bad, code1.indexOf(bad) < 0, true);
});

// 用例2：变体说法
var r2 = E.parse('按A键点亮绿灯，B键关闭全部灯，长按按键B红灯闪烁5秒，触摸P显示你好');
eq('用例2规则数', r2.ok.length, 4);
var code2 = E.generateCode(r2.ok);
['set_all(GREEN)', 'set_all(OFF)', 'blink_all(RED, 5)', 'show_text("你好")', 'touchPad_P.is_pressed()', 'touch_p_last'].forEach(function (frag) {
  eq('代码2含 ' + frag, code2.indexOf(frag) >= 0, true);
});
eq('用例2短按A是边沿触发', code2.indexOf('a_now and (not a_last)') >= 0, true);
['rgb.enable()', 'oled.text(', 'touch.P.read()'].forEach(function (bad) {
  eq('代码2不得含错误API ' + bad, code2.indexOf(bad) < 0, true);
});

// 用例3：长按不指定键 → 长按任意键
var r3 = E.parse('长按按键，关闭所有灯');
eq('用例3规则数', r3.ok.length, 1);
eq('用例3触发类型', r3.ok[0].trig.type, 'long_any');
var code3 = E.generateCode(r3.ok);
eq('代码3含A长按', code3.indexOf('a_long_done = True') >= 0, true);
eq('代码3含B长按', code3.indexOf('b_long_done = True') >= 0, true);

// 用例4：中文数字
var r4 = E.parse('按下触摸键P白灯闪烁十五秒');
eq('用例4秒数', r4.ok[0].actions[0].secs, 15);
var r4b = E.parse('按下触摸键P蓝灯闪烁三十秒');
eq('用例4b秒数', r4b.ok[0].actions[0].secs, 30);

// 用例5：看不懂的句子
var r5 = E.parse('我要玩贪吃蛇');
eq('用例5失败提示', r5.fails.length, 1);
eq('用例5无规则', r5.ok.length, 0);

// 用例6：只有动作没有触发
var r6 = E.parse('打开红灯');
eq('用例6触发缺失提示', r6.fails.length, 1);

// 用例7：同键短按+长按共存（释放触发短按）
var r7 = E.parse('按下按键A打开红灯，长按按键A关闭所有灯');
eq('用例7规则数', r7.ok.length, 2);
var code7 = E.generateCode(r7.ok);
eq('代码7含短按释放分支', code7.indexOf('# 【短按按键A】按住不到1秒就松开') >= 0, true);
eq('代码7含长按注释', code7.indexOf('# 【长按按键A】') >= 0, true);

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
