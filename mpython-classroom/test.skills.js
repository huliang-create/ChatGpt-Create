/* Node 18+，只用独立临时文件夹和虚拟账号，不连接外部服务。 */
const assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os');
const path=require('node:path'), crypto=require('node:crypto'), {spawn}=require('node:child_process');
const skills=require('./testweb/skills.js'), net=require('node:net');
const answers=[
 '我摁一下 A，亮绿灯。',
 '按下 B，先显示准备，等三秒再显示拍照',
 '一直检测光线，低于200就开灯，否则关灯',
 '开机显示地图，按 A 进入图书馆，按 B 回到地图，在地图上按 B 不动',
 '短按A松手时加一，按住满两秒清零，只执行一次，松手不会再加一',
 '短按B松手后暂停，按满三秒只返回书架一次，松开不再执行'
];
const inputs=answers.map((text,i)=>({action:'submit',i,text,choice:[1,0,2,0,1,2][i],critique:i===5?'立即暂停不对，而且会多次返回':''}));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mp-skills-'));
const test=path.join(dir,'testdata');
const admin=crypto.randomBytes(14).toString('hex'),password=crypto.randomBytes(8).toString('hex');
async function main(){
 fs.mkdirSync(test);
 const actor={name:'示例',id:'s1',cls:'体验',pwd:crypto.createHash('sha256').update('mpython-stu:'+password).digest('hex')};
 for(const root of [dir,test])fs.writeFileSync(path.join(root,'students.json'),JSON.stringify({s1:actor}));
 const port=await new Promise(resolve=>{
  const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const n=s.address().port;s.close(()=>resolve(n))})
 });
 const srv=spawn(process.execPath,['server.js'],{cwd:__dirname,env:{PATH:process.env.PATH,CONFIG_DIR:dir,PORT:String(port),ADMIN_PASSWORD:admin},stdio:['ignore','ignore','inherit']});
 const headers={'x-test-mode':'1','Content-Type':'application/json'};
 async function api(route,body,status=200,h=headers){
  const res=await fetch('http://127.0.0.1:'+port+'/api/'+route,{method:body?'POST':'GET',body:JSON.stringify(body),headers:h});
  const j=await res.json();
  assert.equal(res.status,status,route+' '+res.status+' '+j.error);
  return j;
 }
 try{
  for(let i=0;i<60;i++){try{await api('health');break}catch{await new Promise(r=>setTimeout(r,80))}}
  const login=await api('auth/login',{name:actor.name,cls:actor.cls,pwd:password});
  const teacher={...headers,'x-admin-token':(await api('admin/login',{password:admin})).token};
  headers['x-stu-token']=login.token;
  const send=(data,code)=>api('stu/mastery',data,code);
  await api('auth/me',undefined,401,{'x-stu-token':login.token});
  await api('admin/mastery',undefined,401);
  await api('stu/chat/gencode',{},403);
  await send({action:'approve'},400);
  await send(inputs[2],400);
  await send({action:'hint',i:0});
  assert.equal((await send({...inputs[0],text:'A键'})).attempt.pass,false);
  assert.equal((await send({...inputs[0],choice:0})).attempt.pass,false);
  let record;
  for(const entry of inputs){
    const result=await send(entry);
    assert.equal(result.attempt.pass,true,JSON.stringify(result.attempt.missing));
    record=result.record;assert.equal(record.next,entry.i+1);
  }
  assert(record.history[0][0].hint);
  const review=(action,status=200,extra={})=>api('admin/mastery',{action,version:record.version,id:'s1',...extra},status,teacher);
  await review('approve',400);
  await send({action:'proof',idea:answers[0],test:'验证'},400);
  record=(await send({action:'proof',idea:'按B点亮红灯',test:'未按时应该灭'})).record;
  await review('approve',409,{version:0});
  record=(await review('revise',200,{i:5,note:'再解释一次'})).record;
  await review('approve',400);
  record=(await send(inputs[5])).record;
  record=(await review('approve')).record;
  assert.equal(record.access,'approve');
  await api('stu/chat/gencode',{},404);
  record=(await review('close')).record;
  await api('stu/chat/gencode',{},403);
  assert(!fs.existsSync(path.join(dir,'mastery.json')));
  assert(fs.existsSync(path.join(test,'mastery.json')));
  console.log('通过：六步练习、原话与提示、跨场景验证、教师复核、拒绝跳关、授权与收回、测试隔离。');
 }finally{srv.kill();await new Promise(resolve=>srv.exitCode!==null?resolve():srv.once('close',resolve))}
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
