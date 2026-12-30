'use strict';
(()=>{
const $=id=>document.getElementById(id), host=$('app'), stages=Skills.stages;
const demo=document.documentElement.dataset.mode==='demo'||new URLSearchParams(location.search).get('preview')==='1';
const token=demo?'':localStorage.getItem('v5test.stuToken');
let me={id:'demo',name:'体验者'}, record={}, hasAI=false, art, timers=[], serial, toastTimer, generation=0;
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=i=>String(i+1).padStart(2,'0');
const icons={
 signal:'M9 16h6m-5 4h4M8 13a6 6 0 1 1 8 0l-1 3H9z',
 list:'M9 6h12M9 12h9M9 18h7M4 6h.1M4 12h.1M4 18h.1',
 branch:'M12 2l5 5-5 5-5-5zM7 7H4v12h5m8-12h3v12h-5m-9-3 3 3-3 3m12-6-3 3 3 3',
 back:'M4 9h11a6 6 0 1 1 0 12h-4M9 4 4 9l5 5',
 hold:'M12 7v5l3 2M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0',
 check:'M4 5h16v12h-9l-5 4v-4H4zM8 11l3 3 5-6',
 arrow:'M4 12h16m-6-6 6 6-6 6',plus:'M12 4v16M4 12h16',
 launch:'M5 19 19 5M7 5h12v12',book:'M3 5h7l2 2 2-2h7v14h-7l-2 2-2-2H3zM12 7v14'
};
function icon(k){return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="'+icons[k]+'"/></svg>'}
function toast(text){$('toast').hidden=false;$('toast').textContent=text;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,4100)}
function dialog(title,html){
 const d=$('modal');d.innerHTML='<div class="row between"><h2>'+esc(title)+'</h2><button class="btn small" id="dismiss">关闭</button></div>'+html;
 $('dismiss').onclick=()=>d.close();d.showModal()
}
const key=k=>'mb5.'+(demo?'demo':'test')+'.'+me.id+'.'+k;
function get(k,otherwise){try{return JSON.parse(localStorage.getItem(key(k)))??otherwise}catch{return otherwise}}
function put(k,x){try{localStorage.setItem(key(k),JSON.stringify(x))}catch{toast('浏览器没有保存空间，请先下载代码。')}}
async function api(path,data){
 const opts={headers:{'x-stu-token':token,'x-test-mode':'1','Content-Type':'application/json'}};
 if(data){opts.method='POST';opts.body=JSON.stringify(data)}
 const r=await fetch('/api/stu/'+path,opts);
 if(r.status===401){location.replace('index.html');throw Error('请重新登录')}
 const j=await r.json();if(!j.ok)throw Error(j.error||'连接失败，请重试。');return j;
}
async function sync(data){
 if(demo){
   record=get('record',{});
   let attempt;
   if(data?.action==='submit')attempt=Skills.submit(record,data);
   if(data?.action==='proof')Skills.proof(record,data);
   if(data?.action==='hint'){record.hints=record.hints||{};record.hints[data.i]=true}
   put('record',record);return attempt;
 }
 const j=await api('mastery',data);me=j.student;record=j.record;hasAI=j.hasAI;return j.attempt
}
function reset(){
 if(art)art.stop();art=null;timers.forEach(clearTimeout);timers=[];
 if(serial?.connected)serial.disconnect().catch(()=>{});
 serial=null;window.onmessage=null;
}
function approved(){return me.isTeacher||['approve','open'].includes(record.access)}
function next(){return record.revise??Math.min(record.next||0,5)}
function label(){
 if(record.next===6&&!record.proof&&!approved()&&record.revise==null)return '请在自由创作里，用自己的作品设计一次验证。';
 if(demo)return '本机体验 · 进度仅保存在这个浏览器';
 if(record.access==='approve')return '老师已确认 · 可以使用 AI 生成代码';
 if(approved())return '老师已开放 AI 代码协作';
 if(record.request!=null)return '已请老师查看第 '+(record.request+1)+' 步';
 if(record.revise!=null)return '请修改第 '+(record.revise+1)+' 步，再交给老师';
 return record.next===6?'已完成练习，等待老师核对':'独立练习中 · 本地创作随时可用'
}
function home(){
 const complete=record.next===6&&record.revise==null;
 host.innerHTML=`<div class="hero"><div class="copy">
 <div class="tag">掌控板 2.0　 /　mPython</div>
 <h1>说出你的想法，<br>让<em>掌控板</em>动起来。</h1>
 <p>先把规则讲明白，再做一件自己的作品。</p>
 <div class="row actions"><a class="btn mint" href="#learn">${complete?'回看练习':record.next?'继续闯关':'开始闯关'} ${icon('arrow')}</a>
 <a class="btn light" href="#make">${icon('plus')} 自由创作</a></div>
 </div><canvas id="art" aria-label="漂浮在星球之间的掌控板，屏幕上是一张笑脸"></canvas></div>
 <div class="subhead"><h2>我的表达力　<small>${record.next||0} / 6</small></h2><button class="link" id="report">查看记录 ↗</button></div>
 <div class="route card">${stages.map((s,i)=>`<button class="${!complete&&next()===i?'now':i<record.next?'done':''}" data-level="${i}">
 <b style="--c:${s.color}">${icon(s.icon)}</b>${s.name}<small>${record.revise===i?'请修改':i<record.next?'已练习':i===next()?'现在开始':'第 '+num(i)+' 步'}</small></button>`).join('')}</div>
 <div class="subhead"><span class="muted">${label()}</span>${demo?'<button class="link" id="resetDemo">清除体验记录</button>':'<a class="link" href="workbench.html">班级与个人空间 ↗</a>'}</div>
 ${record.note?'<div class="msg">老师留言　'+esc(record.note)+'</div>':''}`;
 art=BoardArt($('art'));bindLevels();
 $('report').onclick=()=>{
  dialog('我的练习记录','<p class="muted spaced">'+label()+'</p>'+(record.proof?'<blockquote>我的作品：'+esc(record.proof.idea)+'<br>验证：'+esc(record.proof.test)+'</blockquote>':'')+stages.map((s,i)=>{
   const history=record.history?.[i]||[],last=history.at(-1);
   return `<details><summary>${num(i)}　${s.name}　<small>${last?(record.hints?.[i]?'看过提示':'未点提示'):'未提交'}</small></summary>`+
    history.map((x,k)=>`<blockquote>${k?'修改':'首次'} · ${esc(x.critique)} ${esc(x.text)}<br>预测：${esc(s.choices[x.choice])} · ${x.correct?'符合目标':'再试试'}</blockquote>`).join('')+'</details>'
  }).join('')+'<p class="muted">练习检查只认部分说法，老师根据原话和演示确认能力。</p>')
 };
 if(demo)$('resetDemo').onclick=()=>{if(confirm('清除本机体验进度、草稿与作品？')){Object.keys(localStorage).filter(k=>k.startsWith(key(''))).forEach(k=>localStorage.removeItem(k));render()}}
}
function bindLevels(){
 host.querySelectorAll('[data-level]').forEach(b=>b.onclick=()=>{
   const i=+b.dataset.level;
   if(i>(record.next||0))return dialog(stages[i].name,'<p class="spaced">'+esc(stages[i].brief)+'</p><p class="msg">先完成「'+stages[next()].name+'」。自由创作随时可以打开。</p>');
   location.hash='learn/'+i
 })
}
function experiment(i,s){
 const box=$('controls'), log=$('sceneLog');
 let state=0, active=false;
 const show=(text,color='off',key='')=>art.set({text,color,key});
 const btn=(id,label)=>'<button class="btn small light" id="'+id+'">'+label+'</button>';
 const after=(f,ms)=>timers.push(setTimeout(f,ms));
 function control(name,text,fn){box.insertAdjacentHTML('beforeend',btn(name,text));$(name).onclick=fn}
 function flash(text){log.textContent=text}
 function restore(){timers.forEach(clearTimeout);timers=[];state=0;active=false;show(s.scene[0]);flash('试试目标效果');if(i===2)$('lux').value=260}
 if(i===0)control('press','按 A',()=>{show('求助','green','A');flash('绿灯亮了')});
 if(i===1)control('press','按 B',()=>{
   if(active)return;active=true;show('准备','amber','B');flash('准备中…');
   after(()=>{show('拍照','green');flash('3 秒到了');active=false},3000)
 });
 if(i===2){
   box.innerHTML='<input type="range" id="lux" aria-label="光线读数" min="0" max="400" value="260">';
   function change(){const n=+$('lux').value;show('光线 '+n,n<200?'amber':'off');flash(n<200?'亮灯':'关灯')}
   $('lux').oninput=change;[199,200,201].forEach(n=>control('v'+n,n,()=>{$('lux').value=n;change()}))
 }
 if(i===3){
   control('onA','A',()=>{state=1;show('图书馆','violet','A');flash('进入介绍页')});
   control('onB','B',()=>{show('地图','off','B');flash(state?'回到地图':'已在地图，页面不变');state=0})
 }
 if(i>=4){
   const letter=i===4?'A':'B',sec=i===4?2:3;
   let start=0,timeout=0;
   function long(){clearTimeout(timeout);active=false;state=i===4?-5:-1;show(s.scene[2],s.scene[3],letter);flash('只执行一次长按动作')}
   function short(){clearTimeout(timeout);active=false;state++;show(i===4?String(5+state):'暂停','cyan');flash('松开时执行短按')}
   control('press','按住 '+letter,()=>{});
   const b=$('press');b.style.touchAction='none';b.style.userSelect='none';
   b.oncontextmenu=e=>e.preventDefault();
   function down(){if(active)return;
     if(state===-1&&i===5){flash('现在已回到书架，重置后再试。');return}start=performance.now();active=true;flash('按住中，满 '+sec+' 秒触发长按');timeout=setTimeout(long,1000*sec);timers.push(timeout)}
   function up(){if(active)(performance.now()-start>=1000*sec?long:short)()}
   b.onpointerdown=e=>{b.setPointerCapture(e.pointerId);down()};b.onpointerup=up;
   b.onpointercancel=()=>{clearTimeout(timeout);active=false;flash('已取消')};
   b.onkeydown=e=>{if([' ','Enter'].includes(e.key))down()};b.onkeyup=up;
   control('edge','模拟满 '+sec+' 秒',long)
 }
 control('restart','重置',restore);restore()
}
function learn(i){
 const s=stages[i],old=record.history?.[i]?.at(-1);
 const draft=get('draft'+i,old||{});let choice=draft.choice??-1,hint=!!record.hints?.[i];
 host.innerHTML=`<div class="stageNav">${stages.map((z,k)=>`<button data-level="${k}" class="${k===i?'on':k<record.next?'done':''}">${num(k)}　${z.name}</button>`).join('')}</div>
 <div class="split">
 <div class="night"><div class="tag">第 ${num(i)} 步　/　${s.name}</div><h2>${s.title}</h2><p>${s.brief}</p>
 <canvas id="art" aria-label="掌控板目标效果演示"></canvas>
 <div id="controls" class="row"></div><p class="muted spaced" style="text-align:center" id="sceneLog"></p></div>
 <div class="card">
 ${record.revise===i?'<div class="msg">老师请你再试试。'+esc(record.note)+'</div>':''}
 ${s.sample?`<blockquote>AI 示例（有错误）<br>${s.sample}</blockquote><label for="critique">它哪里会做错？</label><textarea maxlength="240" id="critique">${esc(draft.critique)}</textarea>`:''}
 <div class="row between"><h2>${s.sample?'写出改法':'你的说法'}</h2><button class="link" id="hint">给我一个提示</button></div>
 <p class="muted">${s.ask}</p><div id="cue" class="msg">${hint?s.hint:''}</div>
 <textarea class="spaced" id="words" aria-label="你的说法" maxlength="500" placeholder="我想让掌控板…">${esc(draft.text)}</textarea>
 <p class="heading">${s.test}</p><div class="choice">${s.choices.map((t,j)=>`<button data-answer="${j}" aria-pressed="${choice===j}">${t}</button>`).join('')}</div>
 <div id="feedback" role="status"></div>
 <div class="row spaced"><button class="btn main" id="submit">检查我的规则 ${icon('arrow')}</button>
 ${!demo&&old?'<button class="link" id="ask">请老师看</button>':''}</div>
 <p class="muted spaced">对照目标检查关键词和预测。板上演示的是目标效果。</p>
 </div></div>`;
 bindLevels();art=BoardArt($('art'),{text:s.scene[0]});experiment(i,s);
 const input=()=>({i,text:$('words').value,critique:$('critique')?.value||'',choice,hint});
 function changed(){put('draft'+i,input());$('feedback').innerHTML=''}
 $('words').oninput=changed;if($('critique'))$('critique').oninput=changed;
 host.querySelectorAll('[data-answer]').forEach(b=>b.onclick=()=>{
   choice=+b.dataset.answer;host.querySelectorAll('[data-answer]').forEach(a=>a.setAttribute('aria-pressed',String(a===b)));changed()
 });
 $('hint').onclick=async()=>{
   try{await sync({action:'hint',i});hint=true;$('cue').textContent=s.hint;changed()}catch(e){toast(e.message)}
 };
 const review=async()=>{try{await sync({action:'review',i});toast('老师会看到你的原话和预测结果。')}catch(e){toast(e.message)}};
 if($('ask'))$('ask').onclick=review;
 $('submit').onclick=async function(){
   const payload=input();
   if(!payload.text.trim()||i===5&&!payload.critique.trim())return toast('先写下你的想法。');
   if(choice===-1)return toast('先选一个预测结果。');
   this.disabled=true;
   try{
    const result=await sync({action:'submit',...payload});
    if(!this.isConnected||JSON.stringify(input())!==JSON.stringify(payload))return;
    const el=$('feedback');
    const nextStep=i<5?'#learn/'+(i+1):'#make';
    el.innerHTML=result.pass?`<div class="msg good"><b>预测符合目标，关键线索已找到。</b><br>${s.explain}<br>${i===5?label():''}</div>
    <a class="btn mint" href="${nextStep}">${i<5?'下一步':'去自由创作'} ${icon('arrow')}</a>`:
    `<div class="msg">${result.missing.length?'我没读明白：'+esc(result.missing[0]):'请再试一下目标效果，对照你的预测。'}</div>`;
    if(!demo&&!$('ask')&&!result.pass){
      this.insertAdjacentHTML('afterend','<button id="ask" class="link">请老师看</button>');$('ask').onclick=review
    }
    el.scrollIntoView({block:'nearest'})
   }catch(e){toast(e.message)}finally{this.disabled=false}
 }
}
function localPlan(idea){
 const text=idea.replace(/(按下|长按|短按|按键|按|触摸键|触摸)\s*([abpython])/gi,(_,a,b)=>a+b.toUpperCase()).replace(/亮起?([红绿蓝黄白])灯/g,'点亮$1灯').replace(/点点亮/g,'点亮').replace(/按下([AB])/g,'按$1');
 const m=text.match(/(光线|光照|声音|音量)(?:值|强度|读数)?(小于|低于|大于|超过|<|>)\s*(\d+)[时，就，\s]*(?:打开|点亮|开)([红黄蓝白绿])?灯[，。；,\s]*(?:否则|不然|其他时候)(?:关闭|关|熄灭)(?:所有)?灯[。！\s]*$/);
 if(m&&/^(一直|持续|不断|如果|当|循环|检测|，|\s)*$/.test(text.slice(0,m.index))){
  const n=Number(m[3]), color=m[4]||'白',op=['小于','低于','<'].includes(m[2])?'<':'>';
  if(n>4095)throw Error('先在仿真里观察读数，试试 0 到 4095 之间的分界值。');
  const rgb={红:'(80, 0, 0)',绿:'(0, 80, 0)',蓝:'(0, 0, 80)',黄:'(80, 65, 0)',白:'(60, 60, 60)'};
  return {flow:[`反复读取${m[1]}`,`${op==='<'?'低于':'高于'} ${n} → 点亮${color}灯`,'其他情况 → 关灯'],
   code:`from mpython import *
from time import sleep_ms

while True:
    value = ${/光/.test(m[1])?'light':'sound'}.read()
    if value ${op} ${n}:
        color = ${rgb[color]}
    else:
        color = (0, 0, 0)
    for i in range(3):
        rgb[i] = color
    rgb.write()
    sleep_ms(100)`};
 }
 if(/如果|否则|低于|大于|小于|光线|声音|返回|计数|倒计时|暂停|加分|清零|不要|不能|禁止|不亮|不按|不闪/.test(text))
   throw Error('这个想法超出了本地规则。可以手写程序或把想法交给 AI 一起梳理。');
 const parsed=MBEngine.parse(text);
 if(/长按/.test(text)&&/([一二三四五六七八九十]|[.．]\d+)秒/.test(text))throw Error('长按时间请用整数，例如“长按 A 2秒”。');
 if(!parsed.ok.length||parsed.fails.length)throw Error('还没读懂“'+(parsed.fails[0]?.sentence||idea).slice(0,40)+'”。请把触发和动作写在一起，或选 AI 讨论。');
 const times=Array.from(new Set(Array.from(text.matchAll(/长按(?:按键|键)?\s*[AB]\s*(\d+)秒/g),m=>Number(m[1]))));
 if(times.length>1||times[0]>30||times[0]===0)throw Error('本地规则只支持统一的长按时间（1 至 30 秒）。');
 const sec=times[0]||1;
 let code=MBEngine.generateCode(parsed.ok).replace(/LONG_PRESS_MS = 1000[^\n]*/,'LONG_PRESS_MS = '+sec*1000);
 return {flow:parsed.ok.map(x=>MBEngine.trigLabel(x.trig).replace('长按','长按 '+sec+' 秒 ' )+' → '+x.actions.map(MBEngine.actionLabel).join('、')),code}
}
function make(){
 const d=get('project',{});
 host.innerHTML=`<div class="subhead" style="margin-top:0"><h2>自由创作</h2><div class="row">
 <button class="link" id="empty">新建作品</button><a class="btn small" href="#works">我的作品</a></div></div>
 <div class="split">
 <div class="card"><input id="title" maxlength="30" aria-label="作品名" placeholder="给作品起个名字" value="${esc(d.title)}">
 <label for="idea">你想做什么？</label><textarea id="idea" maxlength="500" placeholder="可以写一句话，也可以把每个动作分行写。">${esc(d.idea)}</textarea>
 <details id="proofBox" ${record.next===6&&!record.proof?'open':''}>
 <summary class="link">用自己的作品证明我会设计</summary>
 <p class="muted">上面写一个新想法。下面选一种容易出错的操作，写出你预计的结果。</p>
 <textarea id="probe" maxlength="240" aria-label="我的验证方法" placeholder="如果我连续按两次……">${esc(d.probe??record.proof?.test)}</textarea>
 <button class="btn small spaced" id="commitProof">${demo?'记录我的设计':'交给老师看'}</button>
 <p class="muted" id="proofResult">${record.proof?'已有一份验证记录。':record.next===6?'':'可以先保存草稿，六步练习后提交。'}</p></details>
 <div class="row spaced" id="examples"><small>试试</small></div>
 <div class="row spaced"><button class="btn main" id="plan">整理本地规则</button><button class="btn" id="ai">和 AI 讨论 ${icon('launch')}</button></div>
 <details><summary class="muted">本地规则能做什么？</summary><p class="muted">A / B 短按或长按、触摸 P Y T H O N，控制灯光或屏幕。也可按示例写光线或音量判断。先看流程有没有漏掉你的意思。复杂想法可以交给 AI 或手写代码。</p></details>
 <div id="flow" class="steps"></div><div id="warn" class="msg"></div>
 <button id="build" class="btn mint" hidden>流程符合我的想法，生成程序</button>
 <div class="row between spaced"><label for="code">mPython 程序</label><button class="link" id="download">下载 main.py</button></div>
 <textarea id="code" maxlength="20000" spellcheck="false" placeholder="# 这里也可以直接写代码">${esc(d.code)}</textarea>
 <div class="row spaced"><button class="btn main" id="save">保存作品</button><span class="muted" id="state"></span></div></div>
 <div class="night"><div class="row between" style="justify-content:space-between"><h2>掌控板实验台</h2><span class="tag">2.0</span></div>
 <p id="simTip">生成或写好代码后，在这里试一试。</p>
 <div id="preview"><canvas id="art" aria-label="掌控板预览"></canvas></div>
 <div class="row spaced"><button class="btn mint" id="run">运行仿真</button><button class="btn light" id="connect">连接真板</button><button class="btn light" hidden id="flash">写入掌控板</button></div>
 <p class="spaced" id="simLog" role="status"></p>
 </div></div>`;
 art=BoardArt($('art'));let plan=null,frame,ready=false;
 const idea=$('idea'),code=$('code'),title=$('title');
 const project=()=>({title:title.value,idea:idea.value,probe:$('probe').value,code:code.value,flow:plan?.flow.join('\n')||''});
 function cache(){put('project',project());$('state').textContent='本机草稿'}
 function send(run=false){if(ready)frame.contentWindow.postMessage({code:code.value,run},'*')}
 function clearPlan(){plan=null;$('flow').innerHTML='';$('warn').textContent='';$('build').hidden=true}
 $('probe').oninput=cache;
 $('commitProof').onclick=async function(){
   this.disabled=true;
   try{
     await sync({action:'proof',idea:idea.value,test:$('probe').value});
     $('proofResult').textContent=demo?'已记录在本机，可回到首页查看。':'老师现在可以看到你的设计和验证方法。';
     cache()
   }catch(e){$('proofResult').textContent=e.message}finally{this.disabled=false}
 };
 title.oninput=cache;idea.oninput=()=>{clearPlan();if(code.value)$('warn').textContent='想法变了，下面的程序还没有更新。';cache()};
 code.oninput=()=>{clearPlan();cache();send()};
 $('empty').onclick=()=>{if((idea.value||code.value||title.value||$('probe').value)&&!confirm('当前草稿会被清空。要新建吗？'))return;put('project',{});render()};
 const examples=Skills.examples;
 examples.forEach(([name,text])=>{
   const b=document.createElement('button');b.className='link';b.textContent=name;
   b.onclick=()=>{if(idea.value&&!confirm('用示例替换当前的想法？'))return;idea.value=text;idea.oninput()};$('examples').appendChild(b)
 });
 $('plan').onclick=()=>{
   clearPlan();
   if(!idea.value.trim())return toast('先说说你要做什么。');
   try{plan=localPlan(idea.value.trim());$('flow').innerHTML=plan.flow.map(f=>'<span>'+esc(f)+'</span>').join('');
     $('build').hidden=false;$('build').scrollIntoView({block:'nearest'})
   }catch(e){$('warn').textContent=e.message}
 };
 $('build').onclick=()=>{
   if(!plan||code.value&&!confirm('用新程序替换代码区的内容？'))return;
   code.value=plan.code;cache();send();$('build').hidden=true;$('simTip').textContent='先猜猜会怎样，再运行仿真。';$('run').scrollIntoView({block:'nearest'})
 };
 $('ai').onclick=()=>{
   if(!idea.value.trim())return toast('先写自己的想法，AI 才知道从哪里开始。');
   if(demo||!hasAI)return dialog('带着想法去讨论',`<p class="msg">${demo?'公开体验版不连接 AI，想法保存在本机。':'老师还没有接入 AI。草稿已保留，可以先用本地规则或手写程序。'}</p><h3>先想一个问题</h3><p>${/屏|页|菜单/.test(idea.value)?'用户走错页面，要怎么回到开始的地方？':/长按|短按/.test(idea.value)?'按住不放或松开时，会多执行一次吗？':'第一次成功后，再触发一次会发生什么？'}</p>`);
   sessionStorage.setItem('studioIdea.'+me.id,idea.value);location.href='chat.html?studio=1'
 };
 window.onmessage=e=>{
   if(e.source!==frame?.contentWindow)return;
   if(e.data?.ready){ready=true;send(true)}
   if(e.data?.error)$('simLog').textContent='检查程序：'+e.data.error
 };
 $('run').onclick=()=>{
   if(!code.value.trim())return toast('先写代码或确认流程生成程序。');
   art.stop();ready=false;$('simLog').textContent='';$('simTip').textContent='点按虚拟按键，检查实际效果。';
   frame=document.createElement('iframe');frame.title='掌控板仿真';frame.sandbox='allow-scripts allow-modals';frame.src='play.html';
   $('preview').replaceChildren(frame);frame.scrollIntoView({block:'nearest'})
 };
 $('download').onclick=()=>{
   if(!code.value.trim())return toast('还没有程序。');
   const a=document.createElement('a');a.download='main.py';a.href=URL.createObjectURL(new Blob([code.value],{type:'text/plain'}));a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000)
 };
 $('save').onclick=async function(){
   const x=project();if(!x.code.trim())return toast('先写一段可以运行的程序。');
   if(!x.title.trim()){title.focus();return toast('先给作品起个名字。')}
   this.disabled=true;
   try{
     if(demo)put('works',[{...x,time:new Date().toISOString()},...get('works',[])].slice(0,30));
     else await api('space/save',{...x,type:'edit',publish:false});
     cache();$('state').textContent=demo?'已保存到本机':'已保存到个人空间';toast($('state').textContent)
   }catch(e){toast(e.message)}finally{this.disabled=false}
 };
 $('connect').onclick=async function(){
   if(!MBSerial.isSupported())return toast('真板需要电脑上的 Chrome 或 Edge 和 USB 数据线。手机可以先仿真。');
   try{
    if(serial?.connected){await serial.disconnect();this.textContent='连接真板';$('flash').hidden=true;return}
    serial=new MBSerial({onOutput:t=>{if($('simLog'))$('simLog').textContent=t.slice(-150)}});
    await serial.connect();this.textContent='断开连接';$('flash').hidden=false
   }catch(e){toast('连接未完成，请检查数据线和串口。')}
 };
 $('flash').onclick=async function(){
   if(!code.value.trim())return toast('还没有程序。');
   if(!confirm('将替换真板里的 main.py 并运行。已备份原程序吗？'))return;
   this.disabled=true;
   try{await serial.writeProgram(code.value);toast('已写入掌控板。')}catch(e){toast('写入失败，请检查连接。')}finally{this.disabled=false}
 }
}
async function library(){
 const n=generation, list=demo?get('works',[]):(await api('space')).programs.reverse();
 if(n!==generation)return;

 host.innerHTML=`<div class="subhead"><h2>我的作品</h2><a href="#make" class="btn main">回到创作</a></div>
 <p class="muted">${demo?'保存在当前浏览器，最多 30 个版本。':'保存在个人空间，点开版本继续创作。'}</p>
 <div class="grid works spaced">${list.map((w,i)=>`<button class="card work" data-id="${i}"><small>${esc(w.time?.slice(0,10))}　版本 ${w.version||list.length-i}</small><h3>${esc(w.title||'未命名作品')}</h3><p>${esc(w.idea||'mPython')}</p><span class="link">继续创作 →</span></button>`).join('')||'<a class="card note" href="#make">'+icon('plus')+'做第一件作品</a>'}</div>`;
 host.querySelectorAll('[data-id]').forEach(b=>b.onclick=()=>{
   if(get('project',{}).code&&!confirm('用这个版本替换当前草稿？已保存的作品不受影响。'))return;
   put('project',list[+b.dataset.id]);location.hash='make'
 })
}
async function render(){
 const n=++generation;reset();if($('modal').open)$('modal').close();
 let [page,param]=location.hash.slice(1).split('/');
 if(!['make','works','learn'].includes(page))page='home';
 document.querySelectorAll('nav a').forEach(a=>a.classList.toggle('on',a.hash==='#'+page));
 try{
   if(!demo&&!token){location.replace('index.html');return}
   await sync();if(n!==generation)return;
   $('user').innerHTML=demo?'<button id="info">体验版 · 说明</button>':'<a href="workbench.html">'+esc(me.nick||me.name)+'</a><button id="exit">退出</button>';
   if(demo)$('info').onclick=()=>dialog('公开体验版','<p class="spaced">记录只留在本机。这里可以练习、写程序、仿真和下载。教师评阅、账号同步与在线 AI 需要完整平台。</p>');
   else $('exit').onclick=()=>{['v5test.stuToken','v5test.stuInfo','v5test.adminToken'].forEach(k=>localStorage.removeItem(k));location.href='index.html'};
   if(page==='learn')learn(Number.isInteger(+param)&&+param>=0&&+param<=Math.min(5,record.next||0)?+param:next());
   else if(page==='make')make();
   else if(page==='works')await library();
   else home();
   window.scrollTo(0,0)
 }catch(e){host.innerHTML='<div class="card">'+esc(e.message)+' <button class="link" onclick="location.reload()">重新打开</button></div>'}
}
window.addEventListener('hashchange',render);
window.addEventListener('pageshow',e=>{if(e.persisted)render()});
render();
})();
