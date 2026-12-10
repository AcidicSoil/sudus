import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { ensureRuntime, RuntimeStartError } from '../../lib/inference/runtime-startup.mjs';

const endpoint='http://127.0.0.1:18889/v1/systemone';
const entry={model:'clef-flash',endpoint,executable:'/usr/bin/llama-server',args:['--alias','clef-flash','--sleep-idle-seconds','900'],startup_timeout_ms:3000};
const response=(status,body)=>({status,json:async()=>body});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function fixture(callback,edit={}) {
 const dir=await mkdtemp(join(tmpdir(),'sudus-runtime-test-'));
 const registryPath=join(dir,'runtimes.json');
 await writeFile(registryPath,JSON.stringify({version:1,runtimes:[{...entry,...edit}]}));
 try{return await callback({registryPath,lockDir:join(dir,'locks')})}finally{await rm(dir,{recursive:true,force:true})}
}
function mockService({online=false,model='clef-flash',stuck=false}={}) {
 let active=online,spawned=[];
 const fetchImpl=async(url)=>{
  if(!active)throw Error('offline');
  if(stuck)return response(503,{error:'loading'});
  const route=new URL(url).pathname;
  if(route==='/health')return response(200,{status:'ok'});
  if(route==='/v1/models')return response(200,{data:[{id:model}]});
  throw Error(`unexpected ${route}`);
 };
 const spawnImpl=(file,args,opts)=>{
  spawned.push({file,args,opts});active=true;
  const child=new EventEmitter();child.unref=()=>{};queueMicrotask(()=>child.emit('spawn'));return child;
 };
 return {fetchImpl,spawnImpl,spawned};
}
const options=(fixture,service)=>({...fixture,model:'clef-flash',endpoint,fetchImpl:service.fetchImpl,spawnImpl:service.spawnImpl,portFreeImpl:async()=>true,pollMs:15});

test('unknown model or missing registry does not start anything',async()=>fixture(async fx=>{
 const svc=mockService();
 assert.equal(await ensureRuntime({...options(fx,svc),model:'other-model'}),false);
 assert.equal(await ensureRuntime({...options(fx,svc),registryPath:join(fx.lockDir,'missing')}),false);
 assert.equal(svc.spawned.length,0);
}));

test('healthy server is reused, but mismatched model fails before any launch',async()=>fixture(async fx=>{
 const svc=mockService({online:true});
 assert.equal(await ensureRuntime(options(fx,svc)),true);
 assert.equal(svc.spawned.length,0);
 const wrong=mockService({online:true,model:'wrong'});
 await assert.rejects(ensureRuntime(options(fx,wrong)),e=>e instanceof RuntimeStartError&&e.kind==='model_mismatch');
 assert.equal(wrong.spawned.length,0);
}));

test('starts exactly registered process without shell and verifies model readiness',async()=>fixture(async fx=>{
 const svc=mockService();
 assert.equal(await ensureRuntime(options(fx,svc)),true);
 assert.equal(svc.spawned.length,1);
 assert.equal(svc.spawned[0].file,entry.executable);
 assert.deepEqual(svc.spawned[0].args,entry.args);
 assert.equal(svc.spawned[0].opts.shell,false);
 assert.equal(svc.spawned[0].opts.detached,true);
}));

test('concurrent requests only launch the process once',async()=>fixture(async fx=>{
 const svc=mockService();
 await Promise.all([ensureRuntime(options(fx,svc)),ensureRuntime(options(fx,svc))]);
 assert.equal(svc.spawned.length,1);
}));

test('rejects unsafe or malformed runtime definitions',async()=>fixture(async fx=>{
 const svc=mockService();
 await assert.rejects(ensureRuntime(options(fx,svc)),e=>e instanceof RuntimeStartError&&e.kind==='config');
 assert.equal(svc.spawned.length,0);
},{executable:'sh'}));

test('existing busy port remains untouched; startup timeout fails closed',async()=>fixture(async fx=>{
 const svc=mockService({online:true,stuck:true});
 await assert.rejects(ensureRuntime(options(fx,svc)),e=>e instanceof RuntimeStartError&&e.kind==='startup_timeout');
 assert.equal(svc.spawned.length,0);
},{startup_timeout_ms:300}));

const modelCard = (id, status = 'unloaded', modality = 'decisions') => ({
  id, architecture: { output_modalities: [modality] }, status: { value: status },
});

function routerService() {
  let online = false;
  let cards = [modelCard('future-score-model'), modelCard('chat-model', 'unloaded', 'text')];
  const calls = [], spawned = [];
  const fetchImpl = async (url, init = {}) => {
    if (!online) throw Error('offline');
    const path = new URL(url).pathname;
    calls.push([path, init.method ?? 'GET', init.body]);
    if (path === '/health') return response(200, { status: 'ok' });
    if (path === '/v1/models') return response(200, { data: cards });
    if (path === '/models/load') {
      const { model } = JSON.parse(init.body);
      cards = cards.map(card => card.id === model ? modelCard(model, 'loaded') : card);
      return response(200, { success: true });
    }
    throw Error('unexpected route');
  };
  const spawnImpl = (file, args) => {
    online = true; spawned.push({ file, args });
    const child = new EventEmitter(); child.unref = () => {};
    return child;
  };
  return { fetchImpl, spawnImpl, calls, spawned };
}

const routerEntry = { mode: 'router', model: undefined, args: ['--models-dir', '/local/models'] };

test('router registry starts without a pinned model and loads only the explicitly selected decision model', async () => fixture(async fx => {
  const svc = routerService();
  const opts = { ...options(fx, svc), model: 'future-score-model' };
  assert.equal(await ensureRuntime(opts), true);
  assert.equal(await ensureRuntime(opts), true);
  assert.equal(svc.spawned.length, 1);
  assert.deepEqual(svc.calls.filter(call => call[0] === '/models/load'), [
    ['/models/load', 'POST', JSON.stringify({ model: 'future-score-model' })],
  ]);
  await assert.rejects(ensureRuntime({ ...opts, model: 'chat-model' }), e => e.kind === 'model_incompatible');
  await assert.rejects(ensureRuntime({ ...opts, model: 'missing-model' }), e => e.kind === 'model_mismatch');
  assert.equal(svc.calls.filter(call => call[0] === '/models/load').length, 1);
}, routerEntry));

test('discovery starts a configured router without loading weights and filters native decision capabilities', async () => fixture(async fx => {
  const svc = routerService();
  const { discoverModels } = await import('../../lib/inference/runtime-startup.mjs');
  assert.deepEqual(await discoverModels({ ...options(fx, svc), endpoint }), [
    { endpoint, model: 'future-score-model', status: 'unloaded' },
  ]);
  assert.equal(svc.spawned.length, 1);
  assert.equal(svc.calls.some(call => call[1] === 'POST'), false);
}, routerEntry));

test('external gateway discovery and preparation reuse its profiles without launching a process', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { discoverModels } = await import('../../lib/inference/runtime-startup.mjs');
  const calls = [];
  let state = 'unloaded';
  const server = createServer((req, res) => {
    calls.push([req.method, req.url]);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/models/load') {
      state = 'loaded';
      res.writeHead(202);
      res.end('{}');
    } else {
      res.end(JSON.stringify({ data: [modelCard('droid/kev', state)] }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const target = 'http://127.0.0.1:' + server.address().port + '/v1/systemone';
  const dir = await mkdtemp(join(tmpdir(), 'sudus-gateway-'));
  const registryPath = join(dir, 'runtimes.json');
  try {
    await writeFile(registryPath, JSON.stringify({ version: 1, runtimes: [
      { mode: 'gateway', endpoint: target, startup_timeout_ms: 2000 },
    ] }));
    const opts = { registryPath, endpoint: target, model: 'droid/kev',
      spawnImpl: () => assert.fail('gateway must own the runtime'), pollMs: 10 };
    assert.deepEqual(await discoverModels({ registryPath }), [
      { endpoint: target, model: 'droid/kev', status: 'unloaded' },
    ]);
    assert.deepEqual(calls, [['GET', '/v1/models']]);
    assert.equal(await ensureRuntime(opts), true);
    // The gateway may retain a loaded status after the backend idles out.
    // Re-prepare through the owner rather than trusting that stale status.
    assert.equal(await ensureRuntime(opts), true);
    assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
    await assert.rejects(ensureRuntime({ ...opts, model: 'droid/missing' }), e => e.kind === 'model_mismatch');
    assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('models CLI discovers a running loopback inventory without a project or starting models', async () => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'sudus-model-cli-'));
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.method, req.url]);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [
      modelCard('future-model'), modelCard('text-model', 'unloaded', 'text'),
      modelCard('partial-model', 'incomplete'), { ...modelCard('failed-model'), status: { value: 'unloaded', failed: true } },
    ] }));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/systemone';
    const cli = fileURLToPath(new URL('../../bin/sudus.mjs', import.meta.url));
    const env = { ...process.env, XDG_CONFIG_HOME: dir };
    const run = (...args) => promisify(execFile)(process.execPath, [cli, 'models', ...args], { cwd: dir, env });
    const result = await run('--endpoint', endpoint);
    assert.deepEqual(JSON.parse(result.stdout), [{ endpoint, model: 'future-model', status: 'unloaded' }]);
    assert.deepEqual(calls, [['GET', '/v1/models']]);
    await assert.rejects(run('--endpoint'), e => e.code === 1);
    await assert.rejects(run('--endpoint', 'http://external.invalid/v1/systemone'), e => e.code === 1);
    assert.equal(calls.length, 1);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('router tolerates a transient inventory timeout during model startup', async () => fixture(async fx => {
  const svc = routerService();
  let interrupted = false;
  const fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/v1/models' && !interrupted &&
        svc.calls.some(call => call[0] === '/models/load')) {
      interrupted = true;
      throw new Error('inventory temporarily busy');
    }
    return svc.fetchImpl(url, init);
  };
  assert.equal(await ensureRuntime({ ...options(fx, svc), model: 'future-score-model', fetchImpl }), true);
  assert.equal(interrupted, true);
  assert.equal(svc.calls.filter(call => call[0] === '/models/load').length, 1);
}, routerEntry));

test('an occupied TCP port with broken HTTP never starts a competing runtime', async () => {
  const { createServer } = await import('node:net');
  const { once } = await import('node:events');
  const server = createServer(socket => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const target = 'http://127.0.0.1:' + server.address().port + '/v1/systemone';
  try {
    await fixture(async fx => {
      let launches = 0;
      await assert.rejects(ensureRuntime({ ...fx, model: entry.model, endpoint: target,
        spawnImpl: () => { launches++; throw Error('should not launch'); }, pollMs: 20 }),
        e => e instanceof RuntimeStartError && e.kind === 'startup_timeout');
      assert.equal(launches, 0);
    }, { endpoint: target, startup_timeout_ms: 300 });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('timed-out loopback connection permits launch only when the port can be bound', async () => {
  const { createServer } = await import('node:net');
  const { once } = await import('node:events');
  const { portFree } = await import('../../lib/inference/runtime-startup.mjs');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const target = 'http://127.0.0.1:' + server.address().port + '/v1/systemone';
  const timedOutConnection = () => {
    const socket = new EventEmitter();
    socket.destroy = () => {};
    socket.setTimeout = (_ms, callback) => queueMicrotask(callback);
    return socket;
  };
  try {
    assert.equal(await portFree(target, timedOutConnection), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  assert.equal(await portFree(target, timedOutConnection), true);
});

test('real independent callers launch once and restart after the owned service dies', async () => {
  const { createServer } = await import('node:net');
  const { once } = await import('node:events');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { readFile } = await import('node:fs/promises');
  const portCheck = createServer();
  portCheck.listen(0, '127.0.0.1');
  await once(portCheck, 'listening');
  const port = portCheck.address().port;
  await new Promise(resolve => portCheck.close(resolve));
  const dir = await mkdtemp(join(tmpdir(), 'sudus-runtime-process-'));
  const registryPath = join(dir, 'runtimes.json'), lockDir = join(dir, 'locks');
  const serviceFile = join(dir, 'service.mjs'), pidFile = join(dir, 'pids');
  const target = 'http://127.0.0.1:' + port + '/v1/systemone';
  const run = promisify(execFile);
  const moduleUrl = new URL('../../lib/inference/runtime-startup.mjs', import.meta.url).href;
  const invoke = () => run(process.execPath, ['--input-type=module', '-e',
    'import {ensureRuntime} from ' + JSON.stringify(moduleUrl) + '; await ensureRuntime(' +
    JSON.stringify({ model: 'test-model', endpoint: target, registryPath, lockDir, pollMs: 25 }) + ');'],
    { timeout: 10000 });
  const pids = async () => (await readFile(pidFile, 'utf8').catch(() => '')).trim().split(/\s+/).filter(Boolean).map(Number);
  try {
    await writeFile(serviceFile, `import {createServer} from 'node:http';
      import {appendFileSync} from 'node:fs';
      appendFileSync(${JSON.stringify(pidFile)}, process.pid+'\\n');
      setTimeout(()=>createServer((req,res)=>{res.setHeader('Content-Type','application/json');
        res.end(JSON.stringify(req.url==='/health'?{status:'ok'}:{data:[{id:'test-model'}]}));
      }).listen(${port},'127.0.0.1'),250);`);
    await writeFile(registryPath, JSON.stringify({ version:1, runtimes:[{
      model:'test-model',endpoint:target,executable:process.execPath,args:[serviceFile],startup_timeout_ms:5000 }]}));
    await Promise.all([invoke(), invoke(), invoke()]);
    const first = await pids();
    assert.equal(first.length, 1);
    process.kill(first[0], 'SIGTERM');
    for(let i=0;i<100;i++){
      try { await fetch(new URL('/health', target),{signal:AbortSignal.timeout(50)}); }
      catch { break; }
      await delay(20);
    }
    await invoke();
    assert.equal((await pids()).length,2);
  } finally {
    for(const pid of await pids()) { try { process.kill(pid,'SIGTERM'); } catch {} }
    await rm(dir,{recursive:true,force:true});
  }
});

test('a live launch owner cannot be displaced merely because its lock is old', async()=>fixture(async fx=>{
  const {mkdir,utimes} = await import('node:fs/promises');
  const {createHash} = await import('node:crypto');
  const lock=join(fx.lockDir,createHash('sha256').update(endpoint).digest('hex').slice(0,32)+'.lock');
  await mkdir(lock,{recursive:true});
  await writeFile(join(lock,'owner-'+process.pid+'-00000000-0000-4000-8000-000000000000'),'');
  const old = new Date(Date.now()-60000);
  await utimes(lock,old,old);
  const svc=mockService();
  await assert.rejects(ensureRuntime(options(fx,svc)),e=>e.kind==='startup_timeout');
  assert.equal(svc.spawned.length,0);
},{startup_timeout_ms:300}));

test('a dead launch owner is recovered without waiting for its lock to age', async()=>fixture(async fx=>{
  const {mkdir} = await import('node:fs/promises');
  const {createHash} = await import('node:crypto');
  const {spawn} = await import('node:child_process');
  const {once} = await import('node:events');
  const child=spawn(process.execPath,['-e','']);
  await once(child,'exit');
  const lock=join(fx.lockDir,createHash('sha256').update(endpoint).digest('hex').slice(0,32)+'.lock');
  await mkdir(lock,{recursive:true});
  await writeFile(join(lock,'owner-'+child.pid+'-00000000-0000-4000-8000-000000000000'),'');
  const svc=mockService();
  assert.equal(await ensureRuntime(options(fx,svc)),true);
  assert.equal(svc.spawned.length,1);
},{startup_timeout_ms:500}));
