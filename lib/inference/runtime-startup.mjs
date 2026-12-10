// Optional user-owned runtime launcher for the generic System One protocol.
// Model unloading/reloading is handled natively by the configured runtime.
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createConnection, createServer } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';

export class RuntimeStartError extends Error {
  constructor(kind) { super(`local runtime: ${kind}`); this.name = 'RuntimeStartError'; this.kind = kind; }
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const pathDefault = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'sudus', 'runtimes.json');
const lockDefault = () => join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sudus', 'launch-locks');
const sameUrl = (x,y) => x === y;
const validName = m => typeof m === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(m) && !m.includes('://');
const validUrl = endpoint => {
  try { const u=new URL(endpoint);return u.protocol==='http:' && ['127.0.0.1','[::1]'].includes(u.hostname) &&
    u.pathname==='/v1/systemone' && !u.search && !u.hash && !u.password && !u.username; } catch { return false; }
};
const isRouter = item => item.mode === 'router';
const isGateway = item => item.mode === 'gateway';
const hasInventory = item => isRouter(item) || isGateway(item);
const validEntry = item => item && validUrl(item.endpoint) &&
  Number.isInteger(item.startup_timeout_ms) && item.startup_timeout_ms>=100 && item.startup_timeout_ms<=300000 &&
  (isGateway(item)
    ? item.model === undefined && item.executable === undefined && item.args === undefined
    : (isRouter(item) ? item.model === undefined : (item.mode === undefined || item.mode === 'direct') && validName(item.model)) &&
      typeof item.executable==='string' && isAbsolute(item.executable) && !item.executable.includes('\0') &&
      Array.isArray(item.args) && item.args.length<=64 && item.args.every(arg=>typeof arg==='string' && arg.length<4096 && !arg.includes('\0')));

async function configuration(path) {
  let info;
  try { info=await stat(path); } catch(e) { if(e.code==='ENOENT')return null; throw new RuntimeStartError('config'); }
  if(!info.isFile() || info.size>65536 || (info.mode & 0o022)) throw new RuntimeStartError('config');
  let data;
  try{data=JSON.parse(await readFile(path,'utf8'))}catch{throw new RuntimeStartError('config')}
  if(data?.version!==1 || !Array.isArray(data.runtimes) || data.runtimes.length>32 || data.runtimes.some(x=>!validEntry(x))) throw new RuntimeStartError('config');
  const seen=new Set();
  for(const runtime of data.runtimes){
    if(seen.has(runtime.endpoint))throw new RuntimeStartError('config');
    seen.add(runtime.endpoint);
  }
  return data.runtimes;
}

async function probe(endpoint,model,fetchImpl) {
  const origin=new URL(endpoint).origin;
  let health;
  try{health=await fetchImpl(`${origin}/health`,{redirect:'error',signal:AbortSignal.timeout(1800)});}catch{return 'offline'}
  if(health.status!==200)return 'loading';
  try{
    const models=await fetchImpl(`${origin}/v1/models`,{redirect:'error',signal:AbortSignal.timeout(1800)});
    if(models.status!==200)return 'loading';
    const data=await models.json();
    if (!Array.isArray(data?.data)) return 'loading';
    return model === null || data.data.some(x => x?.id === model) ? 'ready' : 'model_mismatch';
  }catch{return 'loading'}
}

// A failed HTTP probe does not establish that the port is free. On WSL,
// unused loopback ports can time out instead of refusing a connection.
export async function portFree(endpoint, connect = createConnection) {
  const url = new URL(endpoint);
  const address = {host:url.hostname.replace(/^\[|\]$/g,''), port:Number(url.port || 80)};
  const connected = await new Promise(resolve => {
    const socket = connect(address);
    const finish = value => { socket.destroy(); resolve(value); };
    socket.once('connect',()=>finish(false));
    socket.once('error',error=>finish(error.code==='ECONNREFUSED'));
    socket.setTimeout(300,()=>finish(null));
  });
  if (connected !== null) return connected;
  return new Promise(resolve => {
    const server = createServer(socket=>socket.destroy());
    server.once('error',()=>resolve(false));
    server.listen({...address,exclusive:true},()=>server.close(error=>resolve(!error)));
  });
}

async function ensureService({ runtime, endpoint, model, lockDir, fetchImpl, spawnImpl, portFreeImpl, pollMs, deadline }) {
  const status=await probe(endpoint,model,fetchImpl);
  if(status==='ready')return true;
  if(status==='model_mismatch')throw new RuntimeStartError('model_mismatch');
  await mkdir(lockDir,{recursive:true,mode:0o700});
  const lock=join(lockDir,createHash('sha256').update(endpoint).digest('hex').slice(0,32)+'.lock');
  const owner='owner-'+process.pid+'-'+randomUUID();
  const stage=lock+'.'+owner;
  await mkdir(stage,{mode:0o700});
  let owned=false;
  try {
    await writeFile(join(stage,owner),'',{mode:0o600,flag:'wx'});
    while(Date.now()<deadline){
      // Publish a fully initialized lock atomically. A nonempty existing lock
      // cannot be replaced. Reap only the unique marker of a confirmed dead owner.
      const markers=await readdir(lock).catch(e=>{
        if(e.code==='ENOENT')return null;
        throw new RuntimeStartError('startup');
      });
      if(markers===null || (markers.length===0 &&
          Date.now()-(await stat(lock).catch(()=>({mtimeMs:0}))).mtimeMs>runtime.startup_timeout_ms+10000)){
        try{await rename(stage,lock);owned=true;break;}
        catch(e){if(!['EEXIST','ENOTEMPTY','ENOENT','EPERM'].includes(e.code))throw new RuntimeStartError('startup');}
      }else if(markers.length===1){
        const match=/^owner-([1-9][0-9]*)-[0-9a-f-]{36}$/.exec(markers[0]);
        if(match){
          let dead=false;
          try{process.kill(Number(match[1]),0);}catch(e){dead=e.code==='ESRCH';}
          if(dead){
            await unlink(join(lock,markers[0])).catch(e=>{if(e.code!=='ENOENT')throw e;});
            await rmdir(lock).catch(e=>{if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code))throw e;});
          }
        }
      }
      const current=await probe(endpoint,model,fetchImpl);
      if(current==='ready')return true;
      if(current==='model_mismatch')throw new RuntimeStartError('model_mismatch');
      await delay(pollMs);
    }
    if(!owned)throw new RuntimeStartError('startup_timeout');
    // Recheck after acquiring the cross-process lock; another caller may already have launched it.
    const current=await probe(endpoint,model,fetchImpl);
    if(current==='ready')return true;
    if(current==='model_mismatch')throw new RuntimeStartError('model_mismatch');
    if(current==='offline' && await portFreeImpl(endpoint)){
      await mkdir(dirname(lockDir),{recursive:true,mode:0o700});
      const logFile=join(dirname(lockDir),'runtime.log');
      const log=openSync(logFile,'a',0o600);
      let child;
      try{child=spawnImpl(runtime.executable,runtime.args,{shell:false,detached:true,
        stdio:['ignore',log,log],windowsHide:true,
        env:Object.fromEntries(['PATH','HOME','USER','LD_LIBRARY_PATH','CUDA_VISIBLE_DEVICES','HF_HOME','HF_HUB_CACHE','XDG_CACHE_HOME','LLAMA_CACHE']
          .filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]))});}
      catch{throw new RuntimeStartError('startup')}
      finally{closeSync(log)}
      let failed=false;
      child.on('error',()=>{failed=true});child.on('exit',()=>{failed=true});
      child.unref();
      while(Date.now()<deadline){
        if(failed)throw new RuntimeStartError('startup');
        const state=await probe(endpoint,model,fetchImpl);
        if(state==='ready')return true;
        if(state==='model_mismatch')throw new RuntimeStartError('model_mismatch');
        await delay(pollMs);
      }
    }else{
      // A service is loading on the target port. Never start a competing server.
      while(Date.now()<deadline){
        const state=await probe(endpoint,model,fetchImpl);
        if(state==='ready')return true;
        if(state==='model_mismatch')throw new RuntimeStartError('model_mismatch');
        await delay(pollMs);
      }
    }
    throw new RuntimeStartError('startup_timeout');
  }finally{
    if(owned){
      await unlink(join(lock,owner)).catch(e=>{if(e.code!=='ENOENT')throw e;});
      await rmdir(lock).catch(e=>{if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code))throw e;});
    }else await rm(stage,{recursive:true,force:true});
  }
}

const routerStates = new Set(['unloaded', 'loading', 'loaded', 'sleeping']);
const hasDecisionCapability = card => validName(card?.id) &&
  Array.isArray(card?.architecture?.output_modalities) && card.architecture.output_modalities.includes('decisions');
const available = card => card?.status === undefined ||
  (routerStates.has(card.status?.value) && card.status?.failed !== true);

async function inventory(endpoint, fetchImpl, timeoutMs = 1800) {
  try {
    const response = await fetchImpl(`${new URL(endpoint).origin}/v1/models`, {
      redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) throw new Error('inventory');
    const data = await response.json();
    if (!Array.isArray(data?.data)) throw new Error('inventory');
    return data.data;
  } catch { throw new RuntimeStartError('model_inventory'); }
}

async function routerModel({ endpoint, model, fetchImpl, pollMs, deadline }) {
  let data;
  while (Date.now() < deadline) {
    try {
      data = await inventory(endpoint, fetchImpl, Math.max(1, Math.min(1800, deadline - Date.now())));
      break;
    } catch (error) {
      if (error.kind !== 'model_inventory') throw error;
      await delay(Math.max(0, Math.min(pollMs, deadline - Date.now())));
    }
  }
  if (!data) throw new RuntimeStartError('startup_timeout');
  const cards = data.filter(card => card?.id === model);
  if (cards.length !== 1) throw new RuntimeStartError('model_mismatch');
  const card = cards[0];
  if (!hasDecisionCapability(card)) throw new RuntimeStartError('model_incompatible');
  if (!available(card) || !routerStates.has(card.status?.value)) throw new RuntimeStartError('model_unavailable');
  return card.status.value;
}

async function prepareRouterModel(options) {
  const { endpoint, model, fetchImpl, pollMs, deadline } = options;
  let state = await routerModel(options);
  if (state === 'unloaded' || (options.refresh && state !== 'loading')) {
    const response = await fetchImpl(`${new URL(endpoint).origin}/models/load`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }), redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    }).catch(() => null);
    if (options.refresh && ![200, 202].includes(response?.status)) throw new RuntimeStartError('model_load');
    state = await routerModel(options);
    // Another caller may have started the same model between inventory and load.
    if (![200, 202].includes(response?.status) && state === 'unloaded') throw new RuntimeStartError('model_load');
  }
  while (Date.now() < deadline) {
    if (state === 'loaded' || state === 'sleeping') return true;
    await delay(pollMs);
    state = await routerModel(options);
  }
  throw new RuntimeStartError('startup_timeout');
}

export async function ensureRuntime({ model, endpoint, registryPath=pathDefault(), lockDir=lockDefault(),
  fetchImpl=globalThis.fetch, spawnImpl=spawn, portFreeImpl=portFree, pollMs=250 }={}) {
  if (!validName(model) || !validUrl(endpoint)) throw new RuntimeStartError('config');
  const configured = await configuration(registryPath);
  const runtime = configured?.find(item => sameUrl(item.endpoint, endpoint) && (hasInventory(item) || item.model === model));
  if (!runtime) return false;
  const deadline = Date.now() + runtime.startup_timeout_ms;
  if (isGateway(runtime)) return prepareRouterModel({ endpoint, model, fetchImpl, pollMs, deadline, refresh: true });
  const router = isRouter(runtime);
  await ensureService({ runtime, endpoint, model: router ? null : model, lockDir, fetchImpl, spawnImpl, portFreeImpl, pollMs, deadline });
  return router ? prepareRouterModel({ endpoint, model, fetchImpl, pollMs, deadline }) : true;
}

export async function discoverModels({ endpoint, registryPath=pathDefault(), lockDir=lockDefault(),
  fetchImpl=globalThis.fetch, spawnImpl=spawn, portFreeImpl=portFree, pollMs=250 }={}) {
  if (endpoint !== undefined && !validUrl(endpoint)) throw new RuntimeStartError('config');
  const configured = await configuration(registryPath) ?? [];
  const endpoints = endpoint === undefined ? configured.filter(hasInventory).map(item => item.endpoint) : [endpoint];
  const models = [];
  for (const target of endpoints) {
    const runtime = configured.find(item => isRouter(item) && item.endpoint === target);
    if (runtime) {
      await ensureService({ runtime, endpoint: target, model: null, lockDir, fetchImpl, spawnImpl, portFreeImpl, pollMs,
        deadline: Date.now() + runtime.startup_timeout_ms });
    }
    const cards = await inventory(target, fetchImpl);
    for (const card of cards.filter(card => hasDecisionCapability(card) && available(card))) {
      models.push({ endpoint: target, model: card.id, status: card.status?.value ?? 'available' });
    }
  }
  return models;
}
