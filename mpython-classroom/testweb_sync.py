# -*- coding: utf-8 -*-
"""测试页面（/test/...）与正式页面的同步脚本
  make    : 正式页面 -> testweb/ 副本（链接改到 /test/ 下，加测试页角标）
  promote : testweb/ 副本 -> 正式页面（去掉 /test/ 前缀与角标）
用法: python3 testweb_sync.py make | promote
"""
import io, os, re, shutil, sys

ROOT = os.path.dirname(os.path.abspath(__file__))
TW = os.path.join(ROOT, 'testweb')
PAGES = ['index.html', 'admin.html', 'chat.html', 'workbench.html', 'versions.html']
JS_FILES = ['sim.js']  # 页面共用的脚本：测试页可以放自己的新版副本
PAGE_RE = r'(index|admin|chat|workbench|versions)\.html'
BADGE = ('<!--TESTBADGE--><div style="position:fixed;right:10px;bottom:10px;z-index:999999;background:#7c3aed;color:#fff;'
         'font-size:12px;font-weight:700;padding:5px 12px;border-radius:99px;opacity:.86;pointer-events:none;'
         'box-shadow:0 4px 14px rgba(124,58,237,.35)">🧪 测试页面 · 验收通过后同步到正式页</div>'
         '<!--TESTMODE--><script>(function(){var f=window.fetch;window.fetch=function(u,o){o=o||{};'
         'try{if(typeof u===\'string\'&&u.indexOf(\'/api/\')===0){var h=o.headers||{};'
         'if(typeof Headers!==\'undefined\'&&h instanceof Headers){h.set(\'x-test-mode\',\'1\');}'
         'else{h=Object.assign({},h,{\'x-test-mode\':\'1\'});}o.headers=h;}}catch(e){}'
         'return f.call(window,u,o);};})();</script><!--/TESTMODE--></div><!--/TESTBADGE-->')


def to_test(s):
    s = re.sub(r"""(['"=])/?""" + PAGE_RE, lambda m: m.group(1) + '/test/' + m.group(2) + '.html', s)
    if '<!--TESTBADGE-->' not in s:
        s = re.sub(r'(<body[^>]*>)', r'\1' + BADGE, s, count=1)
    return s


def to_prod(s):
    s = s.replace(BADGE, '')
    s = re.sub(r"""(['"=])/test/""" + PAGE_RE, lambda m: m.group(1) + m.group(2) + '.html', s)
    s = re.sub(r'/test/(index|admin|chat|workbench|versions)\.html', r'/\1.html', s)
    return s


def main():
    act = sys.argv[1] if len(sys.argv) > 1 else ''
    if act == 'make':
        os.makedirs(TW, exist_ok=True)
        for p in PAGES:
            s = io.open(os.path.join(ROOT, p), encoding='utf-8').read()
            io.open(os.path.join(TW, p), 'w', encoding='utf-8').write(to_test(s))
            print('测试页已更新:', 'testweb/' + p)
        for j in JS_FILES:
            if not os.path.exists(os.path.join(TW, j)):
                shutil.copy2(os.path.join(ROOT, j), os.path.join(TW, j))
                print('测试页已同步脚本:', 'testweb/' + j)
            else:
                print('测试页已有自己的脚本，保留不动:', 'testweb/' + j)
    elif act == 'promote':
        for p in PAGES:
            f = os.path.join(TW, p)
            if not os.path.exists(f):
                continue
            s = io.open(f, encoding='utf-8').read()
            io.open(os.path.join(ROOT, p), 'w', encoding='utf-8').write(to_prod(s))
            print('已同步到正式页:', p)
        for j in JS_FILES + ['lab.html']:
            f = os.path.join(TW, j)
            if os.path.exists(f):
                shutil.copy2(f, os.path.join(ROOT, j))
                os.remove(f)
                print('已同步到正式页脚本:', j)
    else:
        print(__doc__)


if __name__ == '__main__':
    main()
