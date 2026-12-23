import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { connect } from 'node:net';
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
  assert.throws(()=>open(box,'--raw-tcp'),{status:5,stderr:/PERMISSION_DENIED/});
  const opened=open(box);
  assert.equal(opened.config.baudrate,115200);
  const hello=JSON.parse(readFileSync(endpoint));
  assert.equal(hello.protocol,2);
  assert.match(hello.secret,/^[a-f0-9]{64}$/);
  for (const [params,code] of [[{protocol:1},'PROTOCOL_INCOMPATIBLE'],[{secret:'x'},'AUTH_FAILED'],[{mode:'x'},'INVALID_PARAMS'],[{client_info:{name:'test',label:123}},'INVALID_PARAMS']]) {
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
  rpc.send({req_id:4,op:'execute',args:{port,text:'long command',expect:'never',timeout:120}});
  await until(()=>command('status',port).active_executions.length===1);
  const pending=connect(hello.port,'127.0.0.1');
  await once(pending,'connect');
  const rejected=once(pending,'data');
  const start=performance.now();
  assert.equal(command('stop','--force').stopped,true);
  assert(performance.now()-start<2000);
  assert.equal(JSON.parse((await rejected)[0]).error.code,'SERVICE_STOPPING');
  pending.destroy();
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
  for (const [name,args] of [
    ['send',{}],['send_bytes',{base64_data:'!!!!'}],['wait_for',{expect_regex:'['}],
    ['send',{text:'bad',char_delay_ms:101}],['send_bytes',{base64_data:'YQ==',line_delay_ms:2001}],
    ['run_sequence',{steps:[]}],['run_sequence',{steps:[{op:'sleep'}]}],
    ['run_sequence',{steps:[{op:'send',text:'bad'},{op:'wait_for',pattern:'[',regex:true}]}],
    ['send',{text:'probe',purpose:''}],['send_bytes',{base64_data:'YQ==',expected_result:'x'.repeat(257)}],
    ['execute',{text:'probe',expected_result:'a reply'}],['wait_for',{expect:'ok',purpose:'probe'}],
    ['report_activity',{}],['report_activity',{done:false}],['report_activity',{message:'running',done:true}],
    ['report_activity',{done:true,ttl_seconds:10}],['report_activity',{message:'running',ttl_seconds:4}],
    ['annotate_log',{seq:0,boot_id:1,quote:'line',label:'note'}],['report_finding',{label:'missing note'}],
  ]) {
    assert.equal((await peer.call('tools/call',{name,arguments:{port,...args}})).error.code,-32602);
  }
  const parse=JSON.parse(box.run(box.cli,['mcp'],'{\n'));
  assert.equal(parse.error.code,-32700);
  const frames=box.run(box.cli,['mcp'],'x'.repeat(4*1024*1024)+'\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n{');
  assert.deepEqual(frames.trim().split('\n').map(s=>JSON.parse(s).error?.code??0),[-32700,0,-32700]);
  const intent={purpose:'Test cancellation',expected_result:'No matching reply'};
  const op=peer.request('tools/call',{name:'execute',arguments:{port,text:'probe',expect:'no reply',timeout:30,...intent}});
  await until(()=>box.command('status',port).active_executions.length===1);
  const [active]=(await peer.tool('port_status',{port})).structuredContent.active_executions;
  assert.equal(active.op,'execute');
  assert.equal(active.purpose,intent.purpose);
  assert.equal(active.expected_result,intent.expected_result);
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

const hwid='USB VID:PID=0000:FFFF SER=LOOP';
const alias='Loop board';
function allowLoopbackControls(box) {
  box.command('migrate');
  const path=join(box.home,'config/settings.json');
  writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path)),approve_hardware_controls:false}));
}
function configure(box,overrides={}) {
  box.command('migrate');
  const prefs=join(box.home,'config');
  const serial=JSON.parse(readFileSync(join(prefs,'settings.json'))).defaults;
  const profile={id:'loop',alias,match:{hwid_exact:hwid},notes:'Verify flash target',serial:{...serial,baudrate:1500000},...overrides};
  writeFileSync(join(prefs,'profiles.json'),JSON.stringify({version:3,profiles:[profile]}));
  return profile;
}

test('CLI complete lifecycle, scoped locks, raw bytes, wrap cleanup, boot comparison and streaming export',{timeout:60000},async t=>{
  const box=sandbox(t,binary);
  const {command,cli,run,child}=box;
  allowLoopbackControls(box);
  configure(box,{raw_tcp:true});
  assert.equal(command('profiles','show',alias).id,'loop');
  assert.equal(command('profiles','list').profiles[0].alias,alias);
  assert.equal(command('ports').available.find(d=>d.port===port).profile.baudrate,1500000);
  const opened=command('open',alias,'--raw-tcp');
  assert.equal(opened.config.baudrate,1500000);
  assert.equal(command('status','loop').epoch,opened.epoch);
  assert.throws(()=>command('reconfig',alias,'--expected-epoch','stale','--baudrate','9600'),{status:4,stderr:/EPOCH_MISMATCH/});
  assert.equal(command('reconfig',alias,'--baudrate','9600','--parity','E','--stopbits','1.5').config.stopbits,1.5);
  assert.equal(command('control',alias,'--dtr','1','--rts','0').dtr,true);
  assert.equal(command('control',alias,'--preset','esp32_reset').boot_id,2);
  assert.equal(command('break',alias,'--ms','50').boot_id,3);
  assert.equal(command('send',alias,'--hex','00 ff 41').written,3);
  assert.equal(command('send',alias,'--base64','Qg==').written,1);
  assert.equal(JSON.parse(run(cli,['send',alias,'--stdin'],Buffer.from([0x43,0x0a]))).written,2);
  const data=command('read',alias,'--base64');
  assert.deepEqual(Buffer.from(data.base64,'base64'),Buffer.from([0,255,65,66,67,10]));
  assert.equal(command('lock',alias,'--ttl','10','--','send',port,'one','--newline','crlf').written,5);
  assert.equal(command('status',alias).write_lock,null);
  assert.equal(command('unlock',alias).input_mode,'shared');
  assert.throws(()=>command('send',port,'--hex','1'),{status:2});
  assert.throws(()=>command('send',port,'bad','--stdin'),{status:2});
  const timed=child(cli,['wait',alias,'--expect','missing','--timeout','0.1']);
  assert.equal((await once(timed,'exit'))[0],6);
  const result=command('execute',alias,'build 42','--expect-regex','build [0-9]+','--no-ignore-echo','--capture','--exclusive');
  assert.equal(result.outcome,'matched');
  assert.equal(result.capture_complete,true);
  assert.equal(command('wait',alias,'--cursor',data.cursor,'--expect-any','missing,build').matched_pattern,'build');
  const tail=child(cli,['tail',alias,'--from-end','--include-tx','--timestamps','--json']);
  const rows=[];
  let buf='';
  tail.stdout.on('data',s=>{
    buf+=s.toString();
    const lines=buf.split('\n');buf=lines.pop();
    rows.push(...lines.map(line=>JSON.parse(line)));
  });
  await new Promise(resolve=>setTimeout(resolve,300));
  command('send',alias,'[ 2.100] hello','--newline','lf');
  await until(()=>rows.some(v=>v.kind==='tx')&&rows.some(v=>v.kind==='rx'));
  assert(rows.every(row=>Number.isInteger(row.ts_ms)));
  tail.kill();
  const before=command('status',port);
  assert.equal(command('suspend',alias,'--reason','flash','--timeout','10').suspended,true);
  assert.throws(()=>command('send',alias,'skip'),{status:4,stderr:/PORT_SUSPENDED/});
  assert.equal(command('read',alias).suspended,true);
  assert.equal(command('resume',alias).hwid,hwid);
  assert.equal(command('status',alias).cursor_end,before.cursor_end);
  const args=['wrap',alias,'--reason','firmware','--timeout','30','--',process.execPath,'-e'];
  assert.equal(run(cli,[...args,'process.stdout.write("flash ok")']),'flash ok');
  assert.throws(()=>run(cli,[...args,'process.exit(23)']),{status:23});
  assert.equal(command('status',alias).connected,true);
  assert.throws(()=>run(cli,['wrap',port,'--','serialduo-missing-child-program-xyz']),{status:1});
  const resumed=command('status',port);
  assert.equal(resumed.connected,true);
  assert.equal(resumed.epoch,opened.epoch);
  assert.equal(resumed.raw_tcp,opened.raw_tcp);
  assert.equal(resumed.telnet,opened.telnet);
  command('break',port,'--ms','50');
  command('send',port,'[ 0.120] hello\nERROR test boot\n');
  await until(()=>command('status',port).recent_alerts.errors>=1);
  const diff=command('diff-boots',alias,'--a','3','--b','4','--max-diffs','25');
  assert.deepEqual(diff.new_errors,['ERROR test boot']);
  assert(!diff.diffs.some(d=>d.text==='hello'&&d.kind==='added'));
  assert.match(command('marker',alias,'failure','--note','board reset','--incident').incident_resource_uri,/^serialduo:\/\/incidents\//);
  const dest=join(box.root,'out.jsonl');
  assert(command('export',alias,dest,'--format','jsonl','--include-tx','--include-lifecycle').lines>0);
  const lines=readFileSync(dest,'utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  for (const kind of ['open','config_change','boot','rx','tx','lock_change','suspend','resume','marker']) assert(lines.some(l=>l.kind===kind),kind);
  assert.equal(command('close',alias).closed,port);
  assert.equal(command('daemon','reload').reloaded,true);
  const id=command('daemon','status').instance_id;
  assert.notEqual(command('daemon','restart').instance_id,id);
  assert.equal(command('stop').running,false);
});

function validateShape(schema,value,path) {
  if (schema.const!==undefined) assert.deepEqual(value,schema.const,path);
  if (schema.enum) assert(schema.enum.includes(value),path);
  if (schema.type) {
    const type=value===null?'null':Array.isArray(value)?'array':typeof value;
    const types=[schema.type].flat();
    assert(types.includes(type)||(types.includes('integer')&&Number.isInteger(value)),path+' expected '+types+' got '+type);
  }
  if (typeof value==='string'&&schema.pattern) assert.match(value,new RegExp(schema.pattern),path);
  if (Array.isArray(value)&&schema.items) value.forEach((v,i)=>validateShape(schema.items,v,path+'['+i+']'));
  if (value&&typeof value==='object'&&schema.properties) {
    for(const key of schema.required??[]) assert(key in value,path+'.'+key);
    for(const [key,v] of Object.entries(value)) {
      if(schema.additionalProperties===false) assert(Object.hasOwn(schema.properties,key),path+'.'+key);
      if(schema.properties[key]) validateShape(schema.properties[key],v,path+'.'+key);
    }
  }
}

test('MCP runtime outputs for all 26 tools, nine resources, prompts, profile triggers, captures and HWID recovery',{timeout:60000},async t=>{
  const box=sandbox(t,binary);
  const {command,cli,run}=box;
  allowLoopbackControls(box);
  configure(box,{raw_tcp:true,triggers:[{id:'panic',name:'Board failure',pattern:'PANIC [0-9]+',regex:true,severity:'error',auto_marker:true,auto_incident:true}]});
  const peer=mcp(box);
  for (const version of ['2024-11-05','2025-03-26','2025-06-18','2025-11-25']) {
    const hello=(await peer.call('initialize',{protocolVersion:version,clientInfo:{name:'Codex',version:'1'}})).result;
    assert.equal(hello.protocolVersion,version);
    assert.deepEqual(hello.capabilities.resources,{subscribe:false,listChanged:true});
    assert.deepEqual(hello.capabilities.prompts,{listChanged:false});
  }
  const prompts=(await peer.call('prompts/list')).result.prompts;
  assert.deepEqual(prompts.map(p=>p.name),['diagnose_boot_failure','uboot_break_and_inspect','analyze_incident']);
  for(const p of prompts){
    const args={[p.arguments[0].name]:p.name==='analyze_incident'?'latest':port};
    const {result}=await peer.call('prompts/get',{name:p.name,arguments:args});
    assert.equal(result.messages[0].role,'user');
    assert(result.messages[0].content.text.includes(Object.values(args)[0]));
  }
  assert.equal((await peer.call('prompts/get',{name:'unknown'})).error.code,-32602);
  assert(!existsSync(box.endpoint));
  const tools=(await peer.call('tools/list')).result.tools;
  assert.equal(tools.length,26);
  for(const name of ['report_activity','annotate_log','report_finding']){
    const {annotations,inputSchema}=tools.find(t=>t.name===name);
    assert.equal(annotations.destructiveHint,false);
    assert.equal(annotations.readOnlyHint,false);
    assert(inputSchema.required.includes('port'));
    assert.equal(inputSchema.properties.expected_epoch.type,'string');
  }
  const statusSchema=tools.find(t=>t.name==='port_status').outputSchema;
  assert(!statusSchema.required.includes('ai_activities'));
  for(const key of ['op','purpose','expected_result']){
    assert(!statusSchema.properties.active_executions.items.required.includes(key));
  }
  const codes=statusSchema.properties.error.properties.code.enum;
  assert.equal(new Set(codes).size,25);
  assert(codes.includes('PARTIAL_WRITE') && codes.includes('HWID_MISMATCH'));
  const validated=new Set();
  const tool=async(name,args={})=>{
    const spec=tools.find(t=>t.name===name);
    assert(spec,name);
    const result=await peer.tool(name,name==='list_ports'?args:{port:alias,...args});
    assert.equal(result.isError,false,name+': '+JSON.stringify(result.structuredContent.error));
    const data=result.structuredContent;
    validateShape(spec.outputSchema,data,name);
    validated.add(name);
    return data;
  };
  const resources=(await peer.call('resources/list')).result.resources;
  const templates=(await peer.call('resources/templates/list')).result.resourceTemplates;
  assert.equal(resources.length,4);
  assert.equal(templates.length,5);
  const resource=async(path,mime='application/json')=>{
    const uri='serialduo://'+path;
    const reply=await peer.call('resources/read',{uri});
    assert(!reply.error,JSON.stringify(reply.error));
    const data=reply.result.contents[0];
    assert.equal(data.uri,uri);
    assert.equal(data.mimeType,mime);
    return mime==='application/json'?JSON.parse(data.text):data.text;
  };
  const listed=await tool('list_ports');
  assert(Array.isArray((await resource('commands')).commands));
  assert.equal(listed.available.find(d=>d.port===port).profile.alias,alias);
  assert.equal((await resource('profiles')).profiles[0].id,'loop');
  const opened=await tool('open_port',{hwid,raw_tcp:true});
  await until(()=>peer.notifications.find(n=>n.method==='notifications/resources/list_changed'));
  assert.equal(opened.port,port);
  assert.equal(opened.config.baudrate,1500000);
  assert.equal(opened.created,true);
  assert(!('clients' in opened));
  assert.equal((await resource('ports')).open[0].profile_id,'loop');
  assert.equal((await tool('list_ports')).open[0].profile_id,'loop');
  assert.equal((await tool('port_status')).epoch,opened.epoch);
  const stream=await channel(box.endpoint,{mode:'stream',role:'cli'});
  await stream.call(1,'subscribe',{events:['trigger'],ports:[port]});
  const lock=await tool('lock_port',{ttl_seconds:20});
  assert(lock.expires_at_ms>Date.now());
  const intent={purpose:'Check serial loopback',expected_result:'The transmitted data is echoed'};
  assert.equal((await tool('send',{text:'',newline:'\r',...intent})).written,1);
  await tool('send_bytes',{base64_data:Buffer.from('\x1b[32mtest\x1b[m\n').toString('base64'),...intent});
  const page=await tool('read_output',{wait_seconds:1});
  assert(!('base64' in page));
  assert.match(page.text,/test/);
  assert(!page.text.includes('\x1b'));
  assert.equal((await tool('unlock_port')).write_lock,null);
  const sequence=await tool('run_sequence',{expected_epoch:opened.epoch,exclusive:true,steps:[
    {op:'send',text:'PLOT:temp=42.25',newline:'\r\n'},
    {op:'wait_for',pattern:'temp=42\\.25',regex:true,timeout_ms:1000},
  ]});
  assert.equal(sequence.completed,true);
  assert.equal(sequence.steps_run,2);
  assert.equal(sequence.results[1].outcome,'matched');
  assert.equal((await resource('port/'+port+'/plot')).series[0].last,42.25);
  const tail=await tool('read_output',{tail_lines:1,include_spans:true,include_line_meta:true});
  assert.equal(tail.lines[0].text,'PLOT:temp=42.25');
  assert(tail.spans[0].seq>0);
  assert.equal(tail.lines[0].seq,tail.spans[0].seq);
  const execution=await tool('execute',{text:'hello 123',expect_regex:'hello [0-9]+',ignore_echo:false,exclusive:true,...intent});
  assert.equal(execution.outcome,'matched');
  assert(!('base64' in execution));
  const sent=await tool('control_lines',{preset:'esp32_bootloader'});
  assert.equal(sent.boot_id,2);
  assert.equal((await tool('send_break',{duration_ms:50})).boot_id,3);
  assert.equal((await tool('reconfigure_port',{baudrate:115200})).config.baudrate,115200);
  const suspended=await tool('suspend_port',{reason:'E2E'});
  assert.equal(suspended.suspended,true);
  assert.equal((await tool('read_output')).suspended,true);
  assert.equal((await tool('resume_port')).hwid,hwid);
  assert.equal((await tool('port_status')).epoch,opened.epoch);
  const before=(await tool('port_status')).cursor_end;
  const payload='message\n'.repeat(8192);
  assert.equal(JSON.parse(run(cli,['send',port,'--stdin'],payload)).written,65536);
  await tool('send',{text:'lead\nneedle 42\nend\nfinish\n'});
  const capture=await tool('wait_for',{cursor:before,expect_any:['absent','finish'],timeout:5,capture:true});
  assert.equal(capture.outcome,'matched');
  assert.equal(capture.capture_complete,true);
  assert.equal(capture.received_bytes,65536+26);
  assert(existsSync(capture.capture_abs_path));
  const capture_id=capture.capture_id;
  const block=await tool('read_capture',{capture_id,offset_bytes:65536,max_bytes:5,include_base64:true});
  assert.equal(block.text,'lead\n');
  assert.equal(block.next_offset_bytes,65541);
  const search=await tool('search_capture',{capture_id,keyword:'NEEDLE [0-9]+',regex:true,context_lines:1});
  assert.equal(search.total_matches,1);
  assert.deepEqual(search.matches[0],{line_number:8194,byte_offset:65541,text:'needle 42',before:['lead'],after:['end']});
  assert.equal(command('captures','list',port).captures[0].capture_id,capture_id);
  assert.equal(command('captures','read',alias,capture_id,'--offset-bytes','65536','--max-bytes','5').text,'lead\n');
  assert.equal(command('captures','search',alias,capture_id,'needle').total_matches,1);
  assert.throws(()=>command('captures','read',alias,'../bad'),{status:2});
  const encoded=encodeURIComponent(alias);
  assert.equal((await resource('port/'+encoded+'/captures')).captures.length,1);
  assert.match(await resource('port/'+encoded+'/capture/'+capture_id,'text/plain'),/needle 42/);
  assert((await peer.call('resources/read',{uri:'serialduo://port/%2e%2e/captures'})).error);
  await tool('send',{text:'PA'});
  await tool('send',{text:'NIC 17\nlogin: '});
  const hit=await stream.read();
  assert.equal(hit.event,'trigger');
  assert.equal(hit.data.rule_id,'panic');
  assert(hit.data.incident_id,JSON.stringify(hit.data));
  assert.match(await resource('incidents/'+hit.data.incident_id,'text/markdown'),/PANIC 17/);
  const screen=await tool('get_screen_snapshot',{include_tx:false});
  assert.equal(screen.trailing_line,'login: ');
  assert.match(await resource('port/'+encoded+'/screen','text/plain'),/login: /);
  assert((await tool('diff_boots')).new_errors.includes('PANIC 17'));
  const prior=await tool('port_status');
  const expected_epoch=prior.epoch;
  const message='Checking the latest boot log';
  assert.equal((await peer.tool('report_activity',{port,message,expected_epoch:'stale'})).structuredContent.error.code,'EPOCH_MISMATCH');
  assert.deepEqual(await tool('report_activity',{message,expected_epoch}),{port,active:true});
  assert((await tool('list_ports')).open[0].ai_activities.some(a=>a.message===message && a.client_name==='Codex'));
  assert.deepEqual(await tool('report_activity',{done:true,expected_epoch}),{port,active:false});
  assert.deepEqual((await tool('port_status')).ai_activities,[]);
  const [rx]=(await tool('search_history',{kinds:['rx'],keyword:'needle 42'})).lines;
  assert.equal(rx.text,'needle 42');
  const annotation=await tool('annotate_log',{seq:rx.seq,boot_id:rx.boot_id,quote:rx.text,label:'Loopback evidence',expected_epoch});
  const finding=await tool('report_finding',{label:'Panic line detected',note:'The loopback echoed PANIC 17.',severity:'warn',expected_epoch});
  for(const result of [annotation,finding]){
    assert.equal(result.port,port);
    assert.equal(result.incident_id,null);
    assert.equal(result.incident_resource_uri,null);
  }
  const after=await tool('port_status');
  assert.equal(after.write_sequence,prior.write_sequence);
  assert.equal(after.tx_bytes,prior.tx_bytes);
  const marker=await tool('add_marker',{label:'Manual incident',severity:'warn',create_incident:true});
  assert.equal((await resource('incidents')).incidents[0].incident_id,marker.incident_id);
  assert.match(await resource('incidents/latest','text/markdown'),/Manual incident/);
  const history=await tool('search_history',{kinds:['marker'],before:null});
  assert(history.lines.some(l=>l.meta.label==='Board failure'));
  assert(history.lines.some(l=>l.meta.label==='Manual incident'));
  assert(history.lines.some(l=>l.seq===annotation.seq && l.meta.label==='Loopback evidence'));
  assert(history.lines.some(l=>l.seq===finding.seq && l.meta.label==='Panic line detected'));
  const path=join(box.home,'logs',port,'incidents',marker.incident_id+'.json');
  const incident=JSON.parse(readFileSync(path));
  assert.equal(incident.recent_timeline.length,200);
  assert(incident.related_captures.includes(capture_id));
  assert.equal(incident.uri,marker.incident_resource_uri);
  assert.equal(incident.profile.alias,alias);
  assert.equal(incident.config.baudrate,115200);
  assert.deepEqual(command('captures','prune',port,'--keep','0').removed,[capture_id]);
  assert.equal((await peer.tool('read_capture',{port,capture_id})).structuredContent.error.code,'CAPTURE_NOT_FOUND');
  assert.equal((await tool('close_port',{expected_epoch:opened.epoch})).closed,port);
  assert.equal((await peer.tool('report_activity',{port,message})).structuredContent.error.code,'PORT_NOT_OPEN');
  assert.deepEqual([...validated].sort(),tools.map(t=>t.name).sort());
  stream.socket.destroy();
  await peer.close();
});

test('IPC write approval, forced takeover and per-session cancellation',{timeout:40000},async t=>{
  const box=sandbox(t,binary);
  configure(box,{permission_policy:'approve_write'});
  box.command('open',alias);
  const peer=mcp(box);
  await peer.init();
  const gui=await channel(box.endpoint);
  const denied=await peer.tool('send',{port,text:'forbidden'});
  assert.equal(denied.structuredContent.error.code,'APPROVAL_DENIED');
  assert.equal(denied.structuredContent.error.details.reason,'no_gui');
  assert.equal(box.command('status',port).tx_bytes,0);
  const stream=await channel(box.endpoint,{mode:'stream'});
  await stream.call(1,'subscribe',{events:['approval_request','approval_resolved','lock_revoked'],mode:'alerts_only'});
  const pending=peer.request('tools/call',{name:'send',arguments:{port,text:'permitted',newline:'\r'}});
  const event=await stream.read();
  assert.equal(event.event,'approval_request');
  assert.equal(event.data.client_name,'Codex');
  assert.equal(event.data.profile_notes,'Verify flash target');
  assert.equal(event.data.byte_len,10);
  assert.equal(box.command('status',port).tx_bytes,0);
  assert((await gui.call(1,'resolve_approval',{approval_id:event.data.approval_id,decision:'allow_session'})).ok.resolved);
  assert.equal((await stream.read()).event,'approval_resolved');
  assert.equal((await pending.result).result.structuredContent.written,10);
  assert.equal((await peer.tool('send',{port,text:'ok\r'})).structuredContent.written,3);
  const high=peer.request('tools/call',{name:'send_bytes',arguments:{port,base64_data:Buffer.from('rm -rf /\r').toString('base64')}});
  const danger=await stream.read();
  assert(danger.data.matched_danger_rule);
  peer.send({method:'notifications/cancelled',params:{requestId:high.id}});
  assert.equal((await high.result).result.structuredContent.error.code,'OPERATION_CANCELLED');
  assert.equal((await stream.read()).event,'approval_resolved');
  assert.equal((await gui.call(2,'resolve_approval',{approval_id:danger.data.approval_id,decision:'allow_once'})).error.code,'INVALID_PARAMS');
  const held=(await peer.tool('lock_port',{port,ttl_seconds:10})).structuredContent;
  const wait=peer.request('tools/call',{name:'wait_for',arguments:{port,expect:'unseen',timeout:30}});
  const running=await until(()=>box.command('status',port).active_executions[0]);
  assert.equal((await gui.call(3,'cancel_execution',{port,exec_id:running.exec_id})).ok.cancelled,1);
  assert.equal((await wait.result).result.structuredContent.outcome,'cancelled');
  const takeover=await gui.call(4,'lock_port',{port,force_takeover:true});
  assert.equal(takeover.ok.write_lock,'gui');
  const revoked=await stream.read();
  assert.deepEqual(revoked.data,{previous_holder:held.write_lock,new_holder:'gui'});
  assert.equal((await peer.tool('send',{port,text:'blocked'})).structuredContent.error.code,'WRITE_LOCKED');
  assert.equal((await gui.call(5,'send',{port,text:'human'})).ok.written,5);
  assert.equal(box.command('status',port).tx_bytes,18);
  gui.socket.destroy();
  stream.socket.destroy();
  await peer.close();
});

test('MCP progress uses received bytes, TTL and suspend timeout warn without reopening',{timeout:40000},async t=>{
  const box=sandbox(t,binary);
  allowLoopbackControls(box);
  open(box);
  const peer=mcp(box);
  await peer.init();
  const stream=await channel(box.endpoint,{role:'cli',mode:'stream'});
  await stream.call(1,'subscribe',{events:['suspend_timeout_warning']});
  const wait=peer.request('tools/call',{name:'wait_for',arguments:{port,expect:'absent',timeout:20},_meta:{progressToken:'token-7'}});
  await until(()=>box.command('status',port).active_executions.length===1);
  box.command('send',port,'progress');
  const notification=await until(()=>peer.notifications.find(n=>n.method==='notifications/progress'));
  assert.equal(notification.params.progressToken,'token-7');
  assert.equal(notification.params.progress,8);
  const force=box.command('suspend',port,'--force','--timeout','10','--reason','debug');
  assert.equal((await wait.result).result.structuredContent.outcome,'suspended');
  const held=(await peer.tool('lock_port',{port,ttl_seconds:10})).structuredContent;
  assert.equal(held.input_mode,'locked');
  const warning=await stream.read();
  assert.equal(warning.event,'suspend_timeout_warning');
  assert.equal(warning.data.reason,'debug');
  assert.equal(warning.data.since_ms+10000,force.expires_at_ms);
  await until(()=>box.command('status',port).write_lock===null);
  assert.equal(box.command('status',port).suspended,true);
  assert.equal(box.command('resume',port).connected,true);
  stream.socket.destroy();
  await peer.close();
});

test('Windows Ctrl+C restores a wrapped port on a private console',{timeout:30000,skip:process.platform!=='win32'},t=>{
  const box=sandbox(t,binary);
  allowLoopbackControls(box);
  const before=open(box);
  box.run('python.exe',['tests/ctrl_c.py',box.cli,port]);
  const after=box.command('status',port);
  assert.equal(after.epoch,before.epoch);
  assert.equal(after.suspended,false);
  assert.equal(after.connected,true);
  assert.equal(box.command('send',port,'after').written,5);
});

test('Telnet and raw TCP retain connections and byte rules over suspend and resume',opts,async t=>{
  const {createConnection}=await import('node:net');
  const box=sandbox(t,binary);
  allowLoopbackControls(box);
  configure(box,{raw_tcp:true});
  const state=open(box,'--raw-tcp');
  box.command('send',port,'history');
  await until(()=>box.command('status',port).rx_bytes===7);
  const connect=async address=>{
    const [host,port]=address.split(':');
    const socket=createConnection({host,port:Number(port)});
    const data=[];
    socket.on('data',b=>data.push(b));
    t.after(()=>socket.destroy());
    await once(socket,'connect');
    return {socket,read:()=>Buffer.concat(data)};
  };
  const raw=await connect(state.raw_tcp),telnet=await connect(state.telnet);
  await until(()=>telnet.read().length>=22);
  assert.equal(raw.read().length,0);
  assert.equal(telnet.read().subarray(15).toString(),'history');
  telnet.socket.write(Buffer.from([255,251,0,13,10,13,0,255,255]));
  await until(()=>raw.read().length>=5);
  assert.deepEqual(raw.read(),Buffer.from([13,10,13,0,255]));
  telnet.socket.write(Buffer.from([255,243]));
  await until(()=>box.command('status',port).boot_id===2);
  box.command('suspend',port,'--reason','test');
  const before=box.command('status',port);
  raw.socket.write('discard');
  telnet.socket.write('discard');
  await new Promise(resolve=>setTimeout(resolve,150));
  box.command('resume',port);
  const status=box.command('status',port);
  assert.equal(status.tx_bytes,before.tx_bytes);
  assert.equal(status.terminal_clients,2);
  assert.equal(status.epoch,before.epoch);
  raw.socket.write(Buffer.from([0,255,65]));
  await until(()=>raw.read().length===8);
  assert.deepEqual(raw.read().subarray(5),Buffer.from([0,255,65]));
  await until(()=>telnet.read().at(-1)===65);
  assert.deepEqual(telnet.read().subarray(-4),Buffer.from([0,255,255,65]));
  const history=box.command('search',port,'--kinds','boot');
  assert.equal(history.lines.at(-1).meta.reason,'uart_break');
});

test('a blocked approval loses authority immediately on GUI takeover or expiry',{timeout:35000},async t=>{
  const box=sandbox(t,binary);
  configure(box,{permission_policy:'approve_write'});
  const path=join(box.home,'config/settings.json');
  writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path)),approval_timeout_seconds:10}));
  box.command('open',alias);
  const gui=await channel(box.endpoint);
  const stream=await channel(box.endpoint,{mode:'stream'});
  await stream.call(1,'subscribe',{events:['approval_request','approval_resolved']});
  const peer=mcp(box);
  await peer.init();
  const blocked=peer.request('tools/call',{name:'send',arguments:{port,text:'never'}});
  const approval=await stream.read();
  assert.equal(approval.event,'approval_request');
  assert.equal((await gui.call(1,'lock_port',{port,force_takeover:true})).ok.write_lock,'gui');
  const result=await blocked.result;
  assert.equal(result.result.structuredContent.error.code,'WRITE_LOCKED');
  assert.equal((await stream.read()).data.approval_id,approval.data.approval_id);
  assert.equal((await gui.call(2,'send',{port,text:'OK'})).ok.written,2);
  await gui.call(3,'unlock_port',{port});
  await gui.call(4,'set_permission_policy',{port,policy:'approve_write'});
  const timeout=await peer.tool('send',{port,text:'fail closed'});
  assert.equal(timeout.structuredContent.error.code,'APPROVAL_TIMEOUT');
  assert.equal(timeout.structuredContent.error.details.timeout_seconds,10);
  assert.equal(box.command('status',port).tx_bytes,2);
  await peer.close();
  gui.socket.destroy();
  stream.socket.destroy();
});

test('the IPC limit rejects 129 and immediately reuses released slots',opts,async t=>{
  const box=sandbox(t,binary);
  box.command('start');
  const peers=await Promise.all(Array.from({length:128},()=>channel(box.endpoint,{role:'cli'})));
  try {
    for (const p of peers) assert.match(p.welcome.owner,/^cli:/);
    const rejected=await channel(box.endpoint,{role:'mcp'});
    assert.equal(rejected.welcome.error.code,'TOO_MANY_CLIENTS');
    assert.equal(rejected.welcome.error.details.limit,128);
    rejected.socket.destroy();
    peers[0].socket.end();
    await once(peers[0].socket,'close');
    const active=await channel(box.endpoint,{role:'mcp'});
    peers.push(active);
    assert.match(active.welcome.owner,/^mcp:/);
    assert.equal((await active.call(1,'list_ports')).ok.mcp_clients.length,1);
  }finally{
    for(const p of peers) p.socket.destroy();
  }
});

test('GUI bundle, exclusive writes, offline incidents and MCP config notifications share one daemon',opts,async t=>{
  const box=sandbox(t,binary);
  const opened=open(box);
  const gui=await channel(box.endpoint);
  const peer=mcp(box);
  try {
    await peer.init();
    await peer.tool('list_ports');
    const original=(await gui.call(1,'get_config_bundle')).ok;
    assert.equal(original.settings.approve_hardware_controls,true);
    const profile={id:'loop',alias,match:{hwid_exact:hwid},serial:opened.config,last_seen_port:port};
    const command={id:'status',name:'Status',payload:'status',format:'text',newline:'\r',profile_id:profile.id,send_immediately:false,delay_ms:0,tags:[]};
    assert.deepEqual((await gui.call(2,'save_config_bundle',{profiles:[profile],commands:[command]})).ok,{saved:true});
    await until(()=>peer.notifications.some(n=>n.method==='notifications/resources/list_changed'));
    assert.equal((await gui.call(3,'save_config_bundle',{profiles:[]})).error.code,'INVALID_PARAMS');
    assert.equal((await gui.call(4,'list_commands',{profile_id:'loop'})).ok.commands[0].profile_id,'loop');
    const policy=(await gui.call(5,'set_permission_policy',{port,policy:'exclusive'})).ok;
    assert.equal(policy.write_lock,'gui');
    assert.equal((await gui.call(6,'send',{port,text:'offline evidence\n'})).ok.written,17);
    assert.equal((await peer.tool('send',{port,text:'blocked'})).structuredContent.error.code,'WRITE_LOCKED');
    assert.equal((await gui.call(7,'set_permission_policy',{port,policy:'shared'})).ok.write_lock,null);
    assert.equal((await peer.tool('suspend_port',{port,reason:'test'})).structuredContent.error.code,'APPROVAL_DENIED');
    assert.equal((await gui.call(8,'read_output',{port,wait_seconds:1})).ok.text,'offline evidence\n');
    assert.equal((await gui.call(9,'close_port',{port})).ok.closed,port);
    const incident=(await gui.call(10,'create_incident_bundle',{port,label:'offline'})).ok;
    assert.match(incident.markdown,/offline evidence/);
    assert.equal(incident.profile_alias,alias);
    const {incident_id}=incident;
    assert.equal((await gui.call(11,'delete_incident',{port,incident_id})).ok.deleted,incident_id);
    assert.deepEqual((await gui.call(12,'delete_profile',{profile_id:'loop'})).ok,{deleted:'loop',affected_commands:1});
    const final=(await gui.call(13,'get_config_bundle')).ok;
    assert.deepEqual(final.profiles,[]);
    assert.deepEqual(final.commands,[{...command,profile_id:null}]);
  } finally {
    gui.socket.destroy();
    await peer.close();
  }
});

test('reload applies valid logging and approval settings, invalid JSON cannot weaken live policy',opts,async t=>{
  const box=sandbox(t,binary);
  const {home,endpoint,command}=box;
  const {epoch}=open(box);
  const gui=await channel(endpoint);
  try {
    const initial=(await gui.call(1,'get_config_bundle')).ok;
    const directory=join(home,'moved logs');
    const logging={...initial.logging,directory,log_capacity_mib:2,segment_size_mib:1};
    assert.equal((await gui.call(2,'save_logging',{logging})).ok.saved,true);
    assert.equal(command('status').log_directory,directory);
    const settings={...initial.settings,dangerous_command_patterns:['^confirm-me']};
    assert.equal((await gui.call(3,'save_settings',{settings})).ok.saved,true);
    assert.throws(()=>command('send',port,'confirm-me'),{status:5,stderr:/APPROVAL_DENIED/});
    const settingsFile=join(home,'config/settings.json');
    writeFileSync(settingsFile,'{"dangerous_command_patterns":');
    assert.throws(()=>command('daemon','reload'),{status:2,stderr:/INVALID_PARAMS/});
    assert.throws(()=>command('send',port,'confirm-me'),{status:5,stderr:/APPROVAL_DENIED/});
    writeFileSync(settingsFile,JSON.stringify(initial.settings));
    assert.equal(command('daemon','reload').reloaded,true);
    assert.equal(command('send',port,'confirm-me','--newline','lf').written,11);
    assert.equal(command('read',port,'--wait-seconds','1').text,'confirm-me\n');
    assert.equal(command('status',port).epoch,epoch);
    assert.equal(command('search',port,'confirm-me').lines[0].text,'confirm-me');
    assert(existsSync(join(directory,port,'segments')));
    assert.equal((await gui.call(4,'save_logging',{logging:{...logging,daily:true}})).error.code,'INVALID_PARAMS');
    assert.deepEqual((await gui.call(5,'get_config_bundle')).ok.logging,logging);
  } finally {
    gui.socket.destroy();
  }
});

test('capture directory junctions are rejected for both lookup and pruning',opts,async t=>{
  const box=sandbox(t,binary);
  const {symlinkSync}=await import('node:fs');
  const outside=join(box.root,'outside');
  const dir=join(box.home,'logs',port);
  const id='20261217-100000-0123456789abcdef0123456789abcdef';
  const data=join(outside,id+'.log');
  mkdirSync(outside);
  mkdirSync(dir,{recursive:true});
  writeFileSync(data,'private');
  symlinkSync(outside,join(dir,'captures'),process.platform==='win32'?'junction':'dir');
  box.command('start');
  assert.throws(()=>box.command('captures','read',port,id),{status:1,stderr:/DEVICE_IO_ERROR/});
  assert.throws(()=>box.command('captures','prune',port,'--keep','0'),{status:1,stderr:/DEVICE_IO_ERROR/});
  assert.equal(readFileSync(data,'utf8'),'private');
});

test('alerts-only streams carry complete snapshots on state changes and validate IPC flags',opts,async t=>{
  const box=sandbox(t,binary);
  const {epoch}=open(box);
  const gui=await channel(box.endpoint);
  const stream=await channel(box.endpoint,{mode:'stream'});
  try {
    assert.equal((await stream.call(1,'subscribe',{mode:0})).error.code,'INVALID_PARAMS');
    assert.equal((await stream.call(2,'subscribe',{mode:'alerts_only',ports:[port],events:['rx','tx','port_state']})).ok.subscribed,true);
    assert.equal((await gui.call(1,'stop',{force:'false'})).error.code,'INVALID_PARAMS');
    assert.equal((await gui.call(2,'suspend_port',{port,reason:'test',force:1})).error.code,'INVALID_PARAMS');
    assert.equal((await gui.call(3,'send',{port,text:'test'})).ok.written,4);
    assert.equal((await gui.call(4,'suspend_port',{port,reason:'temporary'})).ok.suspended,true);
    const suspended=await stream.read();
    assert.equal(suspended.event,'port_state');
    assert.equal(suspended.data.connected,false);
    assert.equal(suspended.data.suspended,true);
    assert.equal(suspended.data.suspend_reason,'temporary');
    assert.equal(suspended.data.epoch,epoch);
    assert.equal((await gui.call(5,'resume_port',{port})).ok.connected,true);
    const active=await stream.read();
    assert.equal(active.data.connected,true);
    assert.equal(active.data.suspended,false);
    assert.equal(active.data.epoch,epoch);
    assert.equal((await gui.call(6,'set_permission_policy',{port,policy:'read_only'})).ok.permission_policy,'read_only');
    assert.equal((await stream.read()).data.permission_policy,'read_only');
  } finally {
    gui.socket.destroy();
    stream.socket.destroy();
  }
});

test('active profiles reload trigger rules, boot patterns and idle timeout without a reopen',opts,async t=>{
  const box=sandbox(t,binary);
  configure(box);
  const {command,endpoint,home}=box;
  const opened=command('open',alias);
  const gui=await channel(endpoint);
  const stream=await channel(endpoint,{mode:'stream'});
  try {
    await stream.call(1,'subscribe',{events:['trigger'],ports:[port]});
    const config=(await gui.call(1,'get_config_bundle')).ok;
    const [profile]=config.profiles;
    profile.alias='Renamed';
    profile.boot_patterns=['NEW START'];
    profile.triggers=[{id:'fault',name:'Fault',pattern:'T_FAULT',severity:'error'}];
    assert.equal((await gui.call(2,'save_profiles',{profiles:[profile]})).ok.saved,true);
    const settings={...config.settings,idle_shutdown_seconds:1,error_words:['T_FAULT']};
    writeFileSync(join(home,'config/settings.json'),JSON.stringify(settings));
    assert.equal(command('daemon','reload').reloaded,true);
    command('send','Renamed','NEW START\nT_FAULT\n');
    assert.equal((await stream.read()).data.rule_id,'fault');
    const active=command('status','Renamed');
    assert.equal(active.epoch,opened.epoch);
    assert.equal(active.profile_alias,'Renamed');
    assert.equal(active.boot_id,opened.boot_id+1);
    assert.equal(active.recent_alerts.errors,1);
    command('close',port);
  } finally {
    gui.socket.destroy();
    stream.socket.destroy();
  }
  await until(()=>!existsSync(endpoint));
});
