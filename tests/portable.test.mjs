import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { build, mcp, sandbox, until, version } from './support.mjs';

const folder=resolve('build',version);
const cli=join(folder,'serialduo-cli.exe');
const headless=join(folder,'serialduo-mcp.exe');
const manifest=JSON.parse(readFileSync('packaging/mcpb/manifest.json'));
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
for (const [path,file,flags] of [[cli,'portable.ps1',['-Cli']],[headless,'mcpb.ps1',[]]]) {
  if (!existsSync(path)) execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',join('scripts',file),...flags],{stdio:'inherit'});
}

test('portable, CLI and MCPB alternate cold starts and never overwrite running images',{timeout:180000},async t=>{
  const box=sandbox(t,cli);
  const desktop=process.env.SERIALDUO_DESKTOP_EXE || build();
  const gui=join(box.app,'SerialDuo.exe');
  copyFileSync(desktop,gui);
  const bundled=join(box.root,'mcpb/server');
  mkdirSync(bundled,{recursive:true});
  const exe=join(bundled,'serialduo-mcp.exe');
  copyFileSync(headless,exe);
  const images=join(box.home,'runtime/bin');
  const status=()=>box.command('status');
  assert.equal(status().running,false);
  assert.equal(manifest.version,version);
  assert.equal(manifest.server.entry_point,'server/serialduo-mcp.exe');
  for (const [path,subsystem] of [[cli,3],[headless,2],[desktop,2]]){
    const pe=readFileSync(path);
    if (path!==desktop) assert(pe.length<=4*1024*1024);
    assert.equal(pe.readUInt16LE(pe.readUInt32LE(60)+92),subsystem);
  }
  const first=mcp(box,exe),second=mcp(box,gui);
  await Promise.all([first.init(),second.init('Desktop Tool')]);
  const tools=(await first.call('tools/list')).result.tools;
  assert.deepEqual(tools.map(t=>t.name).sort(),manifest.tools.map(t=>t.name).sort());
  for (const tool of tools) {
    assert(tool.title && tool.description && tool.annotations);
    assert.equal(tool.outputSchema.type,'object');
    assert(tool.outputSchema.required.length && tool.outputSchema.required.every(k=>k in tool.outputSchema.properties));
    assert.equal(tool.inputSchema.additionalProperties,false);
  }
  assert.equal(existsSync(box.endpoint),false);
  const [a,b]=await Promise.all([first.tool('list_ports'),second.tool('list_ports')]);
  assert.equal(a.isError,false,JSON.stringify(a));
  assert.equal(b.isError,false,JSON.stringify(b));
  assert.equal(a.structuredContent.instance_id,b.structuredContent.instance_id);
  assert.equal(status().mcp_clients.length,2);
  assert.equal(status().log_capacity_mib,32);
  assert(!('daily_logs' in a.structuredContent));
  await Promise.all([first.close(),second.close()]);
  box.command('stop');
  let previous;
  for (let i=0;i<10;i++){
    const image=[cli,desktop,headless][i%3];
    let data;
    if (image===headless){
      const peer=mcp(box,exe);
      await peer.init();
      data=(await peer.tool('list_ports')).structuredContent;
      await peer.close();
    }else{
      data=JSON.parse(box.run(image===cli?box.cli:gui,['start']));
    }
    assert(data.instance_id && data.instance_id!==previous);
    assert.equal(status().instance_id,data.instance_id);
    previous=data.instance_id;
    const file=join(images,'service-'+version+'-'+sha(image).slice(0,8)+'.exe');
    assert.equal(sha(file),sha(image));
    box.command('stop');
    assert(!existsSync(box.endpoint));
  }
  assert.deepEqual(readdirSync(bundled),['serialduo-mcp.exe']);
  copyFileSync(exe,join(box.app,'serialduo-mcp.exe'));
  box.command('start');
  const current=readFileSync(box.endpoint);
  try{
    for (const change of [{protocol:1},{secret:'bad'},{port:0}]){
      writeFileSync(box.endpoint,JSON.stringify({...JSON.parse(current),...change}));
      assert.throws(()=>box.command('start'),{status:3});
    }
  }finally{writeFileSync(box.endpoint,current);}
  box.command('stop');
  const settings=join(box.home,'config/settings.json');
  writeFileSync(settings,JSON.stringify({...JSON.parse(readFileSync(settings)),idle_shutdown_seconds:1}));
  box.command('start');
  await until(()=>!existsSync(box.endpoint));
  assert.equal(status().running,false);
});

test('portable marker isolates data, explicit home takes priority',{timeout:15000},t=>{
  const box=sandbox(t,cli);
  writeFileSync(join(box.app,'.portable'),'');
  delete box.env.SERIALDUO_HOME;
  const isolated=join(box.app,'data');
  try {
    assert.equal(box.command('start').log_directory,join(isolated,'logs'));
  }finally{box.command('stop');}
  assert.equal(box.command('--home',box.home,'start').log_directory,join(box.home,'logs'));
  box.command('--home',box.home,'stop');
});
