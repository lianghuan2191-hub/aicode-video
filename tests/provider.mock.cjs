const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const runtimePath = path.join(rootDir, 'dist', 'main.js');

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-media-mock-'));
  const calls = [];
  const polls = Object.create(null);
  const imageCallKeys = [];
  let doubaoVideoBody = null;
  let senseEditBody = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let json = {};
      try { json = body ? JSON.parse(body) : {}; } catch (_) {}
      calls.push({ method: req.method, url: req.url, body: json, auth: req.headers.authorization || '' });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/models' || req.url === '/api/v3/models' || req.url === '/temporary/models') {
        if (req.headers.authorization === 'Bearer bad-key') { res.statusCode = 401; res.end(JSON.stringify({ error: { message: 'bad key' } })); return; }
        res.end(JSON.stringify({ data: [{ id: 'mock-image-alpha' }, { id: 'mock-beta', capabilities: ['video'] }, { id: 'mock-generic' }] }));
        return;
      }
      if (req.url === '/v1/images/edits') {
        senseEditBody = json;
        res.end(JSON.stringify({ data: [{ url: 'https://assets.example.test/sense-edit.png' }] }));
        return;
      }
      if (req.url === '/v1/images/generations') {
        if (json.prompt === 'mock image') imageCallKeys.push(req.headers.authorization || '');
        if (req.headers.authorization === 'Bearer bad-key') {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: { message: 'bad key' } }));
          return;
        }
        const imageUrl = json.prompt === 'private image probe' ? 'http://127.0.0.1/private.png' : 'https://assets.example.test/mock.png';
        res.end(JSON.stringify({ data: [{ url: imageUrl }] }));
        return;
      }
      if (req.url === '/api/v3/images/generations') {
        res.end(JSON.stringify({ data: [{ url: 'https://assets.example.test/doubao.png' }] }));
        return;
      }
      if (req.url === '/v1/videos') {
        res.end(JSON.stringify({ id: 'agnes-task-1', task_id: 'agnes-task-1', video_id: 'agnes-video-1' }));
        return;
      }
      if (req.url === '/agnesapi?video_id=agnes-video-1&model_name=agnes-video-2.5-flash') {
        polls.agnes = (polls.agnes || 0) + 1;
        res.end(JSON.stringify(polls.agnes > 1 ? { status: 'completed', metadata: { url: 'https://assets.example.test/agnes.mp4' } } : { status: 'in_progress', progress: 0.4 }));
        return;
      }
      if (req.url === '/api/v3/contents/generations/tasks') {
        doubaoVideoBody = json;
        res.end(JSON.stringify({ id: 'doubao-task-1' }));
        return;
      }
      if (req.url === '/api/v3/contents/generations/tasks/doubao-task-1') {
        polls.doubao = (polls.doubao || 0) + 1;
        res.end(JSON.stringify(polls.doubao > 1 ? { status: 'succeeded', content: { video_url: 'https://assets.example.test/doubao.mp4' } } : { status: 'running' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const runtime = spawn(process.execPath, [runtimePath], {
    env: { ...process.env, AICODE_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const secrets = {};
  const secretFaults = { get: false, delete: false };
  runtime.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'host.secrets.get') {
        if (secretFaults.get) runtime.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { message: 'mock vault unavailable' } }) + '\n');
        else runtime.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { value: secrets[msg.params.key] || '' } }) + '\n');
      } else if (msg.method === 'host.secrets.set') {
        if (msg.params.key.length > 63 || !/^[A-Za-z0-9._-]+$/.test(msg.params.key)) {
          runtime.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { message: 'invalid secret key' } }) + '\n');
          continue;
        }
        secrets[msg.params.key] = msg.params.value;
        runtime.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: true }) + '\n');
      } else if (msg.method === 'host.secrets.delete') {
        if (secretFaults.delete) runtime.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { message: 'mock delete failed' } }) + '\n');
        else { delete secrets[msg.params.key]; runtime.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: true }) + '\n'); }
      } else if (pending.has(msg.id)) {
        const item = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? item.reject(new Error(msg.error.message)) : item.resolve(msg.result);
      }
    }
  });
  const invoke = (handler, args = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    runtime.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'ui.invoke', params: { handler, args } }) + '\n');
  });
  try {
    const root = `http://127.0.0.1:${port}`;
    await invoke('ui.saveConfig', { baseUrl: root, outputDir: 'mock-output' });
    await invoke('ui.saveProvider', { provider: 'agnes', baseUrl: root, enabled: true, keyStrategy: 'round-robin' });
    await invoke('ui.saveProvider', { provider: 'sensenova', baseUrl: `${root}/v1`, enabled: true, keyStrategy: 'round-robin' });
    await invoke('ui.saveProvider', { provider: 'doubao', baseUrl: `${root}/api/v3`, enabled: true, keyStrategy: 'round-robin' });
    await invoke('ui.addProviderKey', { provider: 'agnes', key: 'bad-key', label: 'bad' });
    await invoke('ui.addProviderKey', { provider: 'agnes', key: 'good-key', label: 'good' });
    await invoke('ui.addProviderKey', { provider: 'doubao', key: 'doubao-key', label: 'doubao' });
    await invoke('ui.saveProvider', { provider: 'agnes', keyStrategy: 'priority' });
    const priorityStart = calls.length;
    const priorityFailure = await invoke('ui.startImage', { provider: 'agnes', model: 'agnes-image-2.1-flash', prompt: 'priority key test', size: '1024x768', save: false });
    let priorityResult;
    for (let i = 0; i < 30; i += 1) { priorityResult = await invoke('ui.imageStatus', { job_id: priorityFailure.job_id }); if (priorityResult.status === 'failed' || priorityResult.status === 'completed') break; await new Promise(resolve => setTimeout(resolve, 10)); }
    if (priorityResult.status !== 'failed' || calls.slice(priorityStart).some(c => c.auth === 'Bearer good-key')) throw new Error('priority strategy unexpectedly fell through to another key');
    const currentKeys = (await invoke('ui.getConfig')).providers.find(p => p.id === 'agnes').keys;
    const badKey = currentKeys.find(k => k.label === 'bad');
    await invoke('ui.updateProviderKey', { provider: 'agnes', keyId: badKey.id, action: 'clearCooldown' });
    await invoke('ui.saveProvider', { provider: 'agnes', keyStrategy: 'round-robin' });
    const failoverStart = imageCallKeys.length;
    const imageJob = await invoke('ui.startImage', { provider: 'agnes', model: 'agnes-image-2.1-flash', prompt: 'mock image', size: '1024x768', save: false });
    let imageResult;
    for (let i = 0; i < 30; i += 1) {
      imageResult = await invoke('ui.imageStatus', { job_id: imageJob.job_id });
      if (imageResult.status === 'completed' || imageResult.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (imageResult.status !== 'completed' || !imageResult.urls.length) throw new Error('Agnes image failed: ' + JSON.stringify(imageResult));
    const privateJob = await invoke('ui.startImage', { provider: 'agnes', model: 'agnes-image-2.1-flash', prompt: 'private image probe', size: '1024x768', save: true });
    let privateResult;
    for (let i = 0; i < 30; i += 1) { privateResult = await invoke('ui.imageStatus', { job_id: privateJob.job_id }); if (['completed','failed'].includes(privateResult.status)) break; await new Promise(resolve => setTimeout(resolve, 10)); }
    if (privateResult.status !== 'completed' || !(privateResult.warnings || []).some(w => /非公网地址|本机地址/.test(w))) throw new Error('private download URL was not blocked: ' + JSON.stringify(privateResult));
    if (calls.some(c => c.url === '/private.png')) throw new Error('private image URL was fetched');
    const tested = await invoke('ui.testProvider', { provider: 'agnes' });
    if (!tested.ok) throw new Error('provider test failed');
    const fetchedImages = await invoke('ui.fetchProviderModels', { provider: 'sensenova', kind: 'image', baseUrl: `${root}/temporary`, apiKey: 'temporary-sense-key' });
    const fetchedVideos = await invoke('ui.fetchProviderModels', { provider: 'agnes', kind: 'video' });
    if (fetchedImages.models.join(',') !== 'mock-image-alpha' || fetchedImages.total !== 3 || !calls.some(c => c.url === '/temporary/models' && c.auth === 'Bearer temporary-sense-key')) throw new Error('image model fetch/classification failed');
    if (fetchedVideos.models.join(',') !== 'mock-beta' || fetchedVideos.total !== 3) throw new Error('video model fetch/classification failed');
    const configBeforeModelSave = await invoke('ui.getConfig');
    const senseModels = configBeforeModelSave.providers.find(p => p.id === 'sensenova').imageModels;
    const agnesVideoModels = configBeforeModelSave.providers.find(p => p.id === 'agnes').videoModels;
    const savedImageModels = await invoke('ui.saveProvider', { provider: 'sensenova', imageModels: Array.from(new Set(senseModels.concat(fetchedImages.models))) });
    const savedVideoModels = await invoke('ui.saveProvider', { provider: 'agnes', videoModels: Array.from(new Set(agnesVideoModels.concat(fetchedVideos.models))) });
    const syncedConfig = await invoke('ui.getConfig');
    if (!savedImageModels.imageModels.includes('mock-image-alpha') || !savedVideoModels.videoModels.includes('mock-beta') || !syncedConfig.providers.some(p => p.id === 'sensenova' && p.enabled && p.imageModels.includes('mock-image-alpha')) || !syncedConfig.providers.some(p => p.id === 'agnes' && p.enabled && p.videoModels.includes('mock-beta'))) throw new Error('fetched models were not persisted for creation model selectors');
    let unsupportedVideoModelsRejected = false;
    try { await invoke('ui.fetchProviderModels', { provider: 'sensenova', kind: 'video' }); } catch (error) { unsupportedVideoModelsRejected = /不支持视频模型/.test(error.message); }
    if (!unsupportedVideoModelsRejected) throw new Error('unsupported video model fetch was not rejected');
    const temporaryTest = await invoke('ui.testProvider', { provider: 'sensenova', baseUrl: `${root}/temporary`, apiKey: 'temporary-sense-key' });
    if (!temporaryTest.ok || !calls.some(c => c.url === '/temporary/models' && c.auth === 'Bearer temporary-sense-key')) throw new Error('provider test did not use the unsaved key and edited Base URL');
    let savedSense = (await invoke('ui.getConfig')).providers.find(p => p.id === 'sensenova');
    if (savedSense.baseUrl !== `${root}/v1`) throw new Error('connection test changed the saved Base URL');
    if (Object.values(secrets).includes('temporary-sense-key') || JSON.stringify(savedSense).includes('temporary-sense-key')) throw new Error('temporary test key was persisted');
    const addedSense = await invoke('ui.addProviderKey', { provider: 'sensenova', key: 'persisted-sense-key', label: 'main' });
    const senseRecord = addedSense.keys.find(k => k.label === 'main');
    const persistedSecretName = Object.keys(secrets).find(name => secrets[name] === 'persisted-sense-key');
    if (!senseRecord || !senseRecord.configured || !persistedSecretName || !/^[A-Za-z0-9._-]{1,63}$/.test(persistedSecretName)) throw new Error('SenseNova key was not saved with a valid host secret name');
    const savedSenseTest = await invoke('ui.testProvider', { provider: 'sensenova', baseUrl: `${root}/v1` });
    if (!savedSenseTest.ok || !calls.some(c => c.url === '/v1/models' && c.auth === 'Bearer persisted-sense-key')) throw new Error('saved SenseNova key was not used for connection test');
    await invoke('ui.updateProviderKey', { provider: 'sensenova', keyId: senseRecord.id, action: 'toggle', enabled: false });
    let disabledKeyRejected = false;
    try { await invoke('ui.testProvider', { provider: 'sensenova', baseUrl: `${root}/v1` }); } catch (error) { disabledKeyRejected = /API Key|Key/.test(error.message); }
    if (!disabledKeyRejected) throw new Error('disabled SenseNova key was still used');
    await invoke('ui.updateProviderKey', { provider: 'sensenova', keyId: senseRecord.id, action: 'toggle', enabled: true });
    const duplicateStart = Object.keys(secrets).length;
    let duplicateRejected = false;
    try { await invoke('ui.addProviderKey', { provider: 'sensenova', key: 'persisted-sense-key', label: 'duplicate' }); } catch (error) { duplicateRejected = /已添加/.test(error.message); }
    if (!duplicateRejected || Object.keys(secrets).length !== duplicateStart) throw new Error('duplicate key was not rejected');
    secretFaults.delete = true;
    let deleteFailure = false;
    try { await invoke('ui.updateProviderKey', { provider: 'sensenova', keyId: senseRecord.id, action: 'remove' }); } catch (error) { deleteFailure = /删除/.test(error.message) || /mock delete/.test(error.message); }
    secretFaults.delete = false;
    const afterDeleteFailure = (await invoke('ui.getConfig')).providers.find(p => p.id === 'sensenova').keys.find(k => k.id === senseRecord.id);
    if (!deleteFailure || !afterDeleteFailure || !afterDeleteFailure.configured) throw new Error('failed key deletion did not preserve config and secret');
    await invoke('ui.updateProviderKey', { provider: 'sensenova', keyId: senseRecord.id, action: 'remove' });
    const afterDelete = (await invoke('ui.getConfig')).providers.find(p => p.id === 'sensenova');
    if (afterDelete.keys.some(k => k.id === senseRecord.id) || Object.values(secrets).includes('persisted-sense-key')) throw new Error('key removal left a secret or config record');
    await invoke('ui.addProviderKey', { provider: 'sensenova', key: 'read-failure-key', label: 'read-failure' });
    secretFaults.get = true;
    let readFailure = false;
    try { await invoke('ui.testProvider', { provider: 'sensenova' }); } catch (error) { readFailure = /密钥库读取失败/.test(error.message); }
    secretFaults.get = false;
    if (!readFailure) throw new Error('secret read failure was hidden as missing key');
    const senseJob = await invoke('ui.startImage', { provider: 'sensenova', model: 'sensenova-u1.5-lite', prompt: 'mock sense image', size: '1024x1024', save: false });
    let senseResult;
    for (let i = 0; i < 30; i += 1) {
      senseResult = await invoke('ui.imageStatus', { job_id: senseJob.job_id });
      if (senseResult.status === 'completed' || senseResult.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (senseResult.status !== 'completed') throw new Error('SenseNova image failed: ' + JSON.stringify(senseResult));
    const senseEdit = await invoke('ui.startImage', { provider: 'sensenova', model: 'sensenova-u1.5-lite', prompt: 'edit reference', image_urls: ['https://assets.example.test/source.png'], save: false });
    let senseEditResult;
    for (let i = 0; i < 30; i += 1) { senseEditResult = await invoke('ui.imageStatus', { job_id: senseEdit.job_id }); if (['completed','failed'].includes(senseEditResult.status)) break; await new Promise(resolve => setTimeout(resolve, 10)); }
    if (senseEditResult.status !== 'completed' || !senseEditBody || !Array.isArray(senseEditBody.images) || senseEditBody.images[0].image_url !== 'https://assets.example.test/source.png') throw new Error('SenseNova edit request format failed');
    const dbImageJob = await invoke('ui.startImage', { provider: 'doubao', model: 'doubao-seedream-5-5-261028', prompt: 'mock doubao image', size: '1K', save: false });
    let dbImageResult;
    for (let i = 0; i < 30; i += 1) {
      dbImageResult = await invoke('ui.imageStatus', { job_id: dbImageJob.job_id });
      if (dbImageResult.status === 'completed' || dbImageResult.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (dbImageResult.status !== 'completed') throw new Error('Doubao image failed: ' + JSON.stringify(dbImageResult));
    const agnesTask = await invoke('ui.startVideo', { provider: 'agnes', model: 'agnes-video-2.5-flash', mode: 'text', prompt: 'mock Agnes video', seconds: '5', size: '720P', save: false });
    const agnesPending = await invoke('ui.videoStatus', { task_id: agnesTask.task_id, wait_seconds: 0, save: false });
    const agnesDone = await invoke('ui.videoStatus', { task_id: agnesTask.task_id, wait_seconds: 0, save: false });
    if (agnesPending.status !== 'in_progress' || agnesDone.status !== 'completed' || !agnesDone.video_url) throw new Error('Agnes video failed: ' + JSON.stringify([agnesPending, agnesDone]));
    const dbTask = await invoke('ui.startVideo', { provider: 'doubao', model: 'doubao-seedance-2-5-260628', mode: 'keyframe', prompt: 'mock Doubao video', first_frame: 'https://assets.example.test/first.png', last_frame: 'https://assets.example.test/last.png', seconds: 5, size: '720p', save: false });
    const dbPending = await invoke('ui.videoStatus', { task_id: dbTask.task_id, wait_seconds: 0, save: false });
    const dbDone = await invoke('ui.videoStatus', { task_id: dbTask.task_id, wait_seconds: 0, save: false });
    if (dbPending.status !== 'in_progress' || dbDone.status !== 'completed' || !dbDone.video_url) throw new Error('Doubao video failed: ' + JSON.stringify([dbPending, dbDone]));
    if (!doubaoVideoBody || !Array.isArray(doubaoVideoBody.content) || !doubaoVideoBody.content.some(item => item.role === 'first_frame') || !doubaoVideoBody.content.some(item => item.role === 'last_frame')) throw new Error('Doubao first/last frame roles missing');
    const observedFailover = imageCallKeys.slice(failoverStart);
    if (observedFailover[0] !== 'Bearer bad-key' || observedFailover[observedFailover.length - 1] !== 'Bearer good-key') throw new Error('Key rotation order/failover mismatch: ' + observedFailover.join(','));
    const config = await invoke('ui.getConfig');
    const history = config.history || [];
    if (!config.providers.some(p => p.id === 'doubao' && p.keys.some(k => k.configured))) throw new Error('key status missing');
    if (!calls.some(c => c.url === '/api/v3/images/generations') || !calls.some(c => c.url === '/api/v3/contents/generations/tasks')) throw new Error('Doubao endpoints not called');
    const exposed = JSON.stringify(config) + JSON.stringify(history);
    if (['bad-key', 'good-key', 'sense-key', 'doubao-key'].some(value => exposed.includes(value))) throw new Error('configuration or history exposed a credential');
    if (observedFailover.filter(key => key === 'Bearer bad-key').length < 1 || observedFailover.indexOf('Bearer good-key') < 0) throw new Error('key failover did not try a healthy key after an authentication failure');
    console.log('mock provider test: key storage bridge, failover, Agnes/SenseNova/Doubao image routes, Agnes/Doubao video submit-poll, and history passed');
  } finally {
    runtime.kill();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
