(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const base = $('base'), paint = $('paint');
  const bctx = base.getContext('2d'), ctx = paint.getContext('2d');
  let state = { image: demoImage, imageId:'initial', strokes: [] }, ready = false, drawing = null;
  let color = '#7765e8', tool = 'brush', peer = null, host = false, upstream = null;
  let connections = new Map(), previews = new Map(), pending = new Map();
  const channels = new WeakMap();
  let syncTimer;
  let reconnectTimer, connectTimer, heartbeatTimer, retryDelay=1000, lastReply=0, closing=false;
  let pendingUpload=null, uploadRetry;
  let relay=null;
  try {relay=JSON.parse(sessionStorage.getItem('colorroom-relay') || 'null');} catch (_) {}
  function peerOptions() {
    if (!relay?.url || !relay.user || !relay.password) return undefined;
    return {config:{iceServers:[
      {urls:'stun:stun.l.google.com:19302'},
      {urls:relay.url,username:relay.user,credential:relay.password}
    ]}};
  }
  function openRelaySettings() {
    $('relayUrl').value=relay?.url || '';
    $('relayUser').value=relay?.user || '';
    $('relayPassword').value=relay?.password || '';
    $('relayDialog').showModal();
  }
  $('openRelay').onclick=openRelaySettings;
  $('openRelayFromNotice').onclick=openRelaySettings;
  $('relayForm').onsubmit=e=>{
    e.preventDefault();
    const url=$('relayUrl').value.trim(), user=$('relayUser').value.trim(), password=$('relayPassword').value;
    if ((url || user || password) && (!/^turns?:[^\s]+$/i.test(url) || !user || !password)) {
      toast('Укажите адрес TURN, имя пользователя и пароль'); return;
    }
    relay=url?{url,user,password}:null;
    try {if (relay) sessionStorage.setItem('colorroom-relay',JSON.stringify(relay));
      else sessionStorage.removeItem('colorroom-relay');} catch (_) {}
    $('relayDialog').close();
    if (roomId) {
      const oldPeer=peer, oldUpstream=upstream; peer=null; upstream=null;
      clearTimeout(connectTimer); clearTimeout(heartbeatTimer); clearTimeout(syncTimer);
      oldUpstream?.close(); oldPeer?.destroy(); connections.clear(); previews.clear(); pending.clear();
      scheduleReconnect(true);
    } else toast('Настройки связи сохранены');
  };
  function notice(message='', retry=false) {
    $('syncNotice').hidden=!message;
    $('syncMessage').textContent=message;
    $('resync').hidden=!retry;
    $('openRelayFromNotice').hidden=!retry;
  }
  function channel(conn) {
    if (!channels.has(conn)) channels.set(conn,{queue:Promise.resolve(),acks:new Map()});
    return channels.get(conn);
  }
  function syncFailed() {
    clearTimeout(syncTimer);
    if (host) {toast('Не удалось передать холст участнику'); return;}
    ready=false; status('Нужна синхронизация','error');
    notice('Не удалось получить или передать фото. Повторите синхронизацию.',true);
    if (pendingUpload) {
      pendingUpload.sent=false;
      clearTimeout(uploadRetry);
      uploadRetry=setTimeout(()=>{if (pendingUpload) requestSnapshot();},2500);
    }
  }
  function waitForSnapshot(message='Передаём общий холст…', timeout=30000) {
    ready=false; drawing=null;
    status('Синхронизация…'); notice(message);
    clearTimeout(syncTimer); syncTimer=setTimeout(syncFailed,timeout);
  }
  function requestSnapshot() {
    if (pendingUpload) pendingUpload.sent=false;
    if (!upstream?.open) {scheduleReconnect(true); return;}
    waitForSnapshot(); send(upstream,{type:'sync'});
  }
  $('resync').onclick=requestSnapshot;
  function flushUpload() {
    if (!pendingUpload || pendingUpload.sent || !ready || !upstream?.open) return;
    pendingUpload.sent=true;
    waitForSnapshot('Передаём выбранное фото создателю комнаты…',90000);
    send(upstream,{type:'image',image:pendingUpload.image,imageId:pendingUpload.id});
  }
  function queueUpload(src) {
    pendingUpload={id:uid(),image:src,sent:false};
    clearTimeout(uploadRetry);
    if (ready && upstream?.open) {flushUpload(); return;}
    notice('Фото выбрано. Отправим его после подключения…',true);
    if (upstream?.open) requestSnapshot();
    else scheduleReconnect(true);
  }
  let frame = 0, lastPreview = 0, toastTimer, roomId = '', imageVersion = 0;
  let zoom = 100, panMode = false, panDrag = null;
  const stage = $('stage'), art = $('art');
  function setZoom(value, anchor) {
    const next = Math.max(25, Math.min(400, value));
    const viewport = stage.getBoundingClientRect(), before = art.getBoundingClientRect();
    const x = anchor?.x ?? viewport.left + viewport.width/2;
    const y = anchor?.y ?? viewport.top + viewport.height/2;
    const rx = before.width ? (x-before.left)/before.width : .5;
    const ry = before.height ? (y-before.top)/before.height : .5;
    zoom = next;
    art.style.width = zoom+'%';
    const after = art.getBoundingClientRect();
    stage.scrollLeft += after.left + rx*after.width - x;
    stage.scrollTop += after.top + ry*after.height - y;
    $('zoomValue').textContent = Math.round(zoom)+'%';
    $('zoomOut').disabled = zoom<=25;
    $('zoomIn').disabled = zoom>=400;
  }
  $('zoomIn').onclick=()=>setZoom((Math.floor(zoom/25)+1)*25);
  $('zoomOut').onclick=()=>setZoom((Math.ceil(zoom/25)-1)*25);
  $('zoomReset').onclick=()=>{setZoom(100); stage.scrollLeft=0; stage.scrollTop=0;};
  function setPanMode(value) {
    panMode=value;
    $('pan').setAttribute('aria-pressed',String(panMode));
    paint.classList.toggle('panning',panMode);
    paint.style.cursor=panMode?'grab':tool==='eraser'?'cell':'crosshair';
  }
  $('pan').onclick=()=>{
    setPanMode(!panMode);
    toast(panMode?'Перетаскивайте изображение':'Режим рисования');
  };
  stage.addEventListener('wheel',e=>{
    if (e.shiftKey && !e.ctrlKey) return;
    if ((zoom<=25 && e.deltaY>0) || (zoom>=400 && e.deltaY<0)) return;
    e.preventDefault();
    const delta = Math.max(-120,Math.min(120,e.deltaY));
    setZoom(zoom*Math.exp(-delta*.0025),{x:e.clientX,y:e.clientY});
  },{passive:false});
  let peerLibrary;
  function loadPeer() {
    if (typeof Peer !== 'undefined') return Promise.resolve();
    if (!peerLibrary) peerLibrary = new Promise((resolve,reject) => {
      const script=document.createElement('script');
      script.src='https://unpkg.com/peerjs@1.5.5/dist/peerjs.min.js';
      script.onload=()=>typeof Peer!=='undefined'?resolve():reject(new Error('PeerJS unavailable'));
      script.onerror=()=>reject(new Error('PeerJS unavailable'));
      document.head.append(script);
    }).catch(error=>{peerLibrary=null; throw error;});
    return peerLibrary;
  }
  const uid = () => globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
  function toast(message) {
    $('toast').textContent = message; $('toast').classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3200);
  }
  function status(label, kind = '') {
    $('status').className = 'status ' + kind;
    $('status').querySelector('span').textContent = label;
  }
  function imageFrom(src) {
    return new Promise((resolve, reject) => {
      const img = new Image(); img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Не удалось открыть изображение')); img.src = src;
    });
  }
  function strokeOn(context, s) {
    if (!s || !Array.isArray(s.points) || !s.points.length) return;
    const w = paint.width, h = paint.height;
    context.save();
    context.globalCompositeOperation = s.tool === 'eraser' ? 'destination-out' : 'source-over';
    context.globalAlpha = s.opacity / 100;
    context.strokeStyle = context.fillStyle = s.color;
    context.lineWidth = s.size;
    context.lineCap = context.lineJoin = 'round';
    const p = s.points;
    context.beginPath();
    if (p.length === 1) {
      context.arc(p[0][0]*w, p[0][1]*h, context.lineWidth/2, 0, Math.PI*2); context.fill();
    } else {
      context.moveTo(p[0][0]*w, p[0][1]*h);
      for (let i=1;i<p.length;i++) context.lineTo(p[i][0]*w, p[i][1]*h);
      context.stroke();
    }
    context.restore();
  }
  function render() {
    frame = 0; ctx.clearRect(0,0,paint.width,paint.height);
    state.strokes.forEach(s => strokeOn(ctx,s));
    pending.forEach(s => strokeOn(ctx,s));
    previews.forEach(s => strokeOn(ctx,s));
    if (drawing) strokeOn(ctx,drawing);
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(render); }
  async function displayImage(src) {
    const version = ++imageVersion, img = await imageFrom(src);
    if (version !== imageVersion) return;
    base.width = paint.width = img.naturalWidth;
    base.height = paint.height = img.naturalHeight;
    bctx.drawImage(img,0,0);
    $('dimensions').textContent = base.width + ' × ' + base.height + ' px';
    ready = true; schedule();
    if (zoom !== 100) $('zoomReset').onclick();
  }
  function validStroke(s) {
    return s && typeof s.id === 'string' && ['brush','eraser'].includes(s.tool) &&
      /^#[0-9a-f]{6}$/i.test(s.color) && Number.isFinite(s.size) && s.size>=2 && s.size<=100 &&
      Number.isFinite(s.opacity) && s.opacity>=10 && s.opacity<=100 &&
      Array.isArray(s.points) && s.points.length>0 && s.points.length<=2000 &&
      s.points.every(p => Array.isArray(p) && p.length===2 && p.every(n => Number.isFinite(n) && n>=0 && n<=1));
  }
  // Pace large transfers and acknowledge each part, including on mobile links.
  function sendPart(conn, packet) {
    const c=channel(conn), key=packet.id+':'+packet.index;
    return new Promise((resolve,reject)=>{
      let attempts=0, timer;
      const finish=()=>{clearTimeout(timer); c.acks.delete(key); resolve();};
      const transmit=()=>{
        if (!conn.open || attempts++>=4) {
          c.acks.delete(key); reject(new Error('Transfer interrupted')); return;
        }
        try {conn.send(JSON.stringify(packet));}
        catch (_) {c.acks.delete(key); reject(new Error('Transfer interrupted')); return;}
        timer=setTimeout(transmit,5000);
      };
      c.acks.set(key,finish); transmit();
    });
  }
  function send(conn, message) {
    if (!conn?.open) return;
    const c=channel(conn);
    c.queue=c.queue.then(async()=>{
      if (!conn.open) throw new Error('Connection closed');
      const data=JSON.stringify(message), id=uid(), size=12000;
      const count=Math.ceil(data.length/size), confirm=count>2;
      for (let start=0;start<count;start+=6) {
        const batch=[];
        for (let index=start;index<Math.min(count,start+6);index++) {
          const packet={id,index,part:data.slice(index*size,(index+1)*size),
            end:index===count-1,confirm,kind:message.type};
          if (confirm) batch.push(sendPart(conn,packet));
          else conn.send(JSON.stringify(packet));
        }
        if (batch.length) await Promise.all(batch);
      }
    }).catch(()=>{
      if (conn.open) {
        try {conn.send(JSON.stringify({transferError:true}));} catch (_) {}
      }
      syncFailed();
    });
  }
  function broadcast(message, except = '') {
    connections.forEach((c,id) => { if (id !== except) send(c,message); });
  }
  function publishPreview() {
    if (!drawing) return;
    const msg = {type:'preview', stroke:drawing};
    if (host) broadcast(msg); else if (upstream) send(upstream,msg);
  }
  function commit(s, owner) {
    if (!validStroke(s) || state.strokes.some(x => x.id===s.id)) return;
    s = {...s, owner}; state.strokes.push(s); previews.delete(owner);
    broadcast({type:'commit', stroke:s}); schedule();
  }
  function undo(owner) {
    const index = state.strokes.findLastIndex(s => s.owner===owner);
    if (index<0) return;
    const [s] = state.strokes.splice(index,1);
    broadcast({type:'remove', id:s.id}); schedule();
  }
  function validImage(src) {
    return typeof src==='string' && src.length<16000000 &&
      /^data:image\/(webp|png|jpeg|svg\+xml)[;,]/i.test(src);
  }
  async function replaceImage(src, imageId=uid()) {
    if (!validImage(src)) {toast('Фото слишком большое или не поддерживается'); return;}
    ready=false; notice('Обновляем холст…');
    try {await displayImage(src);}
    catch (error) {ready=true; notice(); throw error;}
    state = {image:src, imageId, strokes:[]}; previews.clear(); pending.clear(); drawing=null; schedule();
    notice(); broadcast({type:'snapshot', state}); toast('Холст обновлён');
  }
  async function receive(msg, sender) {
    if (!msg || typeof msg.type!=='string') return;
    if (host) {
      if (msg.type==='stroke') commit(msg.stroke,sender);
      if (msg.type==='preview' && validStroke(msg.stroke)) {
        previews.set(sender,msg.stroke); broadcast({type:'preview', owner:sender, stroke:msg.stroke},sender); schedule();
      }
      if (msg.type==='cancel') {previews.delete(sender); broadcast({type:'cancel',owner:sender},sender); schedule();}
      if (msg.type==='undo') undo(sender);
      if (msg.type==='sync') send(connections.get(sender),{type:'snapshot',state});
      if (msg.type==='image' && validImage(msg.image)) {
        if (typeof msg.imageId==='string' && state.imageId===msg.imageId)
          send(connections.get(sender),{type:'snapshot',state});
        else await replaceImage(msg.image,typeof msg.imageId==='string'?msg.imageId:uid());
      }
      return;
    }
    if (msg.type==='snapshot' && validImage(msg.state?.image) && Array.isArray(msg.state.strokes)) {
      ready=false;
      await displayImage(msg.state.image);
      state = {image:msg.state.image, imageId:msg.state.imageId, strokes:msg.state.strokes.filter(validStroke)};
      pending.clear(); previews.clear(); drawing=null; ready=true;
      clearTimeout(syncTimer); notice(); schedule(); status('В комнате','online');
      if (pendingUpload && state.imageId===pendingUpload.id) {
        pendingUpload=null; clearTimeout(uploadRetry); toast('Фото на общем холсте');
      }
      flushUpload();
    }
    if (msg.type==='commit' && validStroke(msg.stroke)) {
      pending.delete(msg.stroke.id);
      if (!state.strokes.some(s=>s.id===msg.stroke.id)) state.strokes.push(msg.stroke);
      previews.delete(msg.stroke.owner); schedule();
    }
    if (msg.type==='preview' && validStroke(msg.stroke)) {
      previews.set(msg.owner || 'host',msg.stroke); schedule();
    }
    if (msg.type==='cancel') {previews.delete(msg.owner); schedule();}
    if (msg.type==='remove') {state.strokes=state.strokes.filter(s=>s.id!==msg.id); schedule();}
  }
  function wire(conn, sender) {
    const chunks = new Map(), completed = new Set(); let queue = Promise.resolve();
    conn.on('data', raw => {
      try {
        if (typeof raw!=='string' || raw.length>25000) return;
        const packet = JSON.parse(raw);
        if (conn===upstream) lastReply=Date.now();
        if (packet.ping) {
          if (conn.open) conn.send(JSON.stringify({pong:true}));
          return;
        }
        if (packet.pong) return;
        if (packet.transferError) {syncFailed(); return;}
        if (typeof packet.ack==='string') {
          channel(conn).acks.get(packet.ack)?.(); return;
        }
        if (typeof packet.id!=='string' || typeof packet.part!=='string') return;
        if (packet.confirm && Number.isInteger(packet.index)) {
          conn.send(JSON.stringify({ack:packet.id+':'+packet.index}));
        }
        if (completed.has(packet.id)) return;
        if (!chunks.has(packet.id)) {
          if (chunks.size>=8) chunks.clear();
          chunks.set(packet.id, {parts:[], length:0, time:Date.now(), total:null});
        }
        const item = chunks.get(packet.id);
        const index=Number.isInteger(packet.index)?packet.index:item.parts.length;
        if (index<0 || index>1600) return;
        if (item.parts[index]===undefined) {item.parts[index]=packet.part; item.length+=packet.part.length;}
        if (!host && packet.kind==='snapshot' && packet.confirm) waitForSnapshot();
        if (item.length>18000000 || Date.now()-item.time>120000) {chunks.delete(packet.id); return;}
        if (packet.end) item.total=index+1;
        if (item.total && Array.from({length:item.total},(_,i)=>item.parts[i]).every(p=>p!==undefined)) {
          chunks.delete(packet.id);
          completed.add(packet.id);
          if (completed.size>256) completed.delete(completed.values().next().value);
          const msg = JSON.parse(item.parts.join(''));
          queue = queue.then(()=>receive(msg,sender)).catch(()=>syncFailed());
        }
      } catch (_) { /* Ignore incomplete messages. */ }
    });
  }
  function updateCount() {
    if (host) status('В комнате: '+(connections.size+1),'online');
  }
  function shareReady() {
    const url = new URL(location.href); url.hash = 'room='+encodeURIComponent(roomId);
    $('shareLink').value = url.href; $('shareLink').hidden=false; $('copy').hidden=false;
    $('shareText').textContent='Отправьте эту ссылку участникам. Они смогут рисовать на текущем холсте.';
  }
  function scheduleReconnect(immediate=false) {
    if (closing || !roomId) return;
    clearTimeout(reconnectTimer);
    if (!host) {
      ready=false; status('Переподключение…','error');
      if (pendingUpload) pendingUpload.sent=false;
      notice(pendingUpload?'Фото ждёт подключения. Пытаемся снова…':'Связь прервалась. Пытаемся подключиться к комнате…',true);
    } else status('Восстанавливаем связь…','error');
    const delay=immediate?0:retryDelay;
    if (!immediate) retryDelay=Math.min(retryDelay*2,15000);
    reconnectTimer=setTimeout(ensureConnection,delay);
  }
  function ensureConnection() {
    if (closing || !roomId) return;
    if (navigator.onLine===false) {
      if (!host) notice('Нет интернета. Подключитесь к сети — мы попробуем снова.',true);
      scheduleReconnect(); return;
    }
    if (typeof Peer==='undefined') {
      loadPeer().then(()=>scheduleReconnect(true)).catch(()=>scheduleReconnect()); return;
    }
    if (!peer || peer.destroyed) {startPeer(); return;}
    if (peer.disconnected) {
      try {peer.reconnect();} catch (_) {peer.destroy(); peer=null;}
      scheduleReconnect(); return;
    }
    if (peer.open) {
      if (host) {retryDelay=1000; updateCount();}
      else if (!upstream?.open) dialHost();
    } else scheduleReconnect();
  }
  function heartbeat() {
    clearTimeout(heartbeatTimer);
    if (host || !roomId || closing) return;
    heartbeatTimer=setTimeout(()=>{
      if (upstream?.open) {
        if (Date.now()-lastReply>30000 && document.visibilityState!=='hidden') {
          const old=upstream; upstream=null; old.close(); scheduleReconnect(true); return;
        }
        try {upstream.send(JSON.stringify({ping:true}));} catch (_) {}
      }
      heartbeat();
    },8000);
  }
  function dialHost() {
    if (host || !peer?.open || upstream) return;
    status('Подключение…');
    let conn;
    try {conn=peer.connect(roomId,{reliable:true});}
    catch (_) {scheduleReconnect(); return;}
    upstream=conn; wire(conn,roomId);
    clearTimeout(connectTimer);
    connectTimer=setTimeout(()=>{
      if (upstream===conn && !conn.open) {
        upstream=null; conn.close(); scheduleReconnect();
      }
    },18000);
    conn.on('open',()=>{
      if (upstream!==conn) {conn.close(); return;}
      clearTimeout(connectTimer); clearTimeout(reconnectTimer);
      retryDelay=1000; lastReply=Date.now();
      waitForSnapshot('Подключено. Получаем общий холст…',90000);
      heartbeat();
    });
    const lost=()=>{
      if (upstream!==conn) return;
      upstream=null; clearTimeout(connectTimer); clearTimeout(heartbeatTimer);
      clearTimeout(syncTimer); pending.clear(); previews.clear(); drawing=null; schedule();
      scheduleReconnect();
    };
    conn.on('close',lost);
    conn.on('error',()=>{lost(); conn.close();});
  }
  function startPeer() {
    if (closing || !roomId) return;
    const options=peerOptions();
    const p=host?(options?new Peer(roomId,options):new Peer(roomId)):(options?new Peer(options):new Peer());
    peer=p;
    p.on('open',id=>{
      if (peer!==p) return;
      clearTimeout(reconnectTimer);
      if (host) {retryDelay=1000; roomId=id; notice(); updateCount(); shareReady();}
      else if (!upstream) dialHost();
    });
    p.on('disconnected',()=>{
      if (peer===p) scheduleReconnect();
    });
    p.on('connection',conn=>{
      if (!host) {conn.close(); return;}
      conn.on('open',()=>{
        const old=connections.get(conn.peer);
        connections.set(conn.peer,conn);
        if (old && old!==conn) old.close();
        wire(conn,conn.peer);
        send(conn,{type:'snapshot',state}); updateCount(); toast('Участник подключился');
      });
      const lost=()=>{
        if (connections.get(conn.peer)!==conn) return;
        connections.delete(conn.peer); previews.delete(conn.peer);
        broadcast({type:'cancel',owner:conn.peer}); updateCount(); schedule();
      };
      conn.on('close',lost); conn.on('error',lost);
    });
    p.on('error',error=>{
      if (peer!==p) return;
      if (!host && error?.type==='peer-unavailable' && upstream) {
        const old=upstream; upstream=null; old.close();
      }
      if (p.destroyed) peer=null;
      if (host && !p.destroyed && p.open) return;
      scheduleReconnect();
    });
  }
  async function createHost() {
    if (peer && host) {if (roomId) shareReady(); return;}
    try {await loadPeer();} catch (_) {
      $('shareText').textContent='Не удалось загрузить соединение. Проверьте интернет и попробуйте снова.'; return;
    }
    if (peer) return;
    state.strokes=state.strokes.map(s=>s.owner==='local'?{...s,owner:'host'}:s);
    host=true; roomId='colorroom-'+uid(); status('Создаём комнату');
    startPeer();
  }
  async function join(id) {
    status('Подключение…'); ready=false;
    notice('Подключаемся к комнате…');
    try {await loadPeer();} catch (_) {notice('Сервис комнат недоступен. Проверьте интернет и обновите страницу.',true); status('Нет соединения','error'); return;}
    roomId=id; startPeer();
  }
  function wakeConnection() {
    if (!roomId || closing || navigator.onLine===false) return;
    if (!host && upstream?.open && Date.now()-lastReply>25000) {
      const old=upstream; upstream=null; old.close();
    }
    if ((!host && !upstream) || !peer?.open) scheduleReconnect(true);
    else if (!host && upstream?.open) {
      try {upstream.send(JSON.stringify({ping:true}));} catch (_) {}
    }
  }
  if (typeof window!=='undefined') {
    window.addEventListener('online',wakeConnection);
    window.addEventListener('pageshow',wakeConnection);
    document.addEventListener('visibilitychange',()=>{if (document.visibilityState==='visible') wakeConnection();});
    window.addEventListener('pagehide',()=>{ /* Keep the room when returning from the background. */ });
  }
  $('invite').onclick = () => {
    if (roomId && !host) {toast('Приглашение может создать владелец комнаты'); return;}
    $('shareDialog').showModal();
    if (host && roomId && peer?.open) shareReady(); else if (!peer) createHost();
  };
  $('copy').onclick = async () => {
    try {await navigator.clipboard.writeText($('shareLink').value); toast('Ссылка скопирована');}
    catch (_) {$('shareLink').select(); toast('Скопируйте выделенную ссылку');}
  };
  function point(e) {
    const r=paint.getBoundingClientRect();
    return [Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))];
  }
  // Two fingers zoom and move the view without adding a stroke.
  const touches = new Map();
  let pinching = false, pinch = null;
  function pinchInfo() {
    const [a,b]=[...touches.values()];
    if (!a || !b) return null;
    return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,d:Math.hypot(a.x-b.x,a.y-b.y)};
  }
  paint.addEventListener('pointerdown',e=>{
    if (e.pointerType!=='touch') return;
    touches.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if (touches.size>=2) {
      e.preventDefault(); e.stopImmediatePropagation();
      paint.setPointerCapture(e.pointerId);
      if (drawing) finish({pointerId:drawing.pointer},true);
      panDrag=null; paint.classList.remove('dragging');
      pinching=true; pinch=pinchInfo();
    }
  },true);
  paint.addEventListener('pointermove',e=>{
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if (!pinching) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const next=pinchInfo();
    if (next && pinch && pinch.d>0) {
      setZoom(zoom*next.d/pinch.d,{x:pinch.x,y:pinch.y});
      stage.scrollLeft+=pinch.x-next.x; stage.scrollTop+=pinch.y-next.y;
    }
    pinch=next;
  },true);
  function endTouch(e) {
    if (!touches.delete(e.pointerId)) return;
    if (pinching) {
      e.stopImmediatePropagation();
      if (!touches.size) {pinching=false; pinch=null;}
      else pinch=pinchInfo();
    }
  }
  ['pointerup','pointercancel','lostpointercapture'].forEach(n=>paint.addEventListener(n,endTouch,true));
  paint.addEventListener('pointerdown', e => {
    if (panMode || e.button===1) {
      if (panDrag) return;
      e.preventDefault(); paint.setPointerCapture(e.pointerId);
      panDrag={id:e.pointerId,x:e.clientX,y:e.clientY,left:stage.scrollLeft,top:stage.scrollTop};
      paint.classList.add('dragging'); return;
    }
    if (!ready || drawing || (e.pointerType==='mouse' && e.button!==0)) return;
    e.preventDefault(); paint.setPointerCapture(e.pointerId);
    drawing={id:uid(),tool,color,size:+$('size').value,opacity:+$('opacity').value,points:[point(e)]};
    drawing.pointer=e.pointerId; lastPreview=0; schedule();
  });
  paint.addEventListener('pointermove', e => {
    if (panDrag?.id===e.pointerId) {
      stage.scrollLeft=panDrag.left+panDrag.x-e.clientX;
      stage.scrollTop=panDrag.top+panDrag.y-e.clientY; return;
    }
    if (!drawing || drawing.pointer!==e.pointerId) return;
    const p=point(e), prev=drawing.points.at(-1);
    if (Math.hypot((p[0]-prev[0])*paint.width,(p[1]-prev[1])*paint.height)<1) return;
    if (drawing.points.length>=2000) return;
    drawing.points.push(p); schedule();
    if (Date.now()-lastPreview>100) {publishPreview(); lastPreview=Date.now();}
  });
  function finish(e, cancel=false) {
    if (!drawing || drawing.pointer!==e.pointerId) return;
    const s=drawing; delete s.pointer; drawing=null;
    if (cancel) {
      if (host) broadcast({type:'cancel',owner:'host'}); else send(upstream,{type:'cancel'});
    } else if (host) commit(s,'host');
    else if (upstream?.open) {pending.set(s.id,s); send(upstream,{type:'stroke',stroke:s});}
    else if (!roomId && !upstream) {state.strokes.push({...s,owner:'local'});}
    schedule();
  }
  function endPointer(e,cancel) {
    if (panDrag?.id===e.pointerId) {panDrag=null; paint.classList.remove('dragging'); return;}
    finish(e,cancel);
  }
  paint.addEventListener('pointerup',e=>endPointer(e,false));
  paint.addEventListener('pointercancel',e=>endPointer(e,true));
  paint.addEventListener('lostpointercapture',e=>endPointer(e,true));
  function doUndo() {
    if (host) undo('host');
    else if (upstream?.open) send(upstream,{type:'undo'});
    else if (!roomId && !upstream) {state.strokes.pop(); schedule();}
  }
  $('undo').onclick=doUndo;
  document.addEventListener('keydown',e=>{
    if ((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==='z' && !['INPUT','TEXTAREA'].includes(document.activeElement.tagName)) {e.preventDefault(); doUndo();}
  });
  $('file').onchange = async e => {
    const f=e.target.files[0]; e.target.value=''; if (!f) return;
    if (!/^image\/(png|jpeg|webp|gif|avif|heic|heif)$/i.test(f.type) &&
      !( !f.type && /\.(png|jpe?g|webp|gif|avif|heic|heif)$/i.test(f.name || ''))) {
      toast('Выберите фотографию в формате JPG, PNG или WEBP'); return;
    }
    if (f.size>30000000) {toast('Размер файла должен быть до 30 МБ'); return;}
    try {
      const url=URL.createObjectURL(f); let img;
      try {img=await imageFrom(url);} finally {URL.revokeObjectURL(url);}
      const scale=Math.min(1,1600/Math.max(img.naturalWidth,img.naturalHeight));
      const c=document.createElement('canvas'); c.width=Math.max(1,Math.round(img.naturalWidth*scale));
      c.height=Math.max(1,Math.round(img.naturalHeight*scale));
      c.getContext('2d').drawImage(img,0,0,c.width,c.height);
      const src=c.toDataURL('image/webp',.9);
      if (host) await replaceImage(src);
      else if (roomId) {
        if (!validImage(src)) {toast('Фото слишком большое или не поддерживается'); return;}
        queueUpload(src);
      }
      else await replaceImage(src);
    } catch (_) {toast('Не удалось открыть фото. Попробуйте JPG или PNG.');}
  };
  $('save').onclick = () => {
    if (!ready) return;
    const c=document.createElement('canvas'); c.width=base.width; c.height=base.height;
    const x=c.getContext('2d'); x.drawImage(base,0,0); x.drawImage(paint,0,0);
    const a=document.createElement('a'); a.download='colorroom.png'; a.href=c.toDataURL('image/png'); a.click();
  };
  function setTool(t) {
    if (panMode) setPanMode(false);
    tool=t; ['brush','eraser'].forEach(id=>{
      $(id).classList.toggle('active',id===t); $(id).setAttribute('aria-pressed',String(id===t));
    });
    $('mobileBrush').setAttribute('aria-pressed',String(t==='brush'));
    $('mobileEraser').setAttribute('aria-pressed',String(t==='eraser'));
    paint.style.cursor=t==='eraser'?'cell':'crosshair';
  }
  $('brush').onclick=()=>setTool('brush'); $('eraser').onclick=()=>setTool('eraser');
  $('size').oninput=()=>$('sizeValue').textContent=$('size').value+' px';
  $('opacity').oninput=()=>$('opacityValue').textContent=$('opacity').value+'%';
  let panelOpener=null;
  function openPanel(section, opener) {
    panelOpener=opener;
    document.body.classList.add('panel-open');
    $('panelBackdrop').hidden=false;
    $('sidebar').setAttribute('role','dialog');
    $('sidebar').setAttribute('aria-modal','true');
    $('mobilePalette').setAttribute('aria-expanded',String(opener===$('mobilePalette')));
    $('mobileSettings').setAttribute('aria-expanded',String(opener===$('mobileSettings')));
    const side=$('sidebar'), target=$(section);
    side.scrollTop+=target.getBoundingClientRect().top-side.getBoundingClientRect().top-64;
    $('closePanel').focus({preventScroll:true});
  }
  function closePanel() {
    if (!panelOpener) return;
    document.body.classList.remove('panel-open');
    $('panelBackdrop').hidden=true;
    $('sidebar').removeAttribute('role'); $('sidebar').removeAttribute('aria-modal');
    $('mobilePalette').setAttribute('aria-expanded','false');
    $('mobileSettings').setAttribute('aria-expanded','false');
    panelOpener.focus({preventScroll:true}); panelOpener=null;
  }
  $('mobileBrush').onclick=()=>setTool('brush');
  $('mobileEraser').onclick=()=>setTool('eraser');
  $('mobilePalette').onclick=()=>openPanel('paletteSection',$('mobilePalette'));
  $('mobileSettings').onclick=()=>openPanel('toolSection',$('mobileSettings'));
  $('mobileUpload').onclick=()=>$('file').click();
  $('closePanel').onclick=closePanel; $('panelBackdrop').onclick=closePanel;
  document.addEventListener('keydown',e=>{if (e.key==='Escape') closePanel();});
  if (typeof matchMedia==='function') {
    const mobile=matchMedia('(max-width:700px), (max-width:950px) and (pointer:coarse)');
    mobile.addEventListener('change',e=>{if (!e.matches) closePanel();});
  }
  const wheel=$('wheel'), wc=wheel.getContext('2d'), radius=108, mid=112;
  function hsvRgb(h,s,v) {
    const c=v*s, x=c*(1-Math.abs((h/60)%2-1)), m=v-c;
    const a=h<60?[c,x,0]:h<120?[x,c,0]:h<180?[0,c,x]:h<240?[0,x,c]:h<300?[x,0,c]:[c,0,x];
    return a.map(n=>Math.round((n+m)*255));
  }
  function rgbHsv(hex) {
    const [r,g,b]=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255);
    const max=Math.max(r,g,b), min=Math.min(r,g,b), d=max-min;
    let h=0;
    if (d) h=max===r?((g-b)/d)%6:max===g?(b-r)/d+2:(r-g)/d+4;
    return [(h*60+360)%360,max?d/max:0,max];
  }
  const toHex=rgb=>'#'+rgb.map(n=>n.toString(16).padStart(2,'0')).join('');
  const pixels=wc.createImageData(224,224);
  for (let y=0;y<224;y++) for (let x=0;x<224;x++) {
    const dx=x-mid, dy=y-mid, d=Math.hypot(dx,dy), i=(y*224+x)*4;
    if (d<=radius) {
      const h=(Math.atan2(dy,dx)*180/Math.PI+360)%360;
      const rgb=hsvRgb(h,d/radius,1);
      pixels.data.set([...rgb,255],i);
    }
  }
  wc.putImageData(pixels,0,0);
  const popular=['#ff4545','#ff8a24','#ffd338','#55bc62','#21bcb4','#3987ef','#7765e8','#e254a0','#ffffff','#b8bdcc','#73778a','#242437','#9c623f','#eab087','#9c64d8','#82c8ff'];
  function makeSwatch(hex, target) {
    const b=document.createElement('button'); b.className='swatch'; b.style.background=hex;
    b.title=hex.toUpperCase(); b.setAttribute('aria-label','Цвет '+hex);
    b.onclick=()=>setColor(hex); target.append(b);
  }
  popular.forEach(hex=>makeSwatch(hex,$('swatches')));
  function setColor(hex) {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
    color=hex.toLowerCase(); $('nativeColor').value=color; $('hex').value=color.toUpperCase();
    $('mobileColorPreview').style.backgroundColor=color;
    const [h,s,v]=rgbHsv(color), angle=h*Math.PI/180;
    $('wheelCursor').style.left=((mid+Math.cos(angle)*s*radius)/224*100)+'%';
    $('wheelCursor').style.top=((mid+Math.sin(angle)*s*radius)/224*100)+'%';
    $('shades').replaceChildren();
    [.25,.4,.55,.7,.85,1].forEach(br=>makeSwatch(toHex(hsvRgb(h,s,br)),$('shades')));
    [0.2,0.5].forEach(m=>makeSwatch(toHex(hsvRgb(h,s*(1-m),Math.max(v,.85))),$('shades')));
    document.querySelectorAll('.swatch').forEach(b=>b.classList.toggle('selected',b.title.toLowerCase()===color));
  }
  function wheelPick(e) {
    const r=wheel.getBoundingClientRect(), dx=(e.clientX-r.left)/r.width*224-mid, dy=(e.clientY-r.top)/r.height*224-mid;
    const h=(Math.atan2(dy,dx)*180/Math.PI+360)%360, s=Math.min(1,Math.hypot(dx,dy)/radius);
    setColor(toHex(hsvRgb(h,s,1)));
  }
  let wheelPointer=null;
  wheel.addEventListener('pointerdown',e=>{wheelPointer=e.pointerId; wheel.setPointerCapture(e.pointerId); wheelPick(e);});
  wheel.addEventListener('pointermove',e=>{if (wheelPointer===e.pointerId) wheelPick(e);});
  ['pointerup','pointercancel','lostpointercapture'].forEach(name=>wheel.addEventListener(name,()=>wheelPointer=null));
  $('nativeColor').oninput=e=>setColor(e.target.value);
  $('hex').onchange=e=>{let v=e.target.value.trim(); if (!v.startsWith('#')) v='#'+v; setColor(/^#[0-9a-f]{6}$/i.test(v)?v:color);};
  setColor(color);
  const match=location.hash.match(/^#room=([a-zA-Z0-9-]{8,100})$/);
  if (match) roomId=match[1];
  displayImage(demoImage).then(()=>{
    if (roomId) {ready=false; join(roomId);}
  }).catch(()=>toast('Не удалось открыть холст'));
})();
