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

function collect(dir, depth, source, out, seen) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !SKIP_DIRS.has(entry.name.toLowerCase())) {
        collect(full, depth - 1, source, out, seen);
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.gguf')) continue;
    if (NON_CHAT.test(entry.name)) continue;
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }
    const key = `${entry.name.toLowerCase()}:${stat.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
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

export function invalidateModelIndex() {
  cache = { at: 0, key: '', files: [] };
}

export function listModels() {
  const dirs = [MODELS_DIR, ...extraDirs()];
  const key = dirs.join('|');
  const now = Date.now();
  if (cache.key === key && now - cache.at < CACHE_MS) return cache.files;
  const out = [];
  const seen = new Set();
  collect(MODELS_DIR, 0, 'models', out, seen);
  for (const dir of dirs.slice(1)) collect(dir, MAX_DEPTH, dir, out, seen);
  out.sort((a, b) => a.name.localeCompare(b.name));
  cache = { at: now, key, files: out };
  return out;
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
