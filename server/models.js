import fs from 'node:fs';
import path from 'node:path';
import { MODELS_DIR } from './paths.js';
import { loadConfig } from './config.js';

const CACHE_MS = 30000;
const MAX_DEPTH = 3;
const SKIP_DIRS = new Set(['token2wav-gguf', 'tts', 'audio', 'vision', 'llama-cpu', 'node_modules', '.git']);
const NON_CHAT = /(^|[\\/])(bge-|nomic-embed|paraphrase-)|reranker/i;

let cache = { at: 0, key: '', files: [] };

function extraDirs() {
  const cfg = loadConfig();
  const dirs = Array.isArray(cfg.extraModelDirs) ? cfg.extraModelDirs : [];
  return dirs
    .filter((d) => typeof d === 'string' && d.trim() && path.isAbsolute(d.trim()))
    .map((d) => path.resolve(d.trim()));
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeReal(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

function collect(dir, depth, source, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !SKIP_DIRS.has(entry.name.toLowerCase())) collect(full, depth - 1, source, out);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.gguf')) continue;
    if (NON_CHAT.test(entry.name)) continue;
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }
    out.push({
      name: entry.name,
      path: full,
      source,
      size: stat.size,
      mmproj: /mmproj/i.test(entry.name),
      ref: source === 'models' ? entry.name : full,
    });
  }
}

function dedupe(files) {
  const groups = new Map();
  for (const file of files) {
    const key = `${file.name.toLowerCase()}:${file.size}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  const hasProjection = (file) => files.some((other) => other.mmproj
    && path.dirname(other.path).toLowerCase() === path.dirname(file.path).toLowerCase());
  const out = [];
  for (const list of groups.values()) out.push(list.find(hasProjection) || list[0]);
  return out;
}

export function invalidateModelIndex() {
  cache = { at: 0, key: '', files: [] };
}

function annotatePairing(files) {
  const raw = loadConfig().modelMmproj || {};
  const map = {};
  for (const [key, value] of Object.entries(raw)) map[String(key).toLowerCase()] = value;
  const groups = new Map();
  for (const file of files) {
    const dir = path.dirname(file.path).toLowerCase();
    if (!groups.has(dir)) groups.set(dir, { models: [], mmprojs: [] });
    const group = groups.get(dir);
    if (file.mmproj) group.mmprojs.push(file);
    else group.models.push(file);
  }
  for (const file of files) {
    if (file.mmproj) {
      file.pairedMmproj = '';
      file.mmprojMode = '';
      continue;
    }
    const choice = map[file.name.toLowerCase()];
    if (choice === '__none__') {
      file.pairedMmproj = '';
      file.mmprojMode = 'none';
      continue;
    }
    if (typeof choice === 'string' && choice) {
      const wanted = choice.toLowerCase();
      const hit = files.find((f) => f.mmproj
        && (f.ref.toLowerCase() === wanted || f.name.toLowerCase() === wanted || f.path.toLowerCase() === wanted));
      if (hit) {
        file.pairedMmproj = hit.ref;
        file.mmprojMode = 'explicit';
        continue;
      }
    }
    const group = groups.get(path.dirname(file.path).toLowerCase());
    if (group && group.models.length === 1 && group.mmprojs.length === 1) {
      file.pairedMmproj = group.mmprojs[0].ref;
      file.mmprojMode = 'auto';
    } else {
      file.pairedMmproj = '';
      file.mmprojMode = 'auto';
    }
  }
}

export function listModels() {
  const dirs = [MODELS_DIR, ...extraDirs()];
  const key = dirs.join('|') + '#' + JSON.stringify(loadConfig().modelMmproj || {});
  const now = Date.now();
  if (cache.key === key && now - cache.at < CACHE_MS) return cache.files;
  const raw = [];
  collect(MODELS_DIR, 0, 'models', raw);
  for (const dir of dirs.slice(1)) collect(dir, MAX_DEPTH, dir, raw);
  const out = dedupe(raw);
  out.sort((a, b) => a.name.localeCompare(b.name));
  annotatePairing(out);
  cache = { at: now, key, files: out };
  return out;
}

export function modelPairing(modelRef) {
  if (typeof modelRef !== 'string' || !modelRef) return null;
  const ref = modelRef.toLowerCase();
  const base = path.basename(modelRef).toLowerCase();
  const entry = listModels().find((f) => !f.mmproj
    && (f.ref.toLowerCase() === ref || f.path.toLowerCase() === ref || f.name.toLowerCase() === base));
  return entry ? { mode: entry.mmprojMode, mmproj: entry.pairedMmproj } : null;
}

export function mmprojForModel(modelRef) {
  const pairing = modelPairing(modelRef);
  return pairing ? pairing.mmproj : '';
}

export function resolveModelRef(ref) {
  if (typeof ref !== 'string') return null;
  const value = ref.trim();
  if (!value || value.length > 1000 || !value.toLowerCase().endsWith('.gguf')) return null;

  if (path.isAbsolute(value)) {
    const real = safeReal(value);
    if (!real) return null;
    let isFile = false;
    try { isFile = fs.statSync(real).isFile(); } catch {}
    if (!isFile) return null;
    for (const dir of [MODELS_DIR, ...extraDirs()]) {
      const realDir = safeReal(dir);
      if (realDir && inside(realDir, real)) return real;
    }
    return null;
  }

  if (path.basename(value) !== value) return null;
  const files = listModels();
  const hit = files.find((f) => f.name === value && f.source === 'models') || files.find((f) => f.name === value);
  if (!hit) return null;
  return safeReal(hit.path);
}

export function validChatRef(ref) {
  const resolved = resolveModelRef(ref);
  if (!resolved) return false;
  const base = path.basename(resolved);
  if (/mmproj/i.test(base)) return false;
  if (base === loadConfig().embedModel) return false;
  return true;
}

export function validMmprojRef(ref) {
  const resolved = resolveModelRef(ref);
  return Boolean(resolved && /mmproj/i.test(path.basename(resolved)));
}
