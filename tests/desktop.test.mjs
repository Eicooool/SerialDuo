import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build, legacySandbox, oldArchive, sandbox, mcp, port, until, version } from './support.mjs';

// Exercise the embedded production UI. Give the test a separate single-instance mutex and WebView2 profile.
let desktopBinary;
function buildDesktop() {
  if (desktopBinary) return desktopBinary;
  const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json'));
  const win = config.app.windows[0];
  // WebView2 150+ ignores browser arguments from the environment on elevated Windows runners.
  win.additionalBrowserArgs='--remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --disable-backgrounding-occluded-windows';
  const previous = process.env.TAURI_CONFIG;
  try {
    process.env.TAURI_CONFIG = JSON.stringify({
      identifier:'com.serialduo.integration',
      app:{
        windows:[{...win,center:false,focus:false,visible:false,skipTaskbar:true}],
        security:{capabilities:['desktop',{identifier:'integration',windows:['main'],
          permissions:['core:window:allow-set-position','core:window:allow-show','core:window:allow-unminimize']}]},
      },
    });
    const app = build('--features','custom-protocol,test-loopback');
    assert(readFileSync(app).includes('com.serialduo.integration'));
    desktopBinary=app;
    return app;
  } finally {
    if (previous === undefined) delete process.env.TAURI_CONFIG;
    else process.env.TAURI_CONFIG = previous;
  }
}

async function desktop(t,box,app) {
  const exe=join(box.app,'SerialDuo.exe');
  copyFileSync(app,exe);
  const profile=join(box.home,'runtime/webview');
  const gui=box.child(exe,[]);
  let logs='';
  gui.stderr.on('data',b=>{logs+=b;});
  const devPort=join(profile,'EBWebView','DevToolsActivePort');
  const target=await until(async()=>{
    if (gui.exitCode!==null) throw new Error('Desktop exited '+gui.exitCode+' '+logs);
    let n;
    try {
      n=Number(readFileSync(devPort,'utf8').split('\n')[0]);
    } catch (e) {
      // WebView2 can still hold the file exclusively just after creating it.
      if(e.code==='ENOENT' || e.code==='EBUSY')return;
      throw e;
    }
    if(!n)return;
    const res=await fetch('http://127.0.0.1:'+n+'/json/list');
    return (await res.json()).find(p=>p.type==='page' && p.url.startsWith('http://tauri.localhost/'));
  },20000).catch(e=>{throw Error(e.message+' '+logs+' '+devPort,{cause:e});});
  const socket=new WebSocket(target.webSocketDebuggerUrl);
  const pending=new Map(),errors=[];
  t.after(()=>socket.close());
  await once(socket,'open');
  let id=0;
  socket.onmessage=({data})=>{
    const frame=JSON.parse(data);
    if(frame.method==='Runtime.exceptionThrown')errors.push(frame.params.exceptionDetails.exception?.description ?? frame.params.exceptionDetails.text);
    if(frame.method==='Log.entryAdded'&&frame.params.entry.level==='error')errors.push(frame.params.entry.text);
    if(!frame.id)return;
    pending.get(frame.id)?.(frame);
    pending.delete(frame.id);
  };
  async function cdp(method,params={}) {
    const result=new Promise(resolve=>pending.set(++id,resolve));
    socket.send(JSON.stringify({id,method,params}));
    const frame=await result;
    assert(!frame.error,JSON.stringify(frame.error));
    return frame.result;
  }
  await cdp('Runtime.enable');
  await cdp('Log.enable');
  async function run(expression) {
    const out=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(out.exceptionDetails)throw Error(out.exceptionDetails.exception?.description??JSON.stringify(out.exceptionDetails));
    return out.result.value;
  }
  const wait=async (expr,ms=8000)=>{
    try {return await until(()=>run(expr),ms);}
    catch(e) {throw Error('WebView condition '+expr+' failed\n'+(await run('document.body?.innerText?.slice(-1000)'))+'\n'+logs+'\n'+errors.join('\n'),{cause:e});}
  };
  await wait('Boolean(window.__TAURI_INTERNALS__)');
  // Windows can constrain initial coordinates to the work area. Move before showing the test WebView.
  await run('window.__TAURI_INTERNALS__.invoke("plugin:window|set_position",{label:"main",value:{Physical:{x:-20000,y:-20000}}})');
  const pos=await run('window.__TAURI_INTERNALS__.invoke("plugin:window|outer_position",{label:"main"})');
  assert(pos.x < -10000 && pos.y < -10000,JSON.stringify(pos));
  await run('window.__TAURI_INTERNALS__.invoke("plugin:window|show",{label:"main"})');
  await wait('Boolean(document.querySelector(".sd-topbar"))');
  const call=(op,args={})=>run('window.__TAURI_INTERNALS__.invoke("ipc_call",'+JSON.stringify({op,args})+')');
  const clickElement=async expression=>{
    const {x,y}=await wait(`(()=>{
      const el=${expression};
      if (!el || el.disabled) return;
      el.scrollIntoView({block:'nearest',inline:'nearest'});
      const rect=el.getBoundingClientRect();
      const x=rect.x+rect.width/2, y=rect.y+rect.height/2;
      if(el.contains(document.elementFromPoint(x,y)))return {x,y};
    })()`);
    for(const type of ['mousePressed','mouseReleased']){
      await cdp('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
    }
  };
  const click=selector=>clickElement(`document.querySelector(${JSON.stringify(selector)})`);
  const clickTool=async(label,scope)=>{
    const matchSel=scope=>`Array.from(document.querySelectorAll(${JSON.stringify(scope)}+' button')).find(b=>(b.getAttribute('aria-label')||'').includes(${JSON.stringify(label)})||b.textContent.includes(${JSON.stringify(label)}))`;
    const clickMatched=scope=>clickElement(matchSel(scope));
    if(scope)return clickMatched(scope);
    if(await run(`Boolean((${matchSel('.term-toolbar')})?.offsetWidth)`)){
      await clickMatched('.term-toolbar');
      return;
    }
    if(await run(`Boolean((${matchSel('.term-info')})?.offsetWidth)`)){
      await clickMatched('.term-info');
      return;
    }
    const moreSel=await run('document.querySelector(".term-info .term-more")?.offsetWidth?".term-info .term-more":document.querySelector(".term-toolbar .term-more")?.offsetWidth?".term-toolbar .term-more":""');
    if(moreSel){
      await click(moreSel);
      await clickMatched('.hub-popup');
      return;
    }
    await clickMatched('.term-toolbar');
  };
  const press=async(key,modifiers=0)=>{
    const letter=key.length===1;
    const code=letter?'Key'+key.toUpperCase():key;
    const windowsVirtualKeyCode=letter?key.toUpperCase().charCodeAt(0):{Enter:13,Escape:27,ArrowDown:40}[key];
    for (const type of ['rawKeyDown','keyUp']) {
      await cdp('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode,modifiers});
    }
  };
  return {gui,run,wait,call,click,clickTool,cdp,press,errors};
}

const CTRL=2, SHIFT=8, ALT=1;

async function assertReachable(run, ...selectors) {
  const failed=await run(`(${function(selectors) {
    return selectors.flatMap(selector=>{
      const el=document.querySelector(selector);
      if(!el)return [{selector,missing:true}];
      const r=el.getBoundingClientRect();
      const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      const fits=r.width>=15 && r.height>=15 && r.x>=0 && r.y>=0 && r.right<=innerWidth+0.5 && r.bottom<=innerHeight+0.5;
      return fits && el.contains(hit)?[]:[{selector,rect:r.toJSON(),hit:hit?.className}];
    });
  } })(${JSON.stringify(selectors)})`);
  assert.deepEqual(failed,[]);
}

async function assertSidebarResize({cdp,run,wait}) {
  const brand=()=>run(`(()=>{
    const bar=document.querySelector('.hub-brand');
    const name=bar.querySelector('.hub-brand-name');
    const logo=bar.querySelector('svg').getBoundingClientRect();
    const text=name.getBoundingClientRect();
    const rect=selector=>document.querySelector(selector).getBoundingClientRect();
    const center=selector=>{ const r=rect(selector); return r.y+r.height/2; };
    const footer=rect('.hub-service');
    const status=document.querySelector('.hub-service-status span');
    return {label:name.textContent,icon:[logo.width,logo.height],text:[text.width,text.height],
      aligned:bar.getBoundingClientRect().bottom===rect('.sd-topbar').bottom &&
        footer.top===rect('.term-info').top &&
        center('.hub-service i')===center('.term-info .hub-service-status i') &&
        Array.from(document.querySelectorAll('.hub-service button'),el=>el.getBoundingClientRect())
          .every(r=>r.top>=footer.top && r.bottom<=footer.bottom),
      fits:logo.right<=text.left && text.right<bar.getBoundingClientRect().right &&
        name.scrollWidth<=name.clientWidth && name.scrollHeight<=name.clientHeight &&
        status.scrollWidth<=status.clientWidth};
  })()`);
  const initial=await brand();
  assert.equal(initial.label,'SerialDuo');
  assert.deepEqual(initial.icon,[34,24]);
  assert(initial.fits);
  assert(initial.aligned);
  const mouse=(type,x,buttons)=>cdp('Input.dispatchMouseEvent',{type,x,y:200,buttons,button:'left',clickCount:1});
  await mouse('mousePressed',179,1);
  for (const [x,width] of [[99,148],[169,170],[299,300],[215,216],[179,180]]) {
    await mouse('mouseMoved',x,1);
    await wait(`document.querySelector('.hub-rail').offsetWidth===${width}`);
    assert.deepEqual(await brand(),initial);
  }
  await mouse('mouseReleased',179,0);
}

async function assertRawTxFits(run) {
  const tx=await run(`Array.from(document.querySelectorAll('.term-row .term-tx-chip[data-tx-source="ext"]'),el=>({
    label:el.querySelector('.term-tx-tag').textContent, chip:el.getBoundingClientRect().height,
    row:el.parentElement.getBoundingClientRect().height,
    cmd:el.querySelector('.term-tx-cmd').scrollHeight,
  }))`);
  assert(tx.length>0 && tx.every(e=>e.label.includes('Raw TCP') && e.chip<=e.row && e.cmd<=e.row+1),JSON.stringify(tx));
}

test('WebView2 → Tauri → IPC v2 desktop and shared MCP session',{skip:process.platform!=='win32',timeout:300000},async t=>{
  const cli=build('--no-default-features','--features','test-loopback','--target','x86_64-pc-windows-msvc');
  const app=buildDesktop();
  const box=sandbox(t,cli);
  box.command('migrate');
  const serial=JSON.parse(readFileSync(join(box.home,'config/settings.json'))).defaults;
  const profile={id:'loop',alias:'LoopLab',match:{hwid_exact:'USB VID:PID=0000:FFFF SER=LOOP'},serial,raw_tcp:true,
    triggers:[{id:'panic',name:'Loop trigger',pattern:'SIGNAL-42',regex:false,severity:'error',auto_marker:true,auto_incident:true}]};
  writeFileSync(join(box.home,'config/profiles.json'),JSON.stringify({version:3,profiles:[profile]}));
  const {gui,run,wait,call,click,clickTool,cdp,press,errors}=await desktop(t,box,app);
  await wait('document.querySelector(".hub-service-status").dataset.online==="true"');
  assert.equal(await run('!!document.querySelector(".hub-rail")'),false);
  await click('.hub-rail-toggle');
  await wait('!!document.querySelector(".hub-rail")');
  await assertSidebarResize({cdp,run,wait});
  const inventory=await call('list_ports');
  assert.equal(inventory.version,version);
  assert.equal(inventory.protocol,2);
  assert.equal(inventory.available.find(d=>d.port===port)?.description,'Memory loopback');
  const bundle=await call('get_config_bundle');
  const command={id:'smoke',name:'Status',profile_id:'loop',payload:'status',format:'text',newline:'\r',send_immediately:false,delay_ms:5000,tags:[]};
  await call('save_commands',{commands:[command]});
  const rejected=await run('window.__TAURI_INTERNALS__.invoke("ipc_call",'+JSON.stringify({op:'save_commands',args:{commands:[{...command,delay_ms:5001}]}})+').catch(e=>e)');
  assert.equal(rejected.code,'INVALID_PARAMS');
  await call('save_settings',{settings:{...bundle.settings,font_size:14}});
  await call('save_logging',{logging:{...bundle.logging,log_capacity_mib:64}});
  await call('save_profiles',{profiles:bundle.profiles});
  await click('.term-info .hub-service-status');
  await clickTool('热重载配置','.hub-popup');
  await wait('!document.querySelector(".hub-rail .hub-count-actions button:last-child").disabled');
  const saved=await call('get_config_bundle');
  assert.deepEqual(saved.commands,[command]);
  assert.equal(saved.settings.font_size,14);
  assert.equal(saved.logging.log_capacity_mib,64);
  assert.equal(saved.profiles[0].id,'loop');
  // Keyboard navigation previews a port without opening it. Activate the row to connect.
  await run(`document.querySelector('.hub-rail button[value="${port}"]').focus()`);
  await press('ArrowDown');
  await wait('document.title.includes("LoopLab")');
  assert((await run('document.title')).startsWith('SerialDuo v'+version));
  await wait('document.querySelector("button[role=option][aria-selected=true]")?.value==="COM65535"');
  assert(await run(`document.querySelector('.term-direct[aria-pressed=true]')?.textContent==='直输' && !document.querySelector('.term-direct-sink')`));
  await click('.term-direct');
  await wait(`document.querySelector('.term-direct[aria-pressed=false]')?.textContent==='只读'`);
  assert.equal((await call('list_ports')).open.length,0);
  await click('.hub-rail button[value="'+port+'"]');
  await wait('!!document.querySelector(".sd-tab.is-active .sd-tab-dot[data-state=connected]")');
  assert(await run(`document.querySelector('.term-direct[aria-pressed=false]')?.textContent==='只读' && !document.querySelector('.term-direct-sink')`));
  await click('.term-direct');
  await wait('document.activeElement.matches(".term-direct-sink")');
  assert.equal(box.command('status',port).connected,true);
  await click('.hub-rail .search-box input');
  await cdp('Input.insertText',{text:'no-match'});
  await wait('!!document.querySelector(".hub-rail .hub-list-empty")');
  await click('.hub-port-picker');
  await wait('document.activeElement.matches(".hub-port-popup input")');
  await cdp('Input.insertText',{text:'LoopLab'});
  await click('.hub-port-popup [role=option][value="'+port+'"]');
  await wait('!document.querySelector(".hub-port-popup")');
  assert.equal(await run('document.querySelector(".hub-rail .search-box input").value'),'no-match');
  await click('.hub-rail .search-box button');
  await click('.hub-rail-toggle');
  await click('.hub-port-picker');
  await wait('document.activeElement.matches(".hub-port-popup input")');
  await cdp('Input.insertText',{text:'LoopLab'});
  await wait('document.querySelector(".hub-port-popup [role=option]")?.value==="COM65535"');
  const enter={key:'Enter',code:'Enter',windowsVirtualKeyCode:13};
  await cdp('Input.dispatchKeyEvent',{...enter,type:'rawKeyDown'});
  await cdp('Input.dispatchKeyEvent',{...enter,type:'rawKeyDown',autoRepeat:true});
  assert(await run('!!document.querySelector(".hub-port-popup")'));
  await cdp('Input.dispatchKeyEvent',{...enter,type:'keyUp'});
  await wait('!document.querySelector(".hub-port-popup") && document.querySelector(".sd-tab.is-active")?.textContent.includes("COM65535")');
  assert.equal(box.command('status',port).tx_bytes,0);
  await wait('!!document.querySelector(".term-sender-main textarea")');
  await click('.sd-composer-hide');
  await wait('!document.querySelector(".term-sender-main textarea")');
  assert.equal(await run('document.querySelector(".term-sender-toggle").getAttribute("aria-expanded")'),'false');
  await click('.term-sender-toggle');
  await wait('!!document.querySelector(".term-sender-main textarea")');
  await wait('document.activeElement.matches(".term-sender-main textarea")');
  await wait('document.querySelector(".term-viewport")?.style.fontSize==="14px"');
  await cdp('Input.insertText',{text:'/stat'});
  await wait('document.querySelector(".sd-slash-item.is-active")?.textContent.includes("Status")');
  await press('Escape');
  await wait('!document.querySelector(".sd-slash-popup") && document.activeElement.value==="/stat"');
  await cdp('Input.insertText',{text:'us'});
  await wait('!!document.querySelector(".sd-slash-item.is-active")');
  await press('Enter');
  await wait('document.activeElement.value==="status" && !document.querySelector(".sd-slash-popup")');
  // Holding Enter across palette dismissal must not submit a command or a bare CR.
  for(const [query,target] of [['Status','.term-sender-main textarea'],['切换时间戳列','.term-direct-sink']]){
    await run('document.querySelector(".term-direct-sink").focus()');
    await press('K',CTRL|SHIFT);
    await wait('document.activeElement.matches(".sd-palette input")');
    await cdp('Input.insertText',{text:query});
    await wait('document.querySelector(".sd-palette-item.is-active")?.textContent.includes("'+query+'")');
    await cdp('Input.dispatchKeyEvent',{...enter,type:'rawKeyDown'});
    await wait('document.activeElement.matches("'+target+'") && !document.querySelector(".sd-palette")');
    await cdp('Input.dispatchKeyEvent',{...enter,type:'rawKeyDown',autoRepeat:true});
    await cdp('Input.dispatchKeyEvent',{...enter,type:'keyUp'});
  }
  await wait('!!document.querySelector(".term-viewport .term-gutter-time")');
  await press('T',CTRL|SHIFT);
  await wait('!document.querySelector(".term-viewport .term-gutter-time")');
  assert.equal(box.command('status',port).tx_bytes,0);
  await click('.term-sender-main textarea');
  await run('document.querySelector(".term-sender-main textarea").select()');
  await cdp('Input.insertText',{text:'GUI-DATA-回环'});
  await click('button.term-send');
  await wait('Array.from(document.querySelectorAll(".term-row-text")).some(e=>e.textContent.includes("GUI-DATA-回环"))');
  assert(!await run('document.querySelector(".term-tx-cmd")?.textContent.includes("GUI-DATA-回环")'));
  const snap = box.command('status',port);
  assert.equal(snap.profile_id,'loop');
  assert.equal(snap.tx_bytes,Buffer.byteLength('GUI-DATA-回环\r'));
  await wait('document.querySelector(".term-info").innerText.includes("RX '+snap.rx_bytes+' B")');
  await wait('document.querySelector(".term-info").innerText.includes("TX '+snap.tx_bytes+' B")');
  const peer=mcp(box);
  await peer.init('Desktop integration');
  assert.equal((await peer.tool('port_status',{port})).structuredContent.epoch,snap.epoch);
  await wait('document.querySelector(".perm-capsule").title.includes("MCP 1")');
  assert(await run('!document.querySelector(".sd-activity-capsule")'));
  const logGeometry=()=>run(`(() => {
    const log=document.querySelector('.term-viewport');
    const {x,y,width,height}=log.getBoundingClientRect();
    return [x,y,width,height,log.scrollTop];
  })()`);
  const idle=await logGeometry();
  assert.equal((await peer.tool('report_activity',{port,message:'Reviewing loopback evidence'})).structuredContent.active,true);
  await wait('document.querySelector(".sd-activity-text")?.textContent.includes("Reviewing loopback evidence")');
  assert.deepEqual(await logGeometry(),idle);
  assert(await run(`(() => {
    const output=document.querySelector('.term-output');
    const island=output.querySelector('.sd-activity-capsule');
    const pill=island.getBoundingClientRect(), pane=output.getBoundingClientRect();
    return output.querySelector('.term-ai-activity').hidden &&
      !document.querySelector('.sd-topbar .sd-activity-capsule,.sd-activity-stop') &&
      Math.abs(pill.x+pill.width/2-pane.x-pane.width/2)<1 &&
      island.contains(document.elementFromPoint(pill.x+pill.width/2,pill.y+pill.height/2));
  })()`));
  const capsuleSize=()=>run(`(async () => {
    const island=document.querySelector('.sd-activity-capsule');
    await Promise.all(island.getAnimations().map(a=>a.finished));
    const {width,height,top}=island.getBoundingClientRect();
    return {width,height,top};
  })()`);
  const compact=await capsuleSize();
  await click('.sd-activity-toggle');
  await wait('document.querySelector(".term-ai-activity:not([hidden])")?.innerText.includes("Reviewing loopback evidence")');
  const expanded=await capsuleSize();
  assert(expanded.width>compact.width && expanded.height>compact.height && expanded.top===compact.top);
  assert.deepEqual(await logGeometry(),idle);
  assert(await run(`(() => {
    const details=document.querySelector('.sd-activity-capsule .term-ai-activity');
    const rect=details.getBoundingClientRect();
    const log=document.querySelector('.term-viewport').getBoundingClientRect();
    return rect.top>=log.top && rect.bottom<=log.bottom &&
      details.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
  })()`));
  await click('.sd-activity-toggle');
  await wait('document.querySelector(".term-ai-activity")?.hidden');
  assert.deepEqual(await capsuleSize(),compact);
  assert.deepEqual(await logGeometry(),idle);
  await peer.tool('report_activity',{port,done:true});
  await wait('!document.querySelector(".term-ai-activity,.sd-activity-capsule")');
  assert.deepEqual(await logGeometry(),idle);
  const reading=peer.tool('read_output',{port,cursor:snap.cursor_end,wait_seconds:1.5});
  await wait('!!document.querySelector(".term-ai-activity .term-ai-operation")');
  assert.equal((await reading).structuredContent.text,'');
  await wait('!document.querySelector(".term-ai-activity")');
  await click('.perm-capsule');
  await click('.policy-card[data-policy="approve_write"]');
  await wait('document.querySelector(".perm-capsule").dataset.policy==="approve_write"');
  const deny=peer.tool('send',{port,text:'denied-text',newline:'\n'});
  await wait('document.querySelector(".approval-banner")?.textContent.includes("denied-text")');
  assert(!await run('!!document.querySelector(".policy-grid")'));
  await press('K',CTRL|SHIFT);
  await wait('document.activeElement.matches("dialog.sd-palette input")');
  await press('y',ALT);
  await press('I',CTRL|SHIFT);
  await press('I',CTRL|SHIFT);
  await cdp('Input.insertText',{text:'no-match-command'});
  await press('Enter');
  assert(await run('document.activeElement.matches(".sd-palette input") && !!document.querySelector(".approval-btn.deny")'));
  await press('Escape');
  await wait('!document.querySelector(".sd-palette")');
  await click('.approval-btn.deny');
  assert.equal((await deny).structuredContent.error.code,'APPROVAL_DENIED');
  assert.equal(box.command('status',port).tx_bytes,snap.tx_bytes);
  const allow=peer.tool('send',{port,text:'SIGNAL-42',newline:'\n',purpose:'Verify the receiver',expected_result:'One echo'});
  await wait('document.querySelector(".approval-banner")?.textContent.includes("SIGNAL-42")');
  assert.match(await run('document.querySelector(".approval-intent").textContent'),/Verify the receiver.*One echo/);
  await click('.approval-btn.allow');
  assert.equal((await allow).structuredContent.written,10);
  await wait('!document.querySelector(".approval-banner")');
  await wait('document.body.innerText.includes("Loop trigger")');
  await click('.term-tx-chip .term-ai-badge');
  await wait('document.querySelector(".term-ai-dialog")?.textContent.includes("Verify the receiver")');
  await click('.term-ai-dialog header button');
  const [line]=(await peer.tool('search_history',{port,keyword:'SIGNAL-42',kinds:['rx']})).structuredContent.lines;
  const annotation={port,seq:line.seq,boot_id:line.boot_id,quote:'SIGNAL-42',
    label:'Matched loopback',note:'The receiver echoed this line'};
  const note=await peer.tool('annotate_log',annotation);
  assert(!note.isError,JSON.stringify(note));
  await click('.term-row[data-kind="rx"] .term-ai-badge');
  await wait('document.querySelector(".term-ai-dialog")?.textContent.includes("The receiver echoed this line")');
  await click('.term-ai-dialog article button');
  await wait('document.querySelector(".term-evidence")?.textContent.includes("SIGNAL-42")');
  await peer.tool('report_finding',{port,label:'Echo confirmed',note:'The loopback received the test input',severity:'warn'});
  await wait('document.querySelector(".term-ai-note[data-kind=finding]")?.textContent.includes("Echo confirmed")');
  assert.equal(box.command('status',port).tx_bytes,snap.tx_bytes+10);
  await clickTool('诊断','.sd-segmented');
  await wait('document.querySelector(".sd-inspector .sd-jump-row")?.textContent.includes("Echo confirmed")');
  await press('X',CTRL|SHIFT);
  await wait('!!document.querySelector(".term-hex-viewport")');
  await click('.sd-inspector .sd-jump-row');
  await wait('document.querySelector(".term-evidence .term-ai-note")?.textContent.includes("Echo confirmed")');
  await wait('document.querySelector(".sd-inspector .sd-jump-row").classList.contains("is-active")');

  const setAiSwitches=async (enabled,...keys)=>{
    await click('.sd-settings-btn');
    for(const key of keys)await click(`dialog.settings input[role=switch][name=${key}]:${enabled?'not(:checked)':'checked'}`);
    await click('dialog.settings footer button.accent');
    await wait('!document.querySelector("dialog.settings")');
    const settings=JSON.parse(readFileSync(join(box.home,'config/settings.json')));
    for(const key of keys)assert.equal(settings[key],enabled,key);
  };
  await peer.tool('report_activity',{port,message:'Checking settings'});
  await wait('document.querySelector(".term-ai-activity")?.textContent.includes("Checking settings")');
  await setAiSwitches(false,'ai_activity','ai_command_intent','ai_annotations','ai_findings');
  assert(await run('!document.querySelector(".term-ai-activity,.term-ai-note,.term-ai-badge,.sd-activity-capsule")'));
  assert(!await run('/Matched loopback|Echo confirmed/.test(document.querySelector(".sd-inspector").textContent)'));
  assert(await run('document.querySelector(".term-tx-chip").textContent.includes("SIGNAL-42")'));
  assert(!await run('/Matched loopback|Echo confirmed/.test(document.querySelector(".term-viewport").textContent)'));
  for(const [op,args] of [
    ['report_activity',{port,message:'Disabled'}],['annotate_log',annotation],
    ['report_finding',{port,label:'Disabled',note:'Do not record'}],
  ])assert.equal((await peer.tool(op,args)).structuredContent.error.code,'PERMISSION_DENIED',op);
  const probe=peer.tool('send',{port,text:'PROBE',newline:'\n',purpose:'Disabled intent',expected_result:'Echo'});
  await wait('document.querySelector(".approval-banner")?.textContent.includes("PROBE")');
  assert(await run('!document.querySelector(".approval-intent")'));
  await click('.approval-btn.allow');
  assert.equal((await probe).structuredContent.written,6);
  await wait('!document.querySelector(".approval-banner")');
  const approvedBytes=snap.tx_bytes+10+6;
  await clickTool('Ctrl+Shift+H');
  await wait('document.querySelector(".term-history-viewport")?.textContent.includes("PROBE")');
  assert(await run('!document.querySelector(".term-ai-note,.term-ai-badge")'));
  assert(!await run('/Matched loopback|Echo confirmed/.test(document.querySelector(".term-history-viewport").textContent)'));
  await setAiSwitches(true,'ai_annotations','ai_command_intent');
  await wait('!!document.querySelector(".term-hist-row[data-kind=rx] .term-ai-badge")');
  assert.equal(await run('document.querySelectorAll(".term-history-viewport .term-tx-chip .term-ai-badge").length'),1);
  assert(await run('!document.querySelector(".term-ai-note[data-kind=finding]")'));
  await click('.term-history-back');
  await setAiSwitches(true,'ai_activity','ai_findings');
  await wait('document.querySelector(".term-ai-note[data-kind=finding]")?.textContent.includes("Echo confirmed")');
  assert(await run('!document.querySelector(".term-ai-activity")'));
  await click('.perm-capsule');
  await click('.policy-card[data-policy="shared"]');
  await wait('document.querySelector(".perm-capsule").dataset.policy==="shared"');
  await click('.perm-capsule');
  const socket=connect(Number(snap.raw_tcp.split(':').at(-1)),'127.0.0.1');
  await once(socket,'connect');
  socket.on('error',()=>{});
  socket.end('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await wait('document.body.innerText.includes("拦截可疑跨协议连接")');
  assert.equal(box.command('status',port).tx_bytes,approvedBytes);

  const held=(await peer.tool('lock_port',{port,ttl_seconds:30})).structuredContent;
  assert.match(held.write_lock,/^mcp:/);
  const pending=peer.tool('wait_for',{port,expect:'NEVER-HERE',timeout:90});
  await wait('!!document.querySelector(".hub-abort-btn")');
  await click('.sd-activity-toggle');
  await wait('document.querySelector(".term-ai-activity:not([hidden])")?.innerText.includes("NEVER-HERE")');
  await capsuleSize();
  assert.equal((await call('port_status',{port})).active_executions.length,1);
  await assertReachable(run,'.sd-activity-stop','.sd-win-btn.is-close');
  await click('.hub-abort-btn');
  assert.equal((await pending).structuredContent.outcome,'cancelled');
  await wait('!document.querySelector(".term-ai-activity,.sd-activity-capsule")');
  assert.equal(box.command('status',port).write_lock,'gui');
  assert.equal((await peer.tool('send',{port,text:'locked'})).structuredContent.error.code,'WRITE_LOCKED');
  await click('.perm-capsule');
  await click('.pop-action-row .pop-btn:not(.accent)');
  await wait('!document.querySelector(".pop-badge.locked")');
  await click('.policy-card[data-policy="shared"]');
  await wait('document.querySelector(".perm-capsule").dataset.policy==="shared"');
  await click('.perm-capsule');
  if (!await run('!!document.querySelector(".term-direct-sink")')) await clickTool('Ctrl+Shift+I');
  await wait('!!document.querySelector(".term-direct-sink")');
  const paste=text=>run(`(()=>{
    const data=new DataTransfer();
    data.setData('text/plain',${JSON.stringify(text)});
    return document.querySelector('.term-direct-sink').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
  })()`);
  const cursor=box.command('status',port).cursor_end;
  assert.equal(await paste('a\nb\r\nc\r'),false);
  const pasteBytes=await call('read_output',{port,cursor,include_base64:true,wait_seconds:2,idle_ms:50});
  assert.equal(Buffer.from(pasteBytes.base64,'base64').toString(),'a\rb\rc\r');
  assert(!await run('Array.from(document.querySelectorAll(".term-tx-cmd")).some(el=>el.textContent==="a ↵ b ↵ c")'));
  assert.equal(await paste('回'.repeat(1400)),false);
  await wait('document.querySelector("dialog .incident-desc")?.textContent.includes("4 KiB")');
  await click('dialog footer button:first-child');
  await click('.term-direct');
  await wait(`document.querySelector('.term-direct[aria-pressed=false]')?.textContent==='只读' && !document.querySelector('.term-direct-sink')`);
  await click('.term-direct');
  await wait(`document.querySelector('.term-direct[aria-pressed=true]')?.textContent==='直输' && document.activeElement.matches('.term-direct-sink')`);
  await click('.term-direct');
  assert.equal(box.command('status',port).tx_bytes,approvedBytes+6);
  await press('H',CTRL|SHIFT);
  await wait('document.querySelector(".term-history-viewport")?.textContent.includes("SIGNAL-42")');
  await wait('document.querySelector(".term-history-viewport .term-ai-note[data-kind=finding]")?.textContent.includes("Echo confirmed")');
  await wait('!!document.querySelector(".term-hist-row[data-kind=rx] .term-ai-badge")');
  assert.equal(await run('document.querySelector(\'.term-hist-row[data-kind="marker"] .term-marker-pill\').textContent'),'Loop trigger');
  assert(await run('Array.from(document.querySelectorAll(\'.term-hist-row[data-kind="lock_change"]\')).some(el=>el.textContent.includes("Desktop integration"))'));
  assert(!await run('document.querySelector(".term-history-viewport").textContent.includes("acquired_at_ms")'));
  await click('.term-history-back');
  const dest=join(box.root,'output.log');
  await call('export_log',{port,destination:dest,format:'log',include_tx:true,include_lifecycle:true});
  assert.match(readFileSync(dest,'utf8'),/SIGNAL-42/);
  await clickTool('Ctrl+Shift+M');
  await click('.incident-form button[type=submit]');
  const uri=await wait('document.querySelector(".incident-uri-box code")?.textContent');
  assert.match(uri,/^serialduo:\/\/incidents\//);
  const md=await run('document.querySelector(".incident-markdown").textContent');
  assert.equal((await peer.call('resources/read',{uri})).result.contents[0].text,md);
  assert.match(md,/SIGNAL-42/);
  await click('.incident-result button.accent');

  await clickTool('硬件','.sd-segmented');
  for(const line of ['DTR','RTS']){
    await click('.sd-inspector [aria-label="'+line+'"]');
    await wait('!!document.querySelector(\'.sd-inspector [aria-label="'+line+'"][aria-checked=true]:enabled\')');
    assert.equal(box.command('status',port).config[line.toLowerCase()],true);
  }
  const selectHardware=async(label,value)=>{
    const field='.sd-inspector .sd-select[aria-label="'+label+'"]';
    await click(field);
    await click('.sd-select-menu [role="menuitemradio"][value="'+value+'"]');
    await wait('!document.querySelector(".sd-select-menu")');
  };
  await selectHardware('流控模式','rtscts');
  await wait('!!document.querySelector(\'.sd-inspector [aria-label="DTR"]:enabled\') && !!document.querySelector(\'.sd-inspector [aria-label="RTS"]:disabled\')');
  assert(await run('document.querySelector(\'.sd-inspector [aria-label="复位预设"]\').disabled'));
  await selectHardware('流控模式','none');
  await wait('!!document.querySelector(\'.sd-inspector [aria-label="RTS"]:enabled\')');
  const boot=box.command('status',port).boot_id;
  await selectHardware('复位预设','esp32_reset');
  await click('.sd-inspector [aria-label="复位预设"] + button');
  await until(()=>box.command('status',port).boot_id===boot+1);
  await selectHardware('Break 时长','100');
  assert.equal(await run('document.querySelector(\'.sd-inspector [aria-label="Break 时长"]\').value'),'100');
  await click('.sd-inspector [aria-label="Break 时长"] + button');
  await until(()=>box.command('status',port).boot_id===boot+2);
  await clickTool('暂放 '+port,'.sd-inspector');
  await wait('!!document.querySelector(".hub-connect.resume")');
  assert.equal(box.command('status',port).suspended,true);
  await click('.hub-connect.resume');
  await wait('!!document.querySelector(".sd-tab.is-active .sd-tab-dot[data-state=connected]")');
  assert.equal(box.command('status',port).epoch,snap.epoch);
  // The tray must still forward approvals, but no RX/TX until the desktop is restored.
  await click('.sd-win-controls button[aria-label="最小化"]');
  await wait('window.__TAURI_INTERNALS__.invoke("plugin:window|is_minimized",{label:"main"})');
  await delay(120);
  const highRisk=peer.tool('send',{port,text:'flash_erase',newline:'\r'});
  await wait('document.querySelector(".approval-banner[data-danger]")?.textContent.includes("flash_erase")');
  await click('.approval-btn.deny');
  assert.equal((await highRisk).structuredContent.error.code,'APPROVAL_DENIED');
  assert.equal(box.command('status',port).tx_bytes,approvedBytes+6);
  const trayWrite=peer.tool('send',{port,text:'TRAY-DATA-42',newline:'\r\n'});
  assert.equal((await trayWrite).structuredContent.written,14);
  await delay(150);
  await run('window.__TAURI_INTERNALS__.invoke("plugin:window|unminimize",{label:"main"})');
  await wait('document.querySelector(".term-viewport")?.textContent.includes("TRAY-DATA-42")');
  assert.equal(await run('Array.from(document.querySelectorAll(".term-row-text")).filter(e=>e.textContent.includes("TRAY-DATA-42")).length'),1);
  assert(!await run('Array.from(document.querySelectorAll(".term-tx-cmd")).some(e=>e.textContent.includes("TRAY-DATA-42"))'));
  await peer.close();
  const raw=connect(Number(snap.raw_tcp.split(':').at(-1)),'127.0.0.1');
  t.after(()=>raw.destroy());
  await once(raw,'connect');
  raw.write('raw-one\nraw-two\r\nraw-three\n');
  await wait('document.querySelector(".perm-capsule").title.includes("Raw TCP 1")');
  await wait('Array.from(document.querySelectorAll(".term-tx-cmd")).some(e=>e.textContent==="raw-one ↵ raw-two ↵ raw-three")');
  await assertRawTxFits(run);
  await clickTool('TX');
  await wait('!document.querySelector(".term-tx-chip")');
  assert(await run('Array.from(document.querySelectorAll(".term-row-text")).some(e=>e.textContent.includes("raw-three"))'));
  await clickTool('TX');
  await wait('!!document.querySelector(\'.term-row .term-tx-chip[data-tx-source="ext"]\')');
  raw.end();
  await wait('!document.querySelector(".perm-capsule").title.includes("Raw TCP")');
  await click('.term-info .hub-service-status');
  await clickTool('停止后台服务','.hub-popup');
  await click('dialog button.danger');
  await wait('document.querySelector(".hub-service-status").dataset.online==="false"');
  assert(!existsSync(box.endpoint));
  assert.equal(gui.exitCode,null);
  await click('.term-info .hub-service-status');
  await clickTool('启动后台服务','.hub-popup');
  await wait('document.querySelector(".hub-service-status").dataset.online==="true"');
  assert.notEqual((await call('list_ports')).instance_id,inventory.instance_id);
  // The single-instance callback restores the existing window, including after a tray close.
  await call('save_settings',{settings:{...saved.settings,tray:true}});
  await click('.sd-win-btn.is-close');
  await wait('window.__TAURI_INTERNALS__.invoke("plugin:window|is_visible",{label:"main"}).then(v=>!v)');
  const second=box.child(join(box.app,'SerialDuo.exe'),[]);
  await until(()=>second.exitCode!==null,10000);
  assert.equal(second.exitCode,0);
  await wait('window.__TAURI_INTERNALS__.invoke("plugin:window|is_visible",{label:"main"})');
  assert.equal(gui.exitCode,null);

  // Closing the window while GUI RPC is blocked must release that client and keep other sessions.
  await call('save_settings',{settings:{...saved.settings,tray:false}});
  const opened=await call('open_port',{port});
  await run('void window.__TAURI_INTERNALS__.invoke("ipc_call",'+JSON.stringify({op:'wait_for',args:{port,expect:'MISSING',timeout:120}})+')');
  await wait('!!document.querySelector(".hub-abort-btn")');
  assert.deepEqual(errors,[]);
  const at=performance.now();
  await click('.sd-win-btn.is-close');
  await until(()=>gui.exitCode!==null,5000);
  assert.equal(gui.exitCode,0);
  t.diagnostic('Desktop exit with pending wait_for took '+Math.round(performance.now()-at)+' ms');
  const kept=box.command('status',port);
  assert.equal(kept.epoch,opened.epoch);
  assert.equal(kept.connected,true);
  await until(()=>box.command('status',port).active_executions.length===0);
});

test('v2.3 desktop E2E: exclusive lock, HEX GUI TX, run_sequence approval, plot, highlights, atomic config, diagnostics & offline incident',
  {skip:process.platform!=='win32',timeout:180000},async t=>{
    const cli=build('--no-default-features','--features','test-loopback','--target','x86_64-pc-windows-msvc');
    const app=buildDesktop();
    const box=sandbox(t,cli);
    box.command('migrate');
    const serial=JSON.parse(readFileSync(join(box.home,'config/settings.json'))).defaults;
    const profile={id:'loop',alias:'LoopV23',match:{hwid_exact:'USB VID:PID=0000:FFFF SER=LOOP'},serial,raw_tcp:true,
      triggers:[{id:'panic',name:'Loop trigger',pattern:'SIGNAL-99',regex:false,severity:'error',auto_marker:true,auto_incident:true}]};
    writeFileSync(join(box.home,'config/profiles.json'),JSON.stringify({version:3,profiles:[profile]}));
    const {run,wait,call,click,clickTool,cdp,press,errors}=await desktop(t,box,app);
    await wait('document.querySelector(".hub-service-status").dataset.online==="true"');

    // Verify Apple Pro Studio home skeleton: single 44px topbar, collapsed rail, open 4-tab inspector, floating composer, 28px status bar
    assert(await run(`(()=>{
      const top=document.querySelector(".sd-topbar");
      const rail=document.querySelector(".hub-rail");
      const insp=document.querySelector(".sd-inspector");
      const tabs=document.querySelectorAll('.sd-inspector [role="tab"]');
      const info=document.querySelector(".term-info");
      const s=document.querySelector(".hub-service-status");
      const composer=document.querySelector(".term-sender-main textarea");
      return Boolean(top && !rail && insp && tabs.length===4 && composer && info && s && s.getBoundingClientRect().width>=40 && Math.round(top.getBoundingClientRect().height)===44 && Math.round(info.getBoundingClientRect().height)===28);
    })()`));

    await cdp('Emulation.setDeviceMetricsOverride',{width:936,height:595,deviceScaleFactor:1,mobile:false});
    await wait('innerWidth===936 && innerHeight===595');
    await assertReachable(run,'.sd-topbar-right .hub-rail-toggle','.sd-topbar-right .hub-connect','.sd-topbar .param-bar > button','.hub-port-picker','.sd-inspector-toggle',
      '.sd-settings-btn','.sd-win-btn','.sd-win-btn.is-close','.term-send','.sd-composer-hide','.term-more');
    assert(await run(`(() => {
      const {right,y,height}=document.querySelector('.sd-topbar-drag').getBoundingClientRect();
      return !document.querySelector('.sd-brand-mark,.sd-topbar-drag > *') &&
        document.elementFromPoint(right-15,y+height/2).hasAttribute('data-tauri-drag-region') &&
        !document.querySelector('.sd-tab-select').hasAttribute('data-tauri-drag-region');
    })()`));
    await press('B',CTRL|SHIFT);
    await wait('!!document.querySelector(".term-sender-toggle")');
    await assertReachable(run,'.term-sender-toggle','.term-more');
    await click('.term-sender-toggle');
    await wait('document.activeElement.matches(".term-sender-main textarea")');
    await click('.hub-split-btn');
    await wait('!!document.querySelector(".hub-split-grid")');
    // Only activate the memory loopback, even if a physical adapter was initially selected.
    const pane = await run(`document.querySelector('#hub-pane-1 button.pane-port-select').value === '${port}' ? 1 : 0`);
    const panePort = `#hub-pane-${pane} button.pane-port-select`;
    const selectedPort = '.sd-select-menu [role="menuitemradio"][aria-checked="true"]';
    const initialPort = await run(`document.querySelector('${panePort}').value`);
    await click(panePort);
    await wait(`document.activeElement.matches('${selectedPort}')`);
    assert.equal(await run('document.activeElement.value'), initialPort);
    await assertReachable(run,selectedPort);
    await press('Escape');
    await wait(`!document.querySelector('.sd-select-menu') && document.activeElement.matches('${panePort}')`);
    await press('ArrowDown');
    await wait(`document.activeElement.matches('${selectedPort}')`);
    await press('ArrowDown');
    assert.notEqual(await run('document.activeElement.value'), initialPort);
    await click('.sd-select-menu button[value=""]');
    await wait(`!!document.querySelector("#hub-pane-${pane} .hub-empty-toolbar .pane-port-select")`);
    assert.equal((await call('list_ports')).open.length,0);
    await click(panePort);
    await click(`.sd-select-menu button[value="${port}"]`);
    await wait(`document.querySelector('${panePort}')?.value === '${port}' && !document.querySelector('.sd-select-menu')`);
    await wait('!!document.querySelector(".sd-tab.is-active .sd-tab-dot[data-state=connected]")');
    const splitEpoch = (await call('port_status',{port})).epoch;
    await assertReachable(run,'.term-send','.sd-composer-hide','.term-more','.sd-win-btn.is-close');
    assert(await run('document.querySelector(".term-sender-main textarea").clientWidth>=90'));
    await click('.sd-topbar [aria-label="切换分屏方向"]');
    await wait('!!document.querySelector(".hub-split-grid[data-direction=vertical]")');
    await assertReachable(run,'.term-send','.sd-composer-hide','.term-more','.sd-win-btn.is-close');
    await click('.hub-split-btn');
    await wait('!document.querySelector(".hub-split-grid")');
    await cdp('Emulation.clearDeviceMetricsOverride');

    // Selecting an already connected port preserves its session.
    await click('.hub-rail-toggle');
    await wait('!!document.querySelector(".hub-rail")');
    assert.equal((await call('list_ports')).available.find(d=>d.port===port)?.description,'Memory loopback');
    await click('button[value="'+port+'"]');
    await wait('document.querySelector(".sd-tab.is-active .sd-tab-port")?.textContent==="COM65535"');
    await wait('!!document.querySelector(".sd-tab.is-active .sd-tab-dot[data-state=connected]")');
    assert.equal((await call('port_status',{port})).epoch,splitEpoch);
    await click('.hub-rail-toggle');
    await wait('!document.querySelector(".hub-rail")');

    const peer=mcp(box);
    await peer.init('V23 Integration');
    t.after(()=>peer.close().catch(()=>{}));

    // 1. exclusive policy auto-grants GUI lock (no self-lockout) and releases on exit
    await click('.perm-capsule');
    await click('.policy-card[data-policy="exclusive"]');
    await wait('document.querySelector(".perm-capsule").dataset.policy==="exclusive"');
    assert.equal(box.command('status',port).write_lock,'gui');
    assert.equal((await peer.tool('send',{port,text:'blocked-by-gui'})).structuredContent.error.code,'WRITE_LOCKED');

    await wait('!!document.querySelector(".term-sender-main textarea")');
    await run('document.querySelector(".term-sender-main textarea").focus()');
    await cdp('Input.insertText',{text:'GUI-EXCL-OK'});
    await click('button.term-send');
    await wait('Array.from(document.querySelectorAll(".term-row-text")).some(e=>e.textContent.includes("GUI-EXCL-OK"))');

    await click('.perm-capsule');
    await click('.policy-card[data-policy="shared"]');
    await wait('document.querySelector(".perm-capsule").dataset.policy==="shared"');
    assert.equal(box.command('status',port).write_lock,null);
    await click('.perm-capsule');

    // 2. GUI TX is recorded in HEX frame buffer
    await clickTool('HEX');
    await wait('Boolean(document.querySelector(".term-hex-viewport"))');
    await wait('Array.from(document.querySelectorAll(".term-hex-frame[data-dir=tx]")).some(e=>e.textContent.includes("GUI-EXCL-OK"))');
    await click('.term-sender-main textarea');
    await cdp('Input.insertText',{text:'LIVE-HEX'});
    await click('.term-send');
    await wait('Array.from(document.querySelectorAll(".term-hex-frame[data-dir=tx]")).some(e=>e.textContent.includes("LIVE-HEX"))');
    const block=Buffer.from('A'.repeat(4080)+'0123456789TAIL\r\n');
    await call('send_bytes',{port,base64_data:block.toString('base64')});
    await wait('Array.from(document.querySelectorAll(".term-hex-frame[data-dir=rx] .term-hex-ascii")).some(e=>e.textContent.includes("TAIL"))');
    assert(await run('document.querySelectorAll(".term-hex-row").length < 100'));
    await press('X',CTRL|SHIFT);
    await wait('Boolean(document.querySelector(".term-viewport"))');

    // A device entering or leaving its alternate screen must not steal a draft.
    await click('.term-sender-main textarea');
    const beforeVT=box.command('status',port).tx_bytes;
    for(const [mode,ready] of [['h','!!document.querySelector(".xterm-helper-textarea")'],['l','!!document.querySelector(".term-direct-sink")']]){
      await call('send',{port,text:'\x1b[?1049'+mode,newline:''});
      await wait(ready);
      assert(await run('document.activeElement.matches(".term-sender-main textarea")'));
      await cdp('Input.insertText',{text:mode});
    }
    await wait('document.activeElement.value==="hl"');
    assert.equal(box.command('status',port).tx_bytes,beforeVT+16);
    await run('document.querySelector(".term-direct-sink").focus()');
    await press('I',CTRL|SHIFT);
    await wait('!document.querySelector(".term-direct-sink")');
    await press('I',CTRL|SHIFT);
    await wait('document.activeElement.matches(".term-direct-sink")');
    for(const [key,selector] of [['W','.term-viewport[data-wrap]'],['T','.term-viewport .term-gutter-time'],['G','.plot-drawer']]){
      await press(key,CTRL|SHIFT);
      await wait('!!document.querySelector("'+selector+'")');
      await press(key,CTRL|SHIFT);
      await wait('!document.querySelector("'+selector+'")');
    }
    assert.equal(box.command('status',port).tx_bytes,beforeVT+16);

    // 3. shared mode hardware control + run_sequence approval banner flow
    const seqReq=peer.tool('run_sequence',{
      port,
      purpose:'Run loopback sequence',
      expected_result:'Echo SEQ-V23',
      steps:[
        {op:'send',text:'SEQ-V23',newline:'\r'},
        {op:'control_lines',dtr:true},
      ],
    });
    await wait('document.querySelector(".approval-banner")?.textContent.includes("执行自动化序列")');
    await click('.approval-btn.allow');
    const seqOut=(await seqReq).structuredContent;
    assert.equal(seqOut.completed,true);
    assert.equal(seqOut.steps_run,2);
    await wait('Array.from(document.querySelectorAll(".term-row-text")).some(e=>e.textContent.includes("SEQ-V23"))');
    await wait('!document.querySelector(".approval-banner")');

    // A running sequence holds the writer even while sleeping.
    const slow=peer.tool('run_sequence',{port,timeout:30,steps:[{op:'sleep',duration_ms:20000}]});
    await until(()=>box.command('status',port).active_executions.some(ex=>ex.op==='run_sequence'));
    await wait('!document.querySelector(".approval-banner") && !!document.querySelector(".sd-activity-stop")');
    await click('.sd-activity-stop');
    const stopped=(await slow).structuredContent;
    assert.equal(stopped.completed,false,JSON.stringify(stopped));
    await until(()=>box.command('status',port).write_lock==='gui');
    await click('.perm-capsule');
    await click('.policy-card[data-policy="shared"]');
    await wait('document.querySelector(".perm-capsule").dataset.policy==="shared"');
    await click('.perm-capsule');

    // 4. Plot 2.0 + get_plot_stats RPC
    await peer.tool('send',{port,text:'PLOT:temp=42.5',newline:'\n'});
    await until(async()=>{
      const st=await call('get_plot_stats',{port});
      return st.series?.some(s=>s.name==='temp' && s.last===42.5);
    },5000);
    await clickTool('波形');
    await wait('Boolean(document.querySelector(".plot-drawer canvas"))');
    await clickTool('波形');

    // 5. save_config_bundle + custom_highlights rendering (via PreferencesDialog UI + backend bundle RPC)
    const bundle=await call('get_config_bundle');
    const tempProfile={
      id:'temp_prof',alias:'TempBoard',notes:'',
      match:{hwid_exact:null,usb_location:null,vid_pid:null,port_fallback:'COM98'},
      serial:bundle.settings.defaults,encoding:'utf-8',line_ending:'\r',local_echo:false,
      send_delay_char_ms:0,send_delay_line_ms:0,prompt_regex:null,highlight_preset:'generic',
      pinned:false,auto_reconnect:false,permission_policy:null,telnet_mode:'shared',
      telnet_fixed_port:null,raw_tcp:false,raw_tcp_http_guard:true,reset_preset:'none',
      boot_patterns:['U-Boot '],triggers:[],last_seen_port:null,
    };
    const tempCmd={
      id:'cmd_temp',name:'Temp Cmd',profile_id:'temp_prof',payload:'help',
      format:'text',newline:'\r',send_immediately:false,delay_ms:0,tags:[],
    };
    await call('save_config_bundle',{
      profiles:[...bundle.profiles,tempProfile],
      commands:[...bundle.commands,tempCmd],
    });
    const afterSave=await call('get_config_bundle');
    assert(afterSave.profiles.some(p=>p.id==='temp_prof'));

    await click('.sd-settings-btn');
    await wait('Boolean(document.querySelector("dialog.settings"))');
    await click('.pref-custom-hl-head button');
    await wait('Boolean(document.querySelector(".pref-hl-pattern"))');
    await run('document.querySelector(".pref-hl-pattern").focus()');
    await cdp('Input.insertText',{text:'CYAN_MARK_42'});
    await click('dialog.settings footer button.accent');
    await wait('!document.querySelector("dialog.settings")');
    assert.equal((await call('get_config_bundle')).settings.custom_highlights[0].pattern,'CYAN_MARK_42');

    await peer.tool('send',{port,text:'CYAN_MARK_42',newline:'\n'});
    await wait('Array.from(document.querySelectorAll(".hl-custom_cyan")).some(el=>el.textContent.includes("CYAN_MARK_42"))');

    // 6. atomic delete_profile unlinks linked command to global
    const delRes=await call('delete_profile',{profile_id:'temp_prof',command_action:'unlink_to_global'});
    assert.equal(delRes.deleted,'temp_prof');
    assert.equal(delRes.affected_commands,1);
    const afterDel=await call('get_config_bundle');
    assert(!afterDel.profiles.some(p=>p.id==='temp_prof'));
    assert.equal(afterDel.commands.find(c=>c.id==='cmd_temp')?.profile_id,null);

    // 7. Create incident, inspect & delete in DiagnosticsDialog (via More menu), test Boot Diff tab
    await call('create_incident_bundle',{port,label:'diag_online',note:'e2e check',severity:'error'});
    await clickTool('Ctrl+Shift+O');
    await wait('document.querySelector(".diagnostics-dialog")?.textContent.includes("diag_online")');
    await wait('document.querySelector(".diag-pre")?.textContent.includes("e2e check")');
    await click('#diag-tab-diff');
    await wait('Boolean(document.querySelector(".diag-diff"))');
    await click('#diag-tab-incidents');
    await wait('document.querySelector(".diagnostics-dialog")?.textContent.includes("diag_online")');
    await click('.diag-port-ops .sd-select');
    await assertReachable(run,'.diagnostics-dialog .sd-select-menu [role="menuitemradio"]');
    await press('Escape');
    await wait('!document.querySelector(".sd-select-menu") && document.activeElement.matches(".diag-port-ops .sd-select")');
    await click('.diag-detail-ops button.danger');
    await wait('!document.querySelector(".diagnostics-dialog .diag-item")?.textContent?.includes("diag_online")');
    await click('.diagnostics-dialog header button');
    await wait('!document.querySelector(".diagnostics-dialog")');

    await press('O',CTRL|SHIFT);
    await wait('!!document.querySelector(".diagnostics-dialog")');
    await press('Escape');
    await wait('!document.querySelector(".diagnostics-dialog")');

    // Verify Profile Manager opens cleanly from the status-bar service submenu
    await click('.term-info .hub-service-status');
    await clickTool('设备画像管理中心','.hub-popup');
    await wait('Boolean(document.querySelector(".profile-manager-dialog"))');
    await click('.profile-manager-dialog header button');
    await wait('!document.querySelector(".profile-manager-dialog")');

    // Verify Inspector collapse/re-open and Ctrl+K Command Palette
    await click('.sd-inspector-toggle');
    await wait('!document.querySelector(".sd-inspector")');
    await click('.sd-inspector-toggle');
    await wait('Boolean(document.querySelector(".sd-inspector"))');
    await run('document.querySelector(".term-direct-sink").focus()');
    await press('K',CTRL|SHIFT);
    await wait('Boolean(document.querySelector(".sd-palette"))');
    await press('Escape');
    await wait('document.activeElement.matches(".term-direct-sink")');
    await click('.term-sender-main textarea');
    await press('k',CTRL);
    await wait('document.activeElement.matches(".sd-palette input")');
    await press('k',CTRL);
    await wait('!document.querySelector(".sd-palette")');

    // 8. Offline incident bundling via IncidentModal without PORT_NOT_OPEN error toast
    await call('close_port',{port,force:true});
    await wait('!document.querySelector(".sd-tab.is-active .sd-tab-dot[data-state=connected]")');
    await press('M',CTRL|SHIFT);
    await wait('document.querySelector(".incident-check input")?.disabled === true');
    await click('.incident-form button[type=submit]');
    const offlineUri=await wait('document.querySelector(".incident-uri-box code")?.textContent');
    assert.match(offlineUri,/^serialduo:\/\/incidents\//);
    assert(!await run('Array.from(document.querySelectorAll(".hub-toast-layer")).some(el=>el.textContent.includes("PORT_NOT_OPEN"))'));
    await click('.incident-result button.accent');

    // An idle tab closes locally. A confirmed opt-out also applies to the next session.
    await click('.sd-tab.is-active .sd-tab-close');
    const empty = '!!document.querySelector(".hub-empty-pane") && !document.querySelector(".sd-tab,dialog[open]")';
    await wait(empty);
    await click('.hub-rail-toggle');
    for (const first of [true, false]) {
      if (first) {
        await click('.hub-rail button[value="'+port+'"]');
      } else {
        await click('.hub-port-picker');
        await wait('document.activeElement.matches(".hub-port-popup input")');
        await cdp('Input.insertText',{text:port});
        await wait(`document.querySelector(".hub-port-popup [role=option]")?.value === '${port}'`);
        await press('Enter');
      }
      await wait('document.querySelector(".sd-tab.is-active .sd-tab-port")?.textContent==="COM65535"');
      await wait('!!document.querySelector(".sd-tab.is-active .sd-tab-dot[data-state=connected]")');
      assert.equal((await call('port_status',{port})).tx_bytes,0);
      await click('.sd-tab.is-active .sd-tab-close');
      if (first) {
        await click('.disconnect-body input[type=checkbox]');
        await click('.hub-dialog footer .danger');
      }
      await wait(empty);
      assert.equal((await call('list_ports')).open.length, 0);
    }

    assert.deepEqual(errors,[]);
  });

if (existsSync(oldArchive)) test('Tauri refuses a busy v1 service and upgrades idle v2.2.2 in an isolated directory',
  {skip:process.platform!=='win32',timeout:120000},async t=>{
    const app=buildDesktop();
    const box=legacySandbox(t,app);
    mkdirSync(join(box.app,'config'),{recursive:true});
    writeFileSync(join(box.app,'config/settings.json'),JSON.stringify({reconnect:true}));
    writeFileSync(join(box.app,'config/ports.json'),JSON.stringify({aliases:{[port]:'Migrated'}}));
    // Simulate a busy v1 inventory without opening a physical device. Keep the actual v2 lock.
    const original=readFileSync(box.endpoint);
    const endpoint=JSON.parse(original);
    const ops=[];
    const busy=createServer(socket=>{
      const lines=createInterface({input:socket});
      lines.on('line',line=>{
        const msg=JSON.parse(line);
        if (!msg.op) {
          assert.equal(msg.protocol,1);
          socket.write(JSON.stringify({protocol:1,instance_id:endpoint.instance_id,owner:'cli:fixture'})+'\n');
        } else {
          ops.push(msg.op);
          socket.end(JSON.stringify({ok:{open:[{port:'COM65534'}]}})+'\n');
        }
      });
    });
    busy.listen(0,'127.0.0.1');
    await once(busy,'listening');
    let ui;
    try {
      writeFileSync(box.endpoint,JSON.stringify({...endpoint,port:busy.address().port}));
      ui=await desktop(t,box,app);
      await ui.wait('document.querySelector("dialog .dialog-warn-box")?.textContent.includes("COM65534")');
      assert(!await ui.run(`document.querySelector("dialog .accent").textContent.includes("v${version}")`));
      const denied=await ui.run('window.__TAURI_INTERNALS__.invoke("ipc_call",{op:"service_action",args:{action:"stop_legacy"}}).catch(e=>e)');
      assert.equal(denied.code,'PORT_BUSY');
      assert(ops.length>=2 && ops.every(op=>op==='list_ports'));
    } finally {
      writeFileSync(box.endpoint,original);
      busy.close();
    }
    const {wait,click,clickTool,call,errors}=ui;
    await click('dialog .accent');
    await wait('document.querySelector("dialog .dialog-warn-box")?.textContent.includes("v1 → v2")');
    assert.equal(JSON.parse(readFileSync(box.endpoint)).protocol,1);
    await wait(`document.querySelector("dialog .accent")?.textContent.includes("v${version}")`);
    await click('dialog .accent');
    await wait('document.querySelector(".hub-service-status")?.dataset.online==="true"');
    assert.equal(JSON.parse(readFileSync(box.endpoint)).protocol,2);
    await click('.term-info .hub-service-status');
    await clickTool('设备画像管理中心','.hub-popup');
    await clickTool('Migrated','.pm-list');
    await wait('document.querySelector(".pm-item.is-active strong")?.textContent==="Migrated"');
    assert(await ui.run(`Array.from(document.querySelectorAll('.pm-toggles label'))
      .some(label=>label.textContent.includes('自动重连') && label.querySelector('input').checked)`));
    const bundle=await call('get_config_bundle');
    assert.equal(bundle.settings.version,3);
    assert(bundle.profiles.some(p=>p.auto_reconnect && p.alias==='Migrated'));
    assert.deepEqual(errors,[]);
  });

if (process.env.SERIALDUO_BENCHMARK === '1') test('1.5 Mbps / 60 s WebView2 rendering with timestamps and highlights',
  {skip:process.platform!=='win32',timeout:180000},async t=>{
    const cli=build('--no-default-features','--features','test-loopback','--target','x86_64-pc-windows-msvc');
    const app=buildDesktop();
    const box=sandbox(t,cli);
    const {run,wait,click,clickTool,call,cdp,errors}=await desktop(t,box,app);
    await wait('document.querySelector(".hub-service-status").dataset.online==="true"');
    const inv=await call('list_ports');
    assert.equal(inv.available.find(d=>d.port===port)?.description,'Memory loopback');
    const opened=await call('open_port',{port,raw_tcp:true,baudrate:1500000});
    await click('.hub-rail-toggle');
    await click('.hub-rail button[value="'+port+'"]');
    await click('.hub-rail-toggle');
    await wait('!document.querySelector(".hub-rail")');
    await wait('!!document.querySelector(".sd-tab.is-active .sd-tab-dot[data-state=connected]")');
    await clickTool('诊断','.sd-segmented');
    await clickTool('时间戳');
    await wait('!!document.querySelector(".term-viewport")');
    // Start at rAF, finish in the first task after layout/paint. Count only changed frames.
    await run('('+function(){
      const viewport=document.querySelector('.term-viewport');
      let changed=false;
      const timings=window.frameTimings=[];
      const channel=new MessageChannel();
      new MutationObserver(()=>{changed=true;}).observe(viewport,{subtree:true,childList:true,characterData:true});
      channel.port1.onmessage=({data})=>{
        if(changed)timings.push(performance.now()-data);
        changed=false;
      };
      function frame(){
        channel.port2.postMessage(performance.now());
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    }+')()');
    const socket=connect(Number(opened.raw_tcp.split(':').at(-1)),'127.0.0.1');
    await once(socket,'connect');
    t.after(()=>socket.destroy());
    socket.setNoDelay(true);
    let received=0;
    socket.on('data',b=>{received+=b.length;});
    const frame=Buffer.from(('WARN: rx buffer test'.padEnd(99,'.')+'\n')+('sample 1.5Mbps'.padEnd(99,'.')+'\n').repeat(24));
    assert.equal(frame.length,2500);
    const heaps=[],retained=[];
    const start=performance.now();
    for(let i=0;i<3600;i++){
      const lag=start+i*1000/60-performance.now();
      if(lag>0)await delay(lag);
      if(!socket.write(frame))await once(socket,'drain');
      if(i%600===599) {
        heaps.push(Math.round((await cdp('Runtime.getHeapUsage')).usedSize/1048576));
        if(i%1200===1199){
          await cdp('HeapProfiler.collectGarbage');
          retained.push(Math.round((await cdp('Runtime.getHeapUsage')).usedSize/1048576));
        }
      }
    }
    const ms=performance.now()-start;
    const bytes=3600*frame.length;
    await until(()=>received>=bytes,10000);
    socket.end();
    assert.equal(received,bytes);
    const status=box.command('status',port);
    assert.equal(status.rx_bytes,bytes);
    assert.equal(status.tx_bytes,bytes);
    assert.equal(status.journal_dropped_events,0);
    await delay(300);
    assert(await run('!!document.querySelector(".term-viewport .term-gutter-time")'));
    assert(await run('!!document.querySelector(".term-viewport .hl-warning")'));
    await assertRawTxFits(run);
    const samples=await run('window.frameTimings.slice().sort((a,b)=>a-b)');
    // Direct input adds a blank cursor row outside the bounded log buffer.
    const cursorRows=await run('document.querySelectorAll(".term-viewport .term-row:not([data-row-id]) .term-direct-caret").length');
    assert.equal(cursorRows,1);
    const rows=await run('document.querySelector(".term-virtual-spacer").offsetHeight / parseFloat(document.querySelector(".term-viewport").style.lineHeight)')-cursorRows;
    const rendered=await run('document.querySelectorAll(".term-row").length');
    const p95=samples[Math.floor(samples.length*0.95)];
    t.diagnostic(JSON.stringify({bytes,ms,frames:samples.length,p95,heapsMiB:heaps,postGcMiB:retained,rows,cursorRows,rendered}));
    assert.deepEqual(errors,[]);
    assert.equal(rows,20000);
    assert(rendered>0 && rendered<100);
    assert(samples.length>1200,'Insufficient WebView2 frames');
    assert(p95<16,'Rendering P95 reached '+p95+'ms');
  });
