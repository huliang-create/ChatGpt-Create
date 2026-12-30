/* 同一份题目和检查规则用于网页演练与测试服务器。匹配只给线索，最终由老师看原话。 */
(function(root, factory){
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.Skills = factory();
})(this,function(){
  'use strict';
  const stages = [
    {
      name:'说清动作', title:'求助信号灯', color:'#6ef4be', icon:'signal',
      brief:'同桌想借橡皮，又不想打断课堂。用 A 键和绿灯，告诉掌控板该怎么做。',
      ask:'像跟同桌说话一样，写一句就好。', hint:'谁做了什么？别人会看到什么？',
      test:'没有人碰按键时，应该发出求助信号吗？', choices:['应该','不应该'], correct:1,
      explain:'要等有人按键，亮灯才代表求助。',
      checks:[['谁来触发？',/(按|摁|点|碰|摸).{0,5}a|a.{0,4}(按|摁|点|碰)/],['别人看到什么颜色的灯？',/绿.{0,5}(灯|亮)|灯.{0,6}绿/],['灯是亮还是灭？',/(亮|开|发光|闪|变绿|发绿光)/]],
      scene:['待命','按 A','求助','green']
    },
    {
      name:'排好步骤', title:'拍照倒计时', color:'#ffc46b',icon:'list',
      brief:'按 B 启动，先在屏幕显示“准备”，等 3 秒再显示“拍照”。请把每一步交代给掌控板。',
      ask:'可以换行，也可以用“先、再、最后”。',hint:'如果两句话同时出现，同学有时间摆好姿势吗？',
      test:'按下 B 后只过了 2 秒，屏幕上是哪两个字？',choices:['准备','拍照','没有字'],correct:0,
      explain:'准备画面要留满 3 秒，之后才换成拍照。',
      checks:[['用哪个键启动？',/按.{0,4}b|b.{0,3}按/],['两次显示之间，留多长时间？',/准备.*3秒.*拍照/],['让哪个设备把字显示出来？',/屏|显示|写出|出现|打出/]],
      scene:['待命','按 B','准备','amber']
    },
    {
      name:'补全条件', title:'窗边小夜灯',color:'#70d6ff',icon:'branch',
      brief:'持续观察光线。读数低于 200 时开灯，其他时候关灯。怎样让灯一直跟着环境变化？',
      ask:'两边都要说清楚，正好是 200 也别漏掉。',hint:'先想 199、200 和 201 怎么办，再想下一次什么时候读。',
      test:'读数依次是 199、200、201，灯会怎样？',choices:['亮、亮、灭','灭、亮、亮','亮、灭、灭'],correct:2,
      explain:'200 不小于 200。每次测量都要重新判断。',
      checks:[['只测一次还是持续检测？',/1直|持续|不停|不断|循环|重复|反复|每|实时|随时/],['哪种光线读数要开灯？',/(光|亮度|读数).*(低于|小于|不到|少于|不足|<)200(?!\d).{0,12}(开灯|点亮|亮灯|灯亮|打开)/],['等于 200 和更亮时呢？',/(否则|不然|其他|其它|其余|剩下|大于等于200|不小于200|>=200|至少200|达到200|200及以上|200以上|200或更高).{0,10}(关|灭|不亮)/]],
      scene:['光线 260','遮住光线','光线 120','amber']
    },
    {
      name:'设计返回',title:'校园导览牌',color:'#bda6ff',icon:'back',
      brief:'开机先看校园地图。按 A 进入图书馆介绍，按 B 返回地图。在地图上误按 B 怎么办？',
      ask:'想想当前在哪一页，同一个按钮在不同页面能做什么。',hint:'画两个方框，分别写地图和图书馆。每条箭头从哪出发？',
      test:'从地图开始，依次按 A、B、B，最后应该在哪儿？',choices:['校园地图','图书馆','空白页'],correct:0,
      explain:'返回要有明确目的地。已经在地图上时，B 不再退出。',
      checks:[['开机显示哪个页面？',/(开机|开始|初始|先|启动|默认).{0,12}(地图|首页|主页)/],['怎样去图书馆？',/a.{0,14}(图书|介绍)/],['按什么回到地图？',/b.{0,12}(回|退|显示|切换|到).{0,6}(地图|首页|主页|主界面)/],['在首页误按 B 怎么办？',/(再|误|地图|首页|主页|主界面).{0,15}b.{0,10}(不|无|没|保持|仍|还|留|忽略|停)/]],
      scene:['地图','按 A','图书馆','violet']
    },
    {
      name:'分清手势',title:'跳绳计数器',color:'#ff9d8d',icon:'hold',
      brief:'同一个 A 键，短按加 1，按满 2 秒清零。一次按住只能算一个动作，松手时也不能多加分。',
      ask:'从按下写到松手，说明恰好 2 秒算哪一种。',hint:'手指刚按下时，掌控板知道你会按多久吗？什么时候才确定是短按？',
      test:'已经跳了 5 个，按住 A 恰好 2 秒再松开，最后是多少？',choices:['6','0','1'],correct:1,
      explain:'满 2 秒已经触发清零，松手不应再加 1。',
      checks:[['哪个按键负责计数？',/a/],['什么时候能确定是短按并加 1？',/(短按|2秒内|小于2秒|不到2秒|不足2秒|没到2秒|<2秒|未满2秒).{0,18}(加1|\+1|增加1|记1|加分)/],['满 2 秒如何处理？',/(满|达到|长按|按住|不少于|大于等于|至少|>=|到)a?键?2秒.{0,12}(清0|归0|重置|变成0)/],['怎样避免重复触发？',/只.{0,6}1次|不再|不重复|不能再|不会再|不加|互斥|只算1|忽略|不触发|不执行/],['松开时还要做什么？',/松|放开|抬起/]],
      scene:['5','长按 A','0','coral']
    },
    {
      name:'审查 AI',title:'给机器人挑错',color:'#6ef4be',icon:'check',
      brief:'新作品是阅读计时器。短按 B 暂停，按满 3 秒返回书架。请检查这份 AI 示例，指出错误，再独立写出正确规则。',
      sample:'按下 B 立即暂停。只要按住达到 3 秒，就每秒返回书架一次。',
      ask:'先说它哪里会做错，再写出你的改法。',hint:'试着把 B 按住 5 秒。会先发生什么，随后又发生几次？',
      test:'从阅读页按住 B 5 秒再松开，应该发生什么？',choices:['先暂停再返回','多次返回','仅返回一次'],correct:2,
      explain:'长按不应先暂停。触发一次返回后，要等下一次新按下。',
      checks:[['写清新的按键和短按结果。',/b.*(短按|不到3秒|未满3秒|小于3秒|<3秒|不足3秒).{0,15}暂停|(短按|不到3秒|未满3秒|不足3秒).{0,8}b.{0,8}暂停/],['长按的时间与目的地是什么？',/3秒.{0,15}(回|退|去|到).{0,6}书架/],['松开与再次触发怎么处理？',/松|放开|抬起/],['一次长按会返回几次？',/只.{0,10}1次|不重复|不能重复|仅.{0,8}1次|不再触发|忽略/]],
      scene:['阅读','长按 B','书架','green']
    }
  ];
  function normalize(text){
    return text.toLowerCase().replace(/[Ａ-Ｚａ-ｚ０-９]/g,s=>String.fromCharCode(s.charCodeAt(0)-65248))
      .toLowerCase().replace(/[\s，。！？、“”‘’：；,.]/g,'').replace(/[一二三两零]/g,s=>({'一':1,'二':2,'三':3,'两':2,'零':0})[s]).replace(/≥/g,'>=');
  }
  function inspect(i,text,critique){
    const t=normalize(text), q=normalize(critique||'');
    const missing=stages[i].checks.filter(c=>!c[1].test(t)).map(c=>c[0]);
    if(normalize(stages[i].brief)===t)missing.unshift('试着用自己的话说，别把题目原样交给掌控板。');
    if(i===0&&/不亮|别亮|关灯|熄|不按|不要|不打开/.test(t))missing.push('检查求助时灯的状态。');
    if(i===2&&/小于等于200|<=200|超过200才关/.test(t))missing.push('再核对一下等于 200 的情况。');
    if(i===4&&/超过2秒|大于2秒/.test(t)&&!/大于等于/.test(t))missing.push('超过 2 秒和满 2 秒是一样的吗？');
    if(i===5&&(!/暂停|先|立即|马上/.test(q)||!/重复|每秒|1直|多次|好几次|反复|几次|不停/.test(q)))missing.unshift('AI 对按下那一刻和持续按住，各有什么误判？');
    return missing;
  }
  function submit(record,input){
    const i=input.i, stage=stages[i];
    if(!Number.isInteger(i)||!stage||i>(record.next||0))throw Error('请先完成前一步。');
    const text=String(input.text||'').trim(),critique=i===5?String(input.critique||'').trim():'';
    if(!text||text.length>500||critique.length>240||(i===5&&!critique))throw Error('先把自己的想法写完整。');
    if(!Number.isInteger(input.choice)||!stage.choices[input.choice])throw Error('请先选一个预测结果。');
    const history=record.history||(record.history={}), old=history[i]||[];
    const missing=inspect(i,text,critique);
    const attempt={text,critique,choice:input.choice,hint:!!input.hint||!!record.hints?.[i],missing,correct:stage.correct===input.choice,time:Date.now()};
    attempt.pass=attempt.correct&&!missing.length;
    history[i]=old.length>=5?[old[0],...old.slice(-3),attempt]:old.concat(attempt);
    if(attempt.pass&&record.request===i)delete record.request;
    if(attempt.pass&&i===(record.next||0))record.next=i+1;
    if(record.revise===i&&attempt.pass)delete record.revise;
    return attempt;
  }
  const examples=[['信号灯','按 A 打开绿灯。按 B 关闭所有灯。'],['长短按','短按 A 打开蓝灯。长按 A 2秒关闭所有灯。'],['小夜灯','光线低于200时点亮黄灯，否则关灯。'],['触摸屏','触摸 P 显示你好。触摸 Y 显示出发。']];
  function proof(record,input){
    if(record.next!==6||record.revise!=null)throw Error('先完成六步练习和老师的修改建议。');
    const idea=String(input.idea||'').trim(), test=String(input.test||'').trim();
    if(!idea||!test||idea.length>500||test.length>240||normalize(idea)===normalize(test))throw Error('请分别写出自己的规则和验证方法。');
    const prior=examples.map(item=>item[1]).concat(Object.values(record.history||{}).flat().map(x=>x.text));
    if(prior.some(text=>normalize(text)===normalize(idea)))throw Error('这是做过的练习或示例。换个用途，自己设计一个新动作吧。');
    record.proof={idea,test,time:Date.now()};
  }
  return {stages,inspect,submit,examples,proof};
});
