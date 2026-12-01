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
const options=(fixture,service)=>({...fixture,model:'clef-flash',endpoint,fetchImpl:service.fetchImpl,spawnImpl:service.spawnImpl,pollMs:15});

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
