/* 老师审核原话与预测。点击“开放”只改变 AI 权限，不记为独立掌握。 */
(function(){
 const el=id=>document.getElementById(id), stages=Skills.stages;
 let rows=[],serial=0;
 function state(r){
  if(r.request!=null)return '请求查看';
  if(r.revise!=null)return '待修改';
  if(r.access==='approve')return '已确认';
  if(r.next===6)return r.proof?'待确认':'待设计';
  return r.history?'练习中':'未开始'
 }
 function needs(r){return ['请求查看','待确认'].includes(state(r))}
 function draw(){
  const cls=el('skillClass').value,filter=el('skillFilter').value;
  const list=rows.filter(s=>!cls||s.cls===cls);
  const total=list.length,confirmed=list.filter(s=>s.record.access==='approve').length;
  const wait=list.filter(s=>needs(s.record)).length;
  const active=list.filter(s=>s.record.history&&s.record.access!=='approve'&&!needs(s.record)).length;
  el('statsText').innerHTML=[['待查看',wait],['练习中',active],['已确认',confirmed]].map(([name,n])=>'<button data-filter="'+name+'"><b>'+n+'</b>'+name+'</button>').join('');
  el('statsText').querySelectorAll('button').forEach(b=>b.onclick=()=>{el('skillFilter').value=b.dataset.filter;draw()});
  const ctx=el('distribution').getContext('2d');
  ctx.clearRect(0,0,260,260);let a=-Math.PI/2;
  [total||1,wait,active,confirmed].forEach((n,i)=>{
    const end=a+Math.PI*2*n/(total||1);
    ctx.beginPath();ctx.arc(130,130,105,a,end);ctx.lineWidth=23;ctx.strokeStyle=['#445a7e','#ffc475','#90b6ff','#72f4c6'][i];ctx.stroke();a=end;
  });
  ctx.fillStyle='white';ctx.textAlign='center';ctx.font='bold 56px system-ui';ctx.fillText(total,130,137);ctx.font='24px system-ui';ctx.fillText('学生',130,174);
  const visible=list.filter(({record:r})=>{
   if(filter==='待查看')return needs(r);
   if(filter==='练习中')return r.history&&r.access!=='approve'&&!needs(r);
   if(filter==='已确认')return r.access==='approve';
   return !filter||state(r)===filter
  }).sort((a,b)=>Number(needs(b.record))-Number(needs(a.record)));
  el('skillRows').innerHTML=visible.map(({name,id,cls,record:r})=>{
   const marks=stages.map((s,i)=>{
    const done=(r.next||0)>i,flag=r.revise===i||r.request===i;
    const kind=flag?'ask':done?(r.accepted?.[i]?'manual':r.hints?.[i]?'hinted':'ok'):r.history?.[i]?'attempt':'';
    return `<span class="${kind}" title="${s.name}">${flag?'待看':kind==='manual'?'核准':kind==='hinted'?'提示':done?'完成':kind?'尝试':'—'}</span>`
   }).join('');
   return `<button class="skillRow" data-sid="${esc(id)}"><strong>${esc(name)}<small>${esc(cls)}</small></strong>${marks}<span class="${needs(r)?'ask':''}">${state(r)}</span><span>${r.access==='open'?'单独开放':r.access==='approve'?'已开放':'未开放'} ›</span></button>`
  }).join('')||'<p style="padding:24px">当前筛选下没有学生。</p>';
  el('skillRows').querySelectorAll('button').forEach(b=>b.onclick=()=>review(rows.find(x=>x.id===b.dataset.sid)))
 }
 function review(s){
   const r=s.record,d=el('evidence'),idx=r.request??r.revise??Math.max(0,...Object.keys(r.history||{}).map(Number));
   const options=stages.map((z,i)=>r.history?.[i]?`<option value="${i}" ${idx===i?'selected':''}>${i+1} · ${z.name}</option>`:'').join('');
   d.innerHTML=`<div class="row"><h2>${esc(s.name)} · ${state(r)}</h2><button style="margin-left:auto" id="closeReview">关闭</button></div>
   <p>${r.next||0} / 6 已练习　${r.access==='open'?'已单独开放 AI，未认定掌握。':''}</p>
   ${options?'<select id="skillIndex">'+options+'</select><div id="traces"></div>':'<p>还没有练习记录。可以根据现场表现单独开放 AI。</p>'}
   ${r.proof?'<article><b>自己的作品</b><p>'+esc(r.proof.idea)+'</p><b>验证方法</b><p>'+esc(r.proof.test)+'</p></article>':r.next===6?'<p>等待学生在自由创作中提交自己的设计与验证。</p>':''}
   <label for="skillNote">给学生的反馈</label><textarea maxlength="160" id="skillNote" placeholder="例如：按住不放会怎样？请在板子上演示。">${esc(r.note)}</textarea>
   <div class="row">${options?'<button data-action="revise">请修改此步</button><button data-action="accept">人工认可此步</button>':''}
   ${r.next===6&&r.proof&&r.revise==null?'<button class="permit" data-action="approve">确认掌握并开放 AI</button>':''}
   ${['approve','open'].includes(r.access)?'<button data-action="close">收回 AI 代写权限</button>':'<button data-action="open">单独开放 AI 代写</button>'}</div><p id="reviewError"></p>`;
   el('closeReview').onclick=()=>d.close();
   function trace(){
    const i=+el('skillIndex').value,v=r.history[i],z=stages[i];
    el('traces').innerHTML=`<p>${z.brief}</p><p>${z.test}</p>`+v.map((x,k)=>`<article><small>${k?'修改':'首次'} · ${x.hint?'用过提示':'未点提示'} · ${new Date(x.time).toLocaleString('zh-CN')}</small>
    ${x.critique?'<p>对 AI 的判断：'+esc(x.critique)+'</p>':''}<div>${esc(x.text)}</div>
    <small>预测：${esc(z.choices[x.choice])} · ${x.correct?'符合目标':'请复核'}　${x.missing.length?'待核实：'+esc(x.missing[0]):'线索齐全'}</small></article>`).join('');
   }
   if(options){el('skillIndex').onchange=trace;trace()}
   d.querySelectorAll('[data-action]').forEach(b=>b.onclick=async()=>{
     const action=b.dataset.action,note=el('skillNote').value.trim();
     if(action==='revise'&&!note){el('reviewError').textContent='请写一句具体建议。';return}
     if(!confirm(s.name+'：'+b.textContent+'？'+(action==='revise'?'修改期间暂停 AI 代写。':'')))return;
     try{
       await api('/api/admin/mastery',{action,id:s.id,i:Number(el('skillIndex')?.value),version:r.version||0,note},true);
       d.close();await window.loadSkills()
     }catch(e){el('reviewError').textContent=e.message}
   });
   d.showModal()
 }
 window.loadSkills=async function(){
   const req=++serial;
   try{
    const result=await api('/api/admin/mastery',undefined,true);
    if(req!==serial)return;
    rows=result.rows;const field=el('skillClass'),current=field.value;
    field.innerHTML='<option value="">所有班级</option>'+Array.from(new Set(rows.map(x=>x.cls))).map(c=>'<option>'+esc(c)+'</option>').join('');
    field.value=current;if(field.selectedIndex<0)field.selectedIndex=0;
    draw()
   }catch(e){el('skillRows').textContent=e.message}
 };
 el('skillClass').onchange=el('skillFilter').onchange=draw;
 el('reloadSkills').onclick=window.loadSkills;
})();
