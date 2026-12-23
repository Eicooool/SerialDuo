import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, copyFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { createInterface } from 'node:readline';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export const version = readFileSync('src-tauri/Cargo.toml', 'utf8').match(/^version = "(.+)"/m)[1];
export const port = 'COM65535';

export function build(...features) {
  const env = {...process.env};
  const local = resolve('build/toolchain');
  if (existsSync(join(local, 'cargo/bin/cargo.exe'))) {
    env.CARGO_HOME = join(local, 'cargo');
    env.RUSTUP_HOME = join(local, 'rustup');
    env.PATH = [join(local, 'cargo/bin'), process.env.PATH].join(delimiter);
  }
  const args = ['build', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', ...features];
  execFileSync('cargo', args, {env, stdio:'inherit', windowsHide:true});
  const target = args.includes('--target') ? args[args.indexOf('--target') + 1] : '';
  return resolve('src-tauri/target', target, 'debug', process.platform === 'win32' ? 'SerialDuo.exe' : 'SerialDuo');
}

export const oldArchive=resolve('build/2.2.2/serialduo-cli-2.2.2-windows-x64.zip');

export function legacySandbox(t, binary) {
  const box=sandbox(t,binary,true);
  const old=join(box.app,'cli-v2.exe');
  assert.equal(createHash('sha256').update(readFileSync(oldArchive)).digest('hex'),'89cb53f829df2cd97cb5c8e678af916c18e850ebdebea540bbc968ccd1c4e44b');
  execFileSync('powershell.exe',['-NoProfile','-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[IO.Compression.ZipFile]::OpenRead($env:TEST_ZIP); try { [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry("serialduo-cli.exe"),$env:TEST_EXE) } finally { $zip.Dispose() }'],
    {env:{...box.env,TEST_ZIP:oldArchive,TEST_EXE:old},windowsHide:true});
  box.run(old,['start']);
  const hello=JSON.parse(readFileSync(box.endpoint));
  assert.equal(hello.version,'2.2.2');
  assert.equal(hello.protocol,1);
  return box;
}

export function sandbox(t, binary, legacy = false) {
  const root = mkdtempSync(join(tmpdir(), 'serialduo-v3-'));
  const app = join(root,'app');
  mkdirSync(app);
  const cli = join(app,'serialduo-cli.exe');
  copyFileSync(binary, cli);
  const home = legacy ? join(root,'local','SerialDuo') : join(root,'home');
  const env = {...process.env, SERIALDUO_HOME:home, LOCALAPPDATA:join(root,'local')};
  const endpoint = join(home,'runtime/service.json');
  const children = new Set();
  function run(exe,args,input) {
    return execFileSync(exe, args, {env,input,encoding:'utf8',stdio:'pipe',windowsHide:true,timeout:15000,maxBuffer:8<<20});
  }
  function command(...args) {return JSON.parse(run(cli,args));}
  function child(exe,args) {
    const proc = spawn(exe,args,{env,windowsHide:true});
    children.add(proc);
    proc.on('exit',()=>children.delete(proc));
    return proc;
  }
  t.after(async()=>{
    for (const proc of children) proc.kill();
    if (existsSync(endpoint)) {
      const v1 = legacy && JSON.parse(readFileSync(endpoint)).protocol === 1;
      command('stop',v1 ? '--legacy' : '--force');
    }
    rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});
  });
  return {root,app,cli,home,env,endpoint,run,command,child};
}

export async function until(get,ms=5000) {
  const end = performance.now()+ms;
  while (performance.now()<end) {
    const v=await get();
    if (v) return v;
    await delay(15);
  }
  assert.fail('Timed out waiting for daemon state');
}

export function mcp(box,exe=box.cli) {
  const proc=box.child(exe,['mcp']);
  const pending=new Map();
  let id=0;
  const notifications=[];
  createInterface({input:proc.stdout}).on('line',line=>{
    const frame=JSON.parse(line);
    if (!('id' in frame)) {notifications.push(frame);return;}
    assert(pending.has(frame.id),line);
    pending.get(frame.id)(frame);
    pending.delete(frame.id);
  });
  const send=v=>proc.stdin.write(JSON.stringify({jsonrpc:'2.0',...v})+'\n');
  function request(method,params={}) {
    const requestId=++id;
    const result=new Promise(resolve=>pending.set(requestId,resolve));
    send({id:requestId,method,params});
    return {id:requestId,result};
  }
  async function call(method,params) {return request(method,params).result;}
  const tool=async(name,args={})=> {
    const frame=await call('tools/call',{name,arguments:args});
    assert(!frame.error,JSON.stringify(frame.error));
    return frame.result;
  };
  const close=async()=>{
    const exit=once(proc,'exit');
    proc.stdin.end();
    assert.equal((await exit)[0],0);
  };
  const init=async(name='Codex')=>(await call('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name,version:'1'}})).result;
  return {proc,request,call,send,init,tool,close,notifications};
}

export async function channel(endpoint,hello={}) {
  const ep=JSON.parse(readFileSync(endpoint));
  const socket=connect(ep.port,'127.0.0.1');
  await once(socket,'connect');
  socket.setNoDelay(true);
  const iter=createInterface({input:socket})[Symbol.asyncIterator]();
  const send=obj=>socket.write(JSON.stringify(obj)+'\n');
  const read=async()=>JSON.parse((await iter.next()).value);
  send({protocol:2,secret:ep.secret,version,role:'gui',mode:'rpc',client_info:{name:'desktop',pid:process.pid},...hello});
  const welcome=await read();
  const call=async(req_id,op,args={})=>{send({req_id,op,args});return read();};
  return {socket,send,read,welcome,call};
}
