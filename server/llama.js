import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, resolveInternalModel } from './paths.js';
import { loadConfig, saveConfig } from './config.js';
import { resolveModelRef } from './models.js';

const ROOT = APP_ROOT;

let config = loadConfig();
let chatChild = null;
let embedChild = null;
let rerankChild = null;
let chatReady = false;
let embedReady = false;
let rerankReady = false;
let activeBackend = 'cpu';
let activeBuild = '';
let activeModel = null;
let activeMmproj = '';
let shuttingDown = false;
let generation = 0;
let swapLock = Promise.resolve();

let gpuName = '';
let gpuNote = '';
let activeDir = '';
let nvidiaCache = null;
let chatLog = [];
let embedLog = [];
const CPU_DIRS = ['bin-cpu', 'bin'];
const GPU_DIRS = ['bin-cuda', 'bin-vulkan', 'bin-gpu'];
const BUILD_LABEL = { cuda: 'CUDA', vulkan: 'Vulkan', unknown: 'GPU' };
const SERVER_EXE = 'llama-server.exe';

function cpuDir() {
  return CPU_DIRS.find((d) => fs.existsSync(path.join(ROOT, d, SERVER_EXE))) || '';
}

function detectNvidia() {
  if (nvidiaCache !== null) return nvidiaCache;
  const candidates = [];
  if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'));
  if (process.env.ProgramW6432) candidates.push(path.join(process.env.ProgramW6432, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'));
  candidates.push('nvidia-smi');
  for (const exe of candidates) {
    try {
      const r = spawnSync(exe, ['--query-gpu=name', '--format=csv,noheader'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (r.status === 0) {
        const name = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (name) { nvidiaCache = true; gpuName = name; return true; }
      }
    } catch {}
  }
  try {
    const r = spawnSync('powershell.exe',
      ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController).Name -join "|"'],
      { encoding: 'utf8', timeout: 15000, windowsHide: true });
    const name = (r.stdout || '').split('|').map((s) => s.trim()).find((n) => /nvidia/i.test(n)) || '';
    if (name) { nvidiaCache = true; gpuName = name; return true; }
  } catch {}
  nvidiaCache = false;
  return false;
}

function gpuBuilds() {
  const found = [];
  for (const dir of GPU_DIRS) {
    const full = path.join(ROOT, dir);
    if (!fs.existsSync(path.join(full, SERVER_EXE))) continue;
    let kind = 'unknown';
    try {
      if (fs.existsSync(path.join(full, 'ggml-cuda.dll'))) kind = 'cuda';
      else if (fs.existsSync(path.join(full, 'ggml-vulkan.dll'))) kind = 'vulkan';
    } catch {}
    if (kind === 'unknown' && dir === 'bin-cuda') kind = 'cuda';
    if (kind === 'unknown' && dir === 'bin-vulkan') kind = 'vulkan';
    found.push({ dir, kind });
  }
  return found;
}

function cpuPlan(note) {
  return { backend: 'cpu', dir: cpuDir(), note };
}

function gpuPlan(build) {
  return {
    backend: 'gpu',
    build: build.kind,
    dir: build.dir,
    note: `${BUILD_LABEL[build.kind] || 'GPU'} · ${build.dir}`,
  };
}

function pickBackend() {
  const builds = gpuBuilds();
  const cuda = builds.find((b) => b.kind === 'cuda');
  const vulkan = builds.find((b) => b.kind === 'vulkan');
  const setting = config.backend;
  if (setting === 'cpu') return cpuPlan('به‌صورت دستی روی CPU');
  if (!builds.length) return cpuPlan('نسخهٔ GPU نصب نشده است (bin-cuda / bin-vulkan)');
  if (setting === 'cuda') {
    return cuda ? gpuPlan(cuda) : cpuPlan('نسخهٔ CUDA پیدا نشد (پوشهٔ bin-cuda خالی است)');
  }
  if (setting === 'vulkan') {
    return vulkan ? gpuPlan(vulkan) : cpuPlan('نسخهٔ Vulkan پیدا نشد (پوشهٔ bin-vulkan خالی است)');
  }
  const nvidia = detectNvidia();
  if (nvidia && cuda) return gpuPlan(cuda);
  if (nvidia && vulkan) return gpuPlan(vulkan);
  if (setting === 'gpu') return gpuPlan(cuda || vulkan || builds[0]);
  if (nvidia) return gpuPlan(cuda || vulkan || builds[0]);
  return cpuPlan('کارت گرافیک NVIDIA شناسایی نشد؛ برای کارت‌های دیگر موتور Vulkan را انتخاب کنید');
}

function attachChatLog(child) {
  chatLog = [];
  const collect = (buf) => {
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      chatLog.push(t);
      if (chatLog.length > 120) chatLog.shift();
    }
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
}

function parseGpuLoad(lines) {
  let offloaded = null;
  let total = null;
  let all = false;
  for (const line of lines) {
    let m = line.match(/offloaded\s+(\d+)\s*\/\s*(\d+)\s+layers to GPU/i);
    if (m) { offloaded = Number(m[1]); total = Number(m[2]); continue; }
    m = line.match(/offloading\s+(\d+)\s+repeating layers to GPU/i);
    if (m) { const n = Number(m[1]); if (offloaded == null || n > offloaded) offloaded = n; continue; }
    if (/offloading all (repeating )?layers to GPU/i.test(line)) all = true;
  }
  return { offloaded, total, all };
}

function gpuFailReason(lines) {
  const text = lines.join('\n');
  if (/out of memory|failed to allocate|ErrorOutOfDeviceMemory|cudaMalloc|cublas.*alloc|CUBLAS_STATUS_ALLOC_FAILED/i.test(text)) {
    return 'حافظهٔ کارت گرافیک کافی نبود؛ تعداد لایه‌های GPU را کم کنید';
  }
  if (/no usable GPU|No devices found|no Vulkan|Vulkan.*(not found|unavailable)|no CUDA|CUDA driver|failed to initialize|Error loading|while loading shared libraries/i.test(text)) {
    return 'باینری GPU نتوانست کارت گرافیک را بارگذاری کند (درایور یا نسخهٔ CUDA/Vulkan را بررسی کنید)';
  }
  return 'راه‌اندازی GPU ناموفق بود؛ CPU استفاده شد';
}

function logChatTail(n = 8) {
  if (!chatLog.length) return;
  console.error('[llama:log] ' + chatLog.slice(-n).join('\n[llama:log] '));
}

function logEmbedTail(n = 6) {
  if (!embedLog.length) return;
  console.error('[llama:embed:log] ' + embedLog.slice(-n).join('\n[llama:embed:log] '));
}

async function waitHealthy(port, timeoutMs, isCurrent, child) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isCurrent()) throw new Error('superseded');
    if (child && child.exitCode !== null) throw new Error(`model process exited (${child.exitCode})`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('health check timeout');
}

function loadFailureMessage() {
  const projection = chatLog.filter((line) => /mmproj|multimodal/i.test(line)).slice(-2).join(' ').trim();
  const hits = chatLog.filter((line) => /error|failed|unable|out of memory|unsupported|not supported/i.test(line));
  const tail = (projection || hits.slice(-2).join(' ')).trim();
  if (!tail) return 'بارگذاری مدل ناموفق بود؛ لاگ موتور را بررسی کنید';
  const hint = projection
    ? ' پروجکشن تصویری با این نسخهٔ llama.cpp سازگار نیست؛ در تب مدل‌ها «بدون تصویر» را انتخاب کنید یا mmproj سازگار بدهید.'
    : '';
  return `بارگذاری مدل ناموفق بود: ${tail.slice(0, 400)}${hint}`;
}

function chatArgs(backend, model, mmproj) {
  const modelPath = resolveModelRef(model);
  if (!modelPath) throw new Error(`فایل مدل پیدا نشد: ${model}`);
  const args = [
    '-m', modelPath,
    '--host', '127.0.0.1', '--port', String(config.chatPort),
    '-c', String(config.contextSize), '-t', String(config.threads), '-np', '1',
    '-ngl', backend === 'gpu' ? String(config.gpuLayers) : '0',
    '--alias', 'local-model', '--no-webui',
  ];
  if (config.apiKey) args.push('--api-key', config.apiKey);
  if (mmproj) {
    const mmprojPath = resolveModelRef(mmproj);
    if (!mmprojPath) throw new Error(`فایل mmproj پیدا نشد: ${mmproj}`);
    args.push('--mmproj', mmprojPath);
  }
  return args;
}

function spawnChat(plan, model, mmproj) {
  activeBackend = plan.backend;
  activeBuild = plan.backend === 'gpu' ? (plan.build || 'unknown') : '';
  activeDir = plan.dir || (plan.backend === 'gpu' ? GPU_DIRS[0] : cpuDir());
  if (plan.note && (plan.backend === 'gpu' || !gpuNote)) gpuNote = plan.note;
  activeModel = model;
  activeMmproj = mmproj || '';
  chatReady = false;
  const exe = path.join(ROOT, activeDir, SERVER_EXE);
  if (!activeDir || !fs.existsSync(exe)) {
    throw new Error(plan.backend === 'cpu'
      ? 'فایل llama-server.exe در پوشهٔ bin-cpu (یا bin) پیدا نشد'
      : `فایل llama-server.exe در پوشهٔ ${activeDir || 'GPU'} پیدا نشد`);
  }
  console.log(`[llama:chat] starting ${model} (backend=${plan.backend}${activeBuild ? ':' + activeBuild : ''}, dir=${activeDir}${mmproj ? ', mmproj=' + mmproj : ''})`);
  const child = spawn(exe, chatArgs(plan.backend, model, mmproj), { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  chatChild = child;
  attachChatLog(child);
  return child;
}

function applyGpuLoadNote() {
  const info = parseGpuLoad(chatLog);
  if (info.all) gpuNote = 'همهٔ لایه‌ها روی GPU';
  else if (info.offloaded > 0) gpuNote = info.total ? `${info.offloaded}/${info.total} لایه روی GPU` : `${info.offloaded} لایه روی GPU`;
  else if (info.offloaded === 0) gpuNote = 'کارت گرافیک در دسترس باینری نبود؛ روی CPU اجرا شد';
}

function startChat(plan, model = config.chatModel, mmproj = config.mmproj) {
  const myGen = ++generation;
  const isCurrent = () => myGen === generation && !shuttingDown;
  const child = spawnChat(plan, model, mmproj);
  child.on('exit', (code) => {
    if (!isCurrent() || chatChild !== child) return;
    chatReady = false;
    if (shuttingDown) return;
    console.error(`[llama:chat] exited with code ${code}`);
    if (plan.backend === 'gpu') {
      gpuNote = gpuFailReason(chatLog);
      console.error(`[llama:gpu] ${gpuNote}`);
      logChatTail();
      console.log('[llama:chat] GPU backend failed; falling back to CPU');
      try {
        startChat({ backend: 'cpu' }, model, mmproj);
      } catch (err) {
        console.error(`[llama:chat] CPU fallback failed: ${err.message}`);
      }
    }
  });
  waitHealthy(config.chatPort, 240000, isCurrent, child).then(() => {
    if (!isCurrent()) return;
    chatReady = true;
    if (plan.backend === 'gpu') {
      applyGpuLoadNote();
      console.log(`[llama:chat] ready on port ${config.chatPort} (gpu:${activeBuild}; ${gpuNote || 'offload unknown'})`);
    } else {
      console.log(`[llama:chat] ready on port ${config.chatPort} (cpu)`);
    }
  }).catch((err) => {
    if (!isCurrent()) return;
    if (child.exitCode !== null) {
      console.error(`[llama:chat] ${loadFailureMessage()}`);
      logChatTail();
      return;
    }
    if (plan.backend === 'gpu') {
      gpuNote = gpuFailReason(chatLog);
      console.error(`[llama:chat] GPU not healthy: ${err.message} — ${gpuNote}`);
      logChatTail();
      try { child.kill(); } catch {}
      console.log('[llama:chat] GPU backend not healthy; falling back to CPU');
      setTimeout(() => {
        if (shuttingDown) return;
        try {
          startChat({ backend: 'cpu' }, model, mmproj);
        } catch (e) {
          console.error(`[llama:chat] CPU fallback failed: ${e.message}`);
        }
      }, 800);
      return;
    }
    console.log('[llama:chat] model still loading; continuing to wait');
    waitHealthy(config.chatPort, Infinity, isCurrent, child).then(() => {
      if (!isCurrent()) return;
      chatReady = true;
      console.log(`[llama:chat] ready on port ${config.chatPort} (cpu)`);
    }).catch(() => {
      if (!isCurrent() || child.exitCode === null) return;
      console.error(`[llama:chat] ${loadFailureMessage()}`);
      logChatTail();
    });
  });
}

function startEmbed() {
  if (embedChild && embedChild.exitCode === null) return;
  const args = [
    '-m', resolveInternalModel(config.embedModel),
    '--host', '127.0.0.1', '--port', String(config.embedPort),
    '--embeddings', '--pooling', 'cls',
    '-c', '2048', '-ub', '2048', '-t', '2', '-ngl', '0',
    '--no-webui',
  ];
  if (config.apiKey) args.push('--api-key', config.apiKey);
  const dir = cpuDir();
  if (!dir) {
    console.error('[llama:embed] llama-server.exe پیدا نشد (bin-cpu یا bin)');
    return;
  }
  const child = spawn(path.join(ROOT, dir, SERVER_EXE), args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  embedChild = child;
  embedLog = [];
  const collect = (buf) => {
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      embedLog.push(text);
      if (embedLog.length > 80) embedLog.shift();
    }
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('exit', (code) => {
    if (embedChild !== child) return;
    embedChild = null;
    embedReady = false;
    if (shuttingDown) return;
    console.error(`[llama:embed] exited with code ${code}`);
    logEmbedTail();
    setTimeout(() => { if (!shuttingDown) startEmbed(); }, 2000);
  });
  waitHealthy(config.embedPort, 180000, () => !shuttingDown, child).then(() => {
    embedReady = true;
    console.log(`[llama:embed] ready on port ${config.embedPort}`);
  }).catch((err) => {
    embedReady = false;
    console.error(`[llama:embed] not healthy: ${err.message}`);
    logEmbedTail();
  });
}

function startRerank() {
  rerankReady = false;
  if (!config.rerankEnabled) {
    console.log('[llama:rerank] disabled in settings; reranking off');
    return;
  }
  const modelPath = resolveInternalModel(config.rerankModel);
  if (!config.rerankModel || !fs.existsSync(modelPath)) {
    rerankReady = false;
    console.log('[llama:rerank] reranker model missing; reranking disabled');
    return;
  }
  const dir = cpuDir();
  if (!dir) {
    rerankReady = false;
    console.error('[llama:rerank] llama-server.exe پیدا نشد (bin-cpu یا bin)');
    return;
  }
  const args = [
    '-m', modelPath,
    '--host', '127.0.0.1', '--port', String(config.rerankPort),
    '--reranking', '--pooling', 'rank',
    '-c', '2048', '-ub', '2048', '-t', '2', '-ngl', '0',
    '--no-webui',
  ];
  if (config.apiKey) args.push('--api-key', config.apiKey);
  const child = spawn(path.join(ROOT, dir, SERVER_EXE), args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  rerankChild = child;
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  child.on('exit', (code) => {
    if (rerankChild !== child) return;
    rerankReady = false;
    if (!shuttingDown) console.error(`[llama:rerank] exited with code ${code}`);
  });
  waitHealthy(config.rerankPort, 180000, () => !shuttingDown, child).then(() => {
    rerankReady = true;
    console.log(`[llama:rerank] ready on port ${config.rerankPort}`);
  }).catch((err) => {
    rerankReady = false;
    console.error(`[llama:rerank] not healthy: ${err.message}`);
  });
}

function logBackends(plan) {
  const cpu = cpuDir() || '(پیدا نشد)';
  const builds = gpuBuilds().map((b) => `${b.dir}=${b.kind}`).join(', ') || 'هیچ';
  console.log(`[llama:gpu] cpu=${cpu} · gpu builds: ${builds}`);
  if (gpuName) console.log(`[llama:gpu] NVIDIA detected: ${gpuName}`);
  if (plan.backend === 'gpu') console.log(`[llama:gpu] using ${BUILD_LABEL[plan.build] || 'GPU'} build from ${plan.dir} (ngl=${config.gpuLayers})`);
  else console.log(`[llama:gpu] CPU mode: ${plan.note}`);
}

export function startLlama() {
  config = loadConfig();
  const plan = pickBackend();
  logBackends(plan);
  try {
    startChat(plan);
  } catch (err) {
    console.error(`[llama:chat] ${err.message}`);
  }
  startEmbed();
  startRerank();
}

export function refreshConfig() {
  config = loadConfig();
}

export function restartRerank() {
  rerankReady = false;
  try { rerankChild?.kill(); } catch {}
  config = loadConfig();
  setTimeout(() => { if (!shuttingDown) startRerank(); }, 300);
}

export function restartLlama() {
  generation++;
  chatReady = false;
  embedReady = false;
  rerankReady = false;
  try { chatChild?.kill(); } catch {}
  try { embedChild?.kill(); } catch {}
  embedChild = null;
  try { rerankChild?.kill(); } catch {}
  config = loadConfig();
  setTimeout(() => {
    if (shuttingDown) return;
    const plan = pickBackend();
    logBackends(plan);
    try {
      startChat(plan);
    } catch (err) {
      console.error(`[llama:chat] ${err.message}`);
    }
    startEmbed();
    startRerank();
  }, 600);
}

function resolveTarget(model, mmproj) {
  return {
    model: model || config.chatModel,
    mmproj: mmproj == null ? (config.mmproj || '') : (mmproj || ''),
  };
}

function sameLoadedModel(model, mmproj) {
  if (!chatReady) return false;
  const activeRef = resolveModelRef(activeModel);
  const targetRef = resolveModelRef(model);
  if (!activeRef || activeRef !== targetRef) return false;
  const activeProj = activeMmproj ? resolveModelRef(activeMmproj) : '';
  const targetProj = mmproj ? resolveModelRef(mmproj) : '';
  return (activeProj || '') === (targetProj || '');
}

export function isChatModelLoaded(model, mmproj) {
  const t = resolveTarget(model, mmproj);
  return sameLoadedModel(t.model, t.mmproj);
}

export function ensureChatModel(model, mmproj) {
  const task = async () => {
    if (shuttingDown) throw new Error('برنامه در حال خاموش شدن است');
    config = loadConfig();
    const t = resolveTarget(model, mmproj);
    if (sameLoadedModel(t.model, t.mmproj)) return;
    const myGen = ++generation;
    const isCurrent = () => myGen === generation && !shuttingDown;
    chatReady = false;
    const old = chatChild;
    if (old) {
      await new Promise((resolve) => {
        old.once('exit', resolve);
        try { old.kill(); } catch { resolve(); }
        setTimeout(resolve, 3000);
      });
    }
    if (!isCurrent()) throw new Error('تعویض مدل لغو شد');
    let plan = pickBackend();
    let child = spawnChat(plan, t.model, t.mmproj);
    child.on('exit', () => { if (isCurrent() && chatChild === child) chatReady = false; });
    try {
      await waitHealthy(config.chatPort, 240000, isCurrent, child);
    } catch (err) {
      if (!isCurrent()) throw new Error('تعویض مدل لغو شد');
      if (plan.backend === 'gpu') {
        gpuNote = gpuFailReason(chatLog);
        console.error(`[llama:chat] GPU not healthy (${err.message}) — ${gpuNote}; falling back to CPU`);
        logChatTail();
        try { child.kill(); } catch {}
        await new Promise((r) => setTimeout(r, 600));
        if (!isCurrent()) throw new Error('تعویض مدل لغو شد');
        plan = { backend: 'cpu' };
        child = spawnChat(plan, t.model, t.mmproj);
        child.on('exit', () => { if (isCurrent() && chatChild === child) chatReady = false; });
        try {
          await waitHealthy(config.chatPort, 240000, isCurrent, child);
        } catch (fallbackErr) {
          if (!isCurrent()) throw new Error('تعویض مدل لغو شد');
          if (chatChild === child) { try { child.kill(); } catch {} }
          logChatTail();
          throw new Error(child.exitCode !== null ? loadFailureMessage() : String(fallbackErr.message || fallbackErr));
        }
      } else {
        if (chatChild === child) { try { child.kill(); } catch {} }
        logChatTail();
        throw new Error(child.exitCode !== null ? loadFailureMessage() : String(err.message || err));
      }
    }
    if (!isCurrent()) throw new Error('تعویض مدل لغو شد');
    chatReady = true;
    if (plan.backend === 'gpu') applyGpuLoadNote();
    console.log(`[llama:chat] ready on port ${config.chatPort} (${plan.backend}${plan.build ? ':' + plan.build : ''}) model=${t.model}${gpuNote ? ' — ' + gpuNote : ''}`);
  };
  swapLock = swapLock.then(task, task);
  return swapLock;
}

export async function switchChatModel(model, mmproj) {
  config = saveConfig({ chatModel: model, mmproj: mmproj || '' });
  await ensureChatModel(model, mmproj || '');
}

export function status() {
  return {
    chatReady, embedReady, rerankReady,
    chatModel: activeModel || config.chatModel,
    mmproj: activeMmproj,
    vision: Boolean(activeMmproj),
    backend: activeBackend,
    backendSetting: config.backend,
    backendDir: activeDir,
    gpuBuild: activeBuild,
    gpuName,
    gpuNote,
    gpuLayers: config.gpuLayers,
    defaultModel: config.chatModel,
  };
}

export function shutdown() {
  shuttingDown = true;
  generation++;
  for (const child of [chatChild, embedChild, rerankChild]) {
    try { child?.kill(); } catch {}
  }
}

function apiHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (config.apiKey) h.Authorization = `Bearer ${config.apiKey}`;
  return h;
}

export async function rerank(query, documents) {
  if (!rerankReady || !documents.length) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${config.rerankPort}/v1/rerank`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ model: 'local-rerank', query, documents }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const data = await res.json();
    return (data.results || []).map((r) => ({ index: r.index, score: Number(r.relevance_score) }));
  } catch (err) {
    console.error('rerank failed:', err.message);
    return null;
  }
}

export async function embed(texts) {
  const res = await fetch(`http://127.0.0.1:${config.embedPort}/v1/embeddings`, {
    method: 'POST',
    headers: apiHeaders(),
    body: JSON.stringify({ input: texts }),
  });
  if (!res.ok) throw new Error(`embedding server: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.data.map((d) => d.embedding);
}

const THINKING_BUDGETS = { low: 128, medium: 512, high: 1024 };
const THINKING_STEER = 'Okay, I have thought enough. Now I will write the final answer directly.\n';

export function isThinkingModel(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return false;
  return /qwen3|deepseek|reason|thinking|magistral|qwq|(^|[^a-z])r1([^0-9]|$)/.test(n);
}

export async function* chatStream(messages, { temperature = config.temperature, maxTokens = config.maxTokens, signal, thinking = 'off' } = {}) {
  const body = {
    model: 'local-model', messages, stream: true, temperature, max_tokens: maxTokens,
    stream_options: { include_usage: true },
  };
  if (isThinkingModel(activeModel || config.chatModel)) {
    if (thinking === 'off' || !THINKING_BUDGETS[thinking]) {
      body.chat_template_kwargs = { enable_thinking: false };
    } else {
      const budget = Math.min(THINKING_BUDGETS[thinking], Math.max(64, Math.floor(maxTokens * 0.6)));
      body.reasoning_budget_tokens = budget;
      body.reasoning_budget_message = THINKING_STEER;
    }
  }
  const res = await fetch(`http://127.0.0.1:${config.chatPort}/v1/chat/completions`, {
    method: 'POST',
    headers: apiHeaders(),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`chat server: ${res.status} ${await res.text()}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') return;
      try {
        const json = JSON.parse(payload);
        if (json.usage) yield { type: 'usage', usage: json.usage };
        const delta = json.choices?.[0]?.delta;
        if (delta?.content) yield { type: 'token', text: delta.content };
        else if (delta?.reasoning_content) yield { type: 'reasoning', text: delta.reasoning_content };
      } catch {}
    }
  }
}