import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, resolveInternalModel } from './paths.js';
import { loadConfig } from './config.js';

const BIN = path.join(APP_ROOT, 'bin-whisper', 'whisper-server.exe');

let child = null;
let ready = false;
let shuttingDown = false;
let starting = null;

export function whisperAvailable() {
  return fs.existsSync(BIN) && fs.existsSync(resolveInternalModel(loadConfig().whisperModel));
}

function args() {
  const c = loadConfig();
  return [
    '-m', resolveInternalModel(c.whisperModel),
    '--host', '127.0.0.1', '--port', String(c.whisperPort),
    '-l', c.whisperLang || 'auto',
    '-t', String(c.whisperThreads || 4),
    '-nt',
  ];
}

async function waitHealthy(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error('shutting down');
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok || res.status === 404) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('whisper health timeout');
}

export function startWhisper() {
  if (starting) return starting;
  if (!whisperAvailable()) {
    ready = false;
    console.log('[whisper] engine or model missing; voice input disabled');
    return Promise.resolve();
  }
  shuttingDown = false;
  ready = false;
  const c = loadConfig();
  console.log(`[whisper] starting ${c.whisperModel} on port ${c.whisperPort}`);
  child = spawn(BIN, args(), { cwd: APP_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  child.on('exit', (code) => {
    ready = false;
    if (!shuttingDown) console.error(`[whisper] exited with code ${code}`);
  });
  starting = waitHealthy(c.whisperPort, 180000).then(() => {
    ready = true;
    starting = null;
    console.log(`[whisper] ready on port ${c.whisperPort}`);
  }).catch((err) => {
    ready = false;
    starting = null;
    console.error(`[whisper] not healthy: ${err.message}`);
  });
  return starting;
}

export function restartWhisper() {
  ready = false;
  try { child?.kill(); } catch {}
  shuttingDown = false;
  setTimeout(() => { if (!shuttingDown) startWhisper(); }, 600);
}

export function whisperStatus() {
  return { whisperReady: ready, whisperAvailable: whisperAvailable() };
}

export async function transcribe(wavBuffer, lang) {
  if (!ready) throw new Error('موتور صوتی آماده نیست؛ کمی صبر کنید');
  const c = loadConfig();
  const fd = new FormData();
  fd.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'audio.wav');
  fd.append('response_format', 'json');
  if (lang) fd.append('language', lang);
  const res = await fetch(`http://127.0.0.1:${c.whisperPort}/inference`, {
    method: 'POST', body: fd, signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`whisper server: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return String(data.text || data.result?.text || '').trim();
}

export function shutdownWhisper() {
  shuttingDown = true;
  ready = false;
  try { child?.kill(); } catch {}
}