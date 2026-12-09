import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveDataRoot() {
  const argIdx = process.argv.indexOf('--data-dir');
  if (argIdx >= 0 && process.argv[argIdx + 1]) return path.resolve(process.argv[argIdx + 1]);
  const eqArg = process.argv.find((a) => a.startsWith('--data-dir='));
  if (eqArg) return path.resolve(eqArg.slice('--data-dir='.length));
  if (process.env.GAPYAR_DATA_DIR) return path.resolve(process.env.GAPYAR_DATA_DIR);
  const local = path.join(APP_ROOT, 'data');
  try {
    fs.mkdirSync(local, { recursive: true });
    fs.accessSync(local, fs.constants.W_OK);
    return local;
  } catch {
    const home = path.join(os.homedir(), '.gapyar');
    fs.mkdirSync(home, { recursive: true });
    return home;
  }
}

export const DATA_ROOT = resolveDataRoot();
export const UPLOADS_DIR = path.join(DATA_ROOT, 'uploads');
export const MODELS_DIR = path.join(APP_ROOT, 'models');
export const INTERNAL_MODELS_DIR = path.join(APP_ROOT, 'runtime');
export const PUBLIC_DIR = path.join(APP_ROOT, 'public');
export const TESSDATA_DIR = path.join(APP_ROOT, 'tessdata');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(INTERNAL_MODELS_DIR, { recursive: true });

export function resolveInternalModel(name) {
  const inRuntime = path.join(INTERNAL_MODELS_DIR, name);
  if (fs.existsSync(inRuntime)) return inRuntime;
  const legacy = path.join(MODELS_DIR, name);
  if (fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, inRuntime);
      return inRuntime;
    } catch {
      return legacy;
    }
  }
  return inRuntime;
}