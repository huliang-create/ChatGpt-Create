/* 原生 Canvas：掌控板、透视线路、行星和信号。无图片或字体请求。 */
window.BoardArt = function(canvas, initial){
  const c=canvas.getContext('2d'), tau=Math.PI*2;
  canvas.width=1280; canvas.height=840;
  let mode=initial||{}, t=0, id=0;
  const colors={green:'#69ffbd',violet:'#bdacff',amber:'#ffca6e',coral:'#ff8567',cyan:'#66dfff',off:'#394a67'};
  function rect(x,y,w,h,r,fill,stroke,width=2){
    c.beginPath();c.roundRect(x,y,w,h,r);
    if(fill){c.fillStyle=fill;c.fill()}
    if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke()}
  }
  function disk(x,y,r,col){c.beginPath();c.arc(x,y,r,0,tau);c.fillStyle=col;c.fill()}
  function line(points,col,w=2){
    c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.lineWidth=w;c.strokeStyle=col;c.stroke();
  }
  function label(x,y,s,size,color){
    c.fillStyle=color;c.font='bold '+size+'px system-ui,sans-serif';c.textAlign='center';c.fillText(s,x,y);
  }
  function glow(x,y,r,color){
    const g=c.createRadialGradient(x,y,1,x,y,r);g.addColorStop(0,color);g.addColorStop(1,color.slice(0,7)+'00');disk(x,y,r,g);
  }
  function grad(x,y,xx,yy,...colors){
    const g=c.createLinearGradient(x,y,xx,yy);colors.forEach((v,i)=>g.addColorStop(i/(colors.length-1),v));return g
  }
  function star(x,y,s,col){
    c.save();c.translate(x,y);c.scale(s,s);c.beginPath();c.moveTo(0,-1);
    for(let i=0;i<4;i++){c.quadraticCurveTo(.06,-.06,.78,0);c.rotate(Math.PI/2)}
    c.closePath();c.fillStyle=col;c.fill();c.restore()
  }
  function paint(){
    c.setTransform(2,0,0,2,0,0);c.clearRect(0,0,640,420);
    const accent=colors[mode.color]||colors.green;
    glow(352,190,260,'#326bad70');glow(280,240,215,'#22e8bf26');
    for(let j=0;j<73;j++){
      const x=(j*239+121)%627,y=(j*j*27+32)%392;
      disk(x,y,j%6===0?1.8:1,'rgba(188,228,255,'+(.45+.3*Math.sin(t+j))+')');
    }
    c.save();c.translate(323,219);c.rotate(-.32);
    [130,159].forEach((r,i)=>{
      c.beginPath();c.ellipse(0,0,287-i*43,r,0,0,tau);c.strokeStyle=i?'#77a9ff55':'#70ebd380';c.lineWidth=1.2;
      c.setLineDash(i?[4,9]:[]);c.stroke()
    });
    let a=t*.29;disk(287*Math.cos(a),130*Math.sin(a),6,'#7bffd2');c.restore();
    c.save();c.translate(98,96+Math.sin(t)*5);c.rotate(-.39);
    disk(0,0,29,grad(-18,-18,17,26,'#ffe09c','#ff916c','#ae4f75'));
    c.beginPath();c.ellipse(0,1,48,10,0,-.56,Math.PI+0.56);c.lineWidth=4;c.strokeStyle='#ffd99e';c.stroke();c.restore();
    star(522,56,14,'#f9d37c');star(556,69,6,'#fff');star(145,331,17,'#66ffcb');star(560,273,10,'#81aaff');
    c.save();c.translate(325,204+5*Math.sin(t));c.rotate(mode.text?0:-.135);c.translate(-144,-144);
    c.shadowColor='#030e27';c.shadowBlur=40;c.shadowOffsetY=28;
    rect(0,16,288,288,40,'#19223d');c.shadowColor='transparent';c.shadowOffsetY=0;
    rect(0,12,288,288,40,'#374b73','#637baa');
    rect(120,-10,48,24,6,'#afbdd3','#dfeaf3');rect(126,-7,36,7,3,'#172339');
    rect(0,0,288,288,40,grad(0,0,180,270,'#435e83','#243555','#182741'),'#adc3dd',2.6);
    rect(6,6,276,276,35,null,'#5e7999',1);
    for(let side of [0,1]){
      c.save();if(side){c.translate(288,0);c.scale(-1,1)}
      for(let j=0;j<4;j++){
        const k=j*6;line([[18+k,125],[18+k,163+k],[42+k,187+k],[42+k,249]],'#527091',1.4);
        disk(18+k,125,2,'#7a9fc0')
      }
      line([[58,26],[85,26],[96,36]],'#7493af',2);disk(58,26,3,'#9ebad3');
      disk(31,31,10,'#0d1a30');disk(31,31,6,'#9ab0cb');line([[28,28],[34,34]],'#465979',2);
      c.restore();
    }
    for(let k=0;k<3;k++){
      let x=110+k*34,col=mode.color?accent:[colors.green,colors.cyan,colors.coral][k];
      rect(x-10,24,20,18,5,'#111f37','#6f7e9c');glow(x,33,29,col+'88');rect(x-6,27,12,11,3,col)
    }
    rect(56,60,176,124,10,'#101828','#7489a7');
    rect(64,68,160,108,7,grad(70,70,208,180,'#0d3643','#061727'));
    for(let y=74;y<176;y+=5)line([[68,y],[220,y]],'#25869b22',1);
    if(mode.text)label(144,131,mode.text,mode.text.length>5?20:26,'#8affde');
    else {
      c.shadowColor='#58ffd5';c.shadowBlur=14;
      let blink=Math.sin(2*t)>.98?4:24;
      [115,173].forEach(x=>rect(x-7,111-blink/2,14,blink,6,'#7affd5'));
      line([[127,133],[136,141],[152,141],[161,133]],'#7affd5',5);c.shadowBlur=0
    }
    for(let x of [28,260]){
      const key=x===28?'A':'B',hit=key===mode.key;
      disk(x,91,21,'#0e1b36');disk(x,89,17,'#b57b4a');disk(x,hit?89:85,17,grad(x,70,x,106,'#ffe8ae','#ffb84d'));
      label(x,hit?95:91,key,16,'#393754')
    }
    for(let j=0;j<20;j++)rect(70+7.55*j,190,3,7,1,'#7691ae');
    label(144,220,'mPython  2.0',13,'#95acc7');
    for(let i=0;i<6;i++){
      const x=35+i*43;rect(x-17,244,34,44,[12,12,5,5],grad(x,244,x,288,'#ffe2a3','#f2b95f'));
      label(x,268,'PYTHON'[i],15,'#42374b');disk(x,279,3.4,'#664c3a')
    }
    c.restore();
    if(!mode.text){
      c.save();c.translate(502,155+Math.cos(t)*8);c.rotate(.16);
      rect(-5,-5,84,62,17,'#396199','#88aeff');label(37,36,'</>',26,'#deedff');c.restore();
      c.save();c.translate(85,227-Math.cos(t)*6);c.rotate(-.1);
      rect(-15,-10,88,48,14,'#264f61','#68ddc5');
      line([[-4,15],[10,15],[17,3],[27,28],[38,8],[45,15],[60,15]],'#72ffcd',3);c.restore()
    }
  }
  let last=0;
  function animate(now){
    if(!canvas.isConnected)return;
    if(now-last>48){last=now;t=now*.001;paint()}
    id=requestAnimationFrame(animate)
  }
  paint();
  if(!matchMedia('(prefers-reduced-motion: reduce)').matches)id=requestAnimationFrame(animate);
  return {set(value){mode=value;paint()},stop(){cancelAnimationFrame(id)}}
};
