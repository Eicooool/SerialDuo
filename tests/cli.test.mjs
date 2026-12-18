import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, sandbox, channel, mcp, port, until, version } from './support.mjs';

const target = process.platform==='win32' ? ['--target','x86_64-pc-windows-msvc'] : [];
const binary = build('--no-default-features','--features','test-loopback',...target);
const opts = {timeout:30000};
function open(box,...flags) {
  const device=box.command('ports').available.find(p=>p.port===port);
  assert.equal(device?.description,'Memory loopback');
  return box.command('open',port,...flags);
}

test('cold commands and migration preserve real v2 settings and both old log files',opts,async t=>{
  const box=sandbox(t,binary);
  const {cli,home,app,endpoint,command,run}=box;
  assert.equal(run(cli,['--version']).trim(),'SerialDuo '+version);
  assert.match(run(cli,[]),/serialduo-cli/);
  assert.equal(command('ports').running,false);
  assert.equal(command('status',port).running,false);
  assert.equal(command('stop').stopped,true);
  assert.throws(()=>command('send',port,'a'),{status:4,stderr:/PORT_NOT_OPEN/});
  assert.throws(()=>command('ports','--json'),{status:2,stderr:/INVALID_PARAMS/});
  assert(!existsSync(endpoint));
  const serial={baudrate:1500000,bytesize:8,parity:'N',stopbits:1,flow_control:'none',rts:false,dtr:false};
  const old={configs:{COM6:serial},baud:{COM6:1500000,COM9:1500000},aliases:{COM6:'Main'},pins:['COM7'],top:['COM6']};
  const save=(root,file,value)=>{
    mkdirSync(join(root,'config'),{recursive:true});
    writeFileSync(join(root,'config',file),JSON.stringify(value));
  };
  save(app,'ports.json',old);
  save(app,'commands.json',{presets:['help','','printenv']});
  save(app,'settings.json',{reconnect:true,language:'en'});
  save(home,'logging.json',{daily:true,log_capacity_mib:8,directory:''});
  assert.equal(command('migrate','--dry-run').profiles,2);
  assert(!existsSync(join(home,'config/schema_version')));
  assert.equal(command('migrate').migrated,true);
  assert.equal(command('migrate').migrated,false);
  const config=path=>JSON.parse(readFileSync(join(home,'config',path)));
  assert.deepEqual(config('backup-v2/executable/ports.json'),old);
  assert.deepEqual(config('backup-v2/shared/logging.json'),{daily:true,log_capacity_mib:8,directory:''});
  assert.equal(config('logging.json').log_capacity_mib,8);
  assert(!('daily' in config('logging.json')));
  assert.equal(config('commands.json').commands.length,2);
  const profiles=config('profiles.json').profiles;
  assert(profiles.every(p=>p.pinned && p.auto_reconnect));
  assert.deepEqual(profiles.find(p=>p.alias==='Main').serial,serial);
  assert(!profiles.some(p=>p.match.port_fallback==='COM9'));
  const dir=join(home,'logs',port);
  mkdirSync(dir,{recursive:true});
  let end=0;
  for (const [file,text] of [['previous','--old\n'],['events','--new\n']]) {
    end+=text.length;
    writeFileSync(join(dir,file+'.jsonl'),JSON.stringify({time:new Date().toISOString(),epoch:'v2',kind:'rx',source:'',end,base64:Buffer.from(text).toString('base64')})+'\n');
  }
  const page=command('search',port,'--limit','1','--','--');
  assert.equal(page.lines[0].text,'--new');
  assert.match(page.before,/^v2:[A-Za-z0-9_-]+$/);
  const peer=mcp(box);
  await peer.init();
  const previous=await peer.tool('search_history',{port,keyword:'--',before:page.before});
  assert.equal(previous.structuredContent.lines[0].text,'--old');
  const next=await peer.tool('search_history',{port,before:null,limit:1});
  assert.equal(command('search',port,'--before',next.structuredContent.before).lines[0].text,'--old');
  await peer.close();
});

test('test-only loopback, tail raw flush, IPC multiplexing, GUI leases and forced shutdown',opts,async t=>{
  const box=sandbox(t,binary);
  const {cli,command,endpoint}=box;
  const opened=open(box,'--raw-tcp');
  assert.equal(opened.config.baudrate,115200);
  const hello=JSON.parse(readFileSync(endpoint));
  assert.equal(hello.protocol,2);
  assert.match(hello.secret,/^[a-f0-9]{64}$/);
  for (const [params,code] of [[{protocol:1},'PROTOCOL_INCOMPATIBLE'],[{secret:'x'},'AUTH_FAILED'],[{mode:'x'},'INVALID_PARAMS']]) {
    const bad=await channel(endpoint,params);
    assert.equal(bad.welcome.error.code,code);
    bad.socket.destroy();
  }
  const rpc=await channel(endpoint);
  const stream=await channel(endpoint,{mode:'stream'});
  assert.equal(rpc.welcome.owner,'gui');
  assert.equal(stream.welcome.owner,'gui');
  for (const mode of ['rpc','stream']){
    const extra=await channel(endpoint,{mode});
    assert.equal(extra.welcome.error.code,'GUI_ALREADY_CONNECTED');
    extra.socket.destroy();
  }
  assert.equal((await stream.call(1,'subscribe',{ports:[port],events:['rx','tx'],mode:'full'})).ok.subscribed,true);
  rpc.send({req_id:1,op:'read_output',args:{port,wait_seconds:30}});
  assert.equal((await rpc.call(2,'port_status',{port})).req_id,2);
  rpc.send({req_id:3,op:'cancel',args:{target_req_id:1}});
  const replies=[await rpc.read(),await rpc.read()];
  assert.equal(replies.find(v=>v.req_id===1).error.code,'OPERATION_CANCELLED');
  assert.equal(replies.find(v=>v.req_id===3).ok.cancelled,true);
  assert.equal(command('send',port,'old','--newline','lf').written,4);
  const events=[await stream.read(),await stream.read()];
  assert.deepEqual(events.map(e=>e.event).sort(),['rx','tx']);
  const data=command('read',port);
  assert.equal(data.text,'old\n');
  assert.equal(typeof data.first_ts_ms,'number');
  assert(!('base64' in data));
  const tail=box.child(cli,['tail',port,'--raw']);
  const chunk=once(tail.stdout,'data');
  await new Promise(resolve=>setTimeout(resolve,250));
  command('send',port,'live');
  assert.equal((await chunk)[0].toString(),'live');
  tail.kill();
  assert.throws(()=>command('stop'),{status:4,stderr:/PORT_BUSY/});
  const start=performance.now();
  assert.equal(command('stop','--force').stopped,true);
  assert(performance.now()-start<2000);
  assert(!existsSync(endpoint));
});

test('MCP strict JSON-RPC, ping and cancellation bypass a blocked execute',opts,async t=>{
  const box=sandbox(t,binary);
  open(box);
  const peer=mcp(box);
  assert.equal((await peer.init()).serverInfo.version,version);
  assert.equal((await peer.call(undefined)).error.code,-32600);
  assert.equal((await peer.call('missing')).error.code,-32601);
  assert.equal((await peer.call('tools/call',{name:'missing'})).error.code,-32602);
  assert.equal((await peer.call('tools/call',{name:'lock_port',arguments:{port,target:'gui'}})).error.code,-32602);
  const parse=JSON.parse(box.run(box.cli,['mcp'],'{\n'));
  assert.equal(parse.error.code,-32700);
  const op=peer.request('tools/call',{name:'execute',arguments:{port,text:'probe',expect:'no reply',timeout:30}});
  await until(()=>box.command('status',port).active_executions.length===1);
  const times=[];
  for (let i=0;i<8;i++){
    const start=performance.now();
    assert.deepEqual((await peer.call('ping')).result,{});
    times.push(performance.now()-start);
  }
  const median=times.sort((a,b)=>a-b)[4];
  t.diagnostic('MCP ping median '+median.toFixed(3)+' ms');
  assert(median<5);
  peer.send({method:'notifications/cancelled',params:{requestId:op.id}});
  const result=(await op.result).result;
  assert.equal(result.structuredContent.error.code,'OPERATION_CANCELLED');
  assert.equal(box.command('status',port).active_executions.length,0);
  const list=(await peer.tool('list_ports')).structuredContent;
  assert.match(list.mcp_clients[0].id,/^mcp:codex:[a-f0-9]{8}$/);
  assert.equal(list.mcp_clients[0].name,'Codex');
  assert.equal(box.command('close',port).closed,port);
  await peer.close();
});

test('junctions under the log directory are rejected before writing',opts,async t=>{
  const box=sandbox(t,binary);
  const target=join(box.root,'outside');
  const {symlinkSync,readdirSync}=await import('node:fs');
  mkdirSync(target);
  mkdirSync(join(box.home,'logs'),{recursive:true});
  symlinkSync(target,join(box.home,'logs',port),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>open(box),{status:1,stderr:/DEVICE_IO_ERROR/});
  assert.deepEqual(readdirSync(target),[]);
});
