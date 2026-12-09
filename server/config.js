import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, DATA_ROOT } from './paths.js';

export const CONFIG_PATH = path.join(DATA_ROOT, 'config.json');

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 18080,
  chatPort: 18081,
  embedPort: 18082,
  rerankPort: 18084,
  whisperPort: 18083,
  whisperModel: 'ggml-base.bin',
  whisperLang: 'auto',
  whisperThreads: 4,
  apiKey: '',
  backend: 'auto',
  gpuLayers: 99,
  chatModel: 'Qwen_Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
  mmproj: '',
  extraModelDirs: [],
  modelMmproj: {},
  embedModel: 'bge-m3-Q8_0.gguf',
  rerankModel: 'bge-reranker-v2-m3-q4_k_m.gguf',
  rerankEnabled: true,
  temperature: 0.7,
  maxTokens: 2048,
  contextSize: 8192,
  threads: 4,
  retentionDays: 0,
  maxDocChunks: 400,
  maxExtractChars: 2000000,
  exportDir: 'exports',
};

export function loadConfig() {
  let cfg = { ...DEFAULT_CONFIG };
  try {
    if (!fs.existsSync(CONFIG_PATH) && fs.existsSync(path.join(APP_ROOT, 'config.json'))) {
      fs.copyFileSync(path.join(APP_ROOT, 'config.json'), CONFIG_PATH);
    }
    cfg = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {}
  return cfg;
}

export function saveConfig(patch) {
  const cfg = { ...loadConfig(), ...patch };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  return cfg;
}

export function exportsDir() {
  const dir = loadConfig().exportDir || 'exports';
  const resolved = path.isAbsolute(dir) ? dir : path.join(DATA_ROOT, dir);
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}