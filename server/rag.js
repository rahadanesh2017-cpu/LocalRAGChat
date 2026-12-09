import fs from 'node:fs/promises';
import path from 'node:path';
import db from './db.js';
import { APP_ROOT, TESSDATA_DIR } from './paths.js';
import { loadConfig } from './config.js';
import { embed, rerank } from './llama.js';

const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'csv', 'log', 'json', 'xml', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'tex', 'rst', 'css']);
const HTML_EXTS = new Set(['html', 'htm']);
const CODE_EXTS = new Set(['py', 'c', 'h', 'cpp', 'hpp', 'cc', 'js', 'ts', 'jsx', 'tsx', 'java', 'cs', 'go', 'rs', 'php', 'rb', 'swift', 'kt', 'sh', 'bat', 'ps1', 'sql', 'r', 'm', 'pl', 'lua', 'asm', 's', 'cmake', 'mak', 'makefile', 'gradle', 'vb', 'dart', 'scala', 'ex', 'erl', 'hs']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'bmp', 'webp', 'tif', 'tiff']);

export function supportedExt(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (ext === 'pdf' || ext === 'docx') return ext;
  if (TEXT_EXTS.has(ext) || HTML_EXTS.has(ext) || CODE_EXTS.has(ext) || IMAGE_EXTS.has(ext)) return ext;
  return null;
}

function extractHtmlText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(nav|header|footer|aside|form|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote|pre)>/gi, '\n')
    .replace(/<td[\s\S]*?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n').replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function extractText(filePath, ext) {
  const cfg = loadConfig();
  let text;
  if (ext === 'pdf') {
    const { default: pdf } = await import('pdf-parse/lib/pdf-parse.js');
    const buf = await fs.readFile(filePath);
    const data = await pdf(new Uint8Array(buf));
    text = data.text;
  } else if (ext === 'docx') {
    const { default: mammoth } = await import('mammoth');
    const result = await mammoth.extractRawText({ path: filePath });
    text = result.value;
  } else if (IMAGE_EXTS.has(ext)) {
    text = await ocr(filePath);
  } else if (HTML_EXTS.has(ext)) {
    text = extractHtmlText(await fs.readFile(filePath, 'utf8'));
  } else {
    text = await fs.readFile(filePath, 'utf8');
  }
  if (text.length > cfg.maxExtractChars) text = text.slice(0, cfg.maxExtractChars);
  return text;
}

let ocrWorker = null;
async function ocr(filePath) {
  if (!ocrWorker) {
    const { createWorker } = await import('tesseract.js');
    ocrWorker = await createWorker(['fas', 'eng'], 1, {
      langPath: TESSDATA_DIR,
      corePath: path.join(APP_ROOT, 'server', 'node_modules', 'tesseract.js-core'),
      gzip: false,
      cacheMethod: 'none',
      errorHandler: (err) => console.error('ocr worker:', err),
    });
  }
  const { data } = await ocrWorker.recognize(filePath);
  return data.text;
}

export function chunkText(text, isCode) {
  text = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
  if (!text) return [];
  const maxChunks = loadConfig().maxDocChunks;
  let chunks;
  if (isCode) {
    const lines = text.split('\n');
    const size = 45, overlap = 8;
    chunks = [];
    for (let i = 0; i < lines.length; i += size - overlap) {
      const slice = lines.slice(i, i + size).join('\n').trim();
      if (slice) chunks.push(slice);
      if (i + size >= lines.length) break;
    }
  } else {
    const paragraphs = text.split(/\n{2,}/);
    chunks = [];
    let current = '';
    const target = 1000, overlap = 150;
    const pushCurrent = () => {
      if (current.trim()) chunks.push(current.trim());
      current = current.length > overlap ? current.slice(-overlap) : '';
    };
    for (const para of paragraphs) {
      if ((current + '\n\n' + para).length > target && current.length > 200) {
        pushCurrent();
      }
      if (para.length > target * 1.5) {
        const sentences = para.split(/(?<=[.!?۔؟])\s+/);
        for (const s of sentences) {
          if ((current + ' ' + s).length > target && current.length > 200) pushCurrent();
          current += (current ? ' ' : '') + s;
        }
      } else {
        current += (current ? '\n\n' : '') + para;
      }
    }
    if (current.trim()) chunks.push(current.trim());
  }
  const MAX = 2000, STEP = 1800;
  const capped = [];
  for (const chunk of chunks) {
    if (chunk.length <= MAX) capped.push(chunk);
    else for (let i = 0; i < chunk.length; i += STEP) capped.push(chunk.slice(i, i + MAX));
  }
  return capped.slice(0, maxChunks);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function embedWithRetry(batch) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await embed(batch);
    } catch (err) {
      lastError = err;
      if (attempt < 3) await sleep(1200 * (attempt + 1));
    }
  }
  throw lastError;
}

let vectorCache = null;
export function invalidateVectorCache() { vectorCache = null; }

function loadVectors() {
  if (vectorCache) return vectorCache;
  const rows = db.prepare(`
    SELECT c.id, c.doc_id, c.idx, c.content, c.embedding, d.name AS doc_name
    FROM chunks c JOIN documents d ON d.id = c.doc_id
    WHERE d.status = 'ready' AND c.embedding IS NOT NULL
  `).all();
  vectorCache = rows.map((r) => {
    const vec = new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.length / 4);
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm) || 1;
    const normalized = new Float32Array(vec.length);
    for (let i = 0; i < vec.length; i++) normalized[i] = vec[i] / norm;
    return { id: r.id, docId: r.doc_id, docName: r.doc_name, idx: r.idx, content: r.content, vec: normalized };
  });
  return vectorCache;
}

export async function search(query, docIds = null, k = 4, minScore = 0.4) {
  let vectors = loadVectors();
  if (docIds) {
    const allowed = new Set(docIds);
    vectors = vectors.filter((v) => allowed.has(v.docId));
  }
  if (!vectors.length) return [];
  const [qvec] = await embed([query.slice(0, 2000)]);
  let norm = 0;
  for (let i = 0; i < qvec.length; i++) norm += qvec[i] * qvec[i];
  norm = Math.sqrt(norm) || 1;
  const q = Float32Array.from(qvec, (v) => v / norm);
  const scored = vectors.map((v) => {
    let dot = 0;
    for (let i = 0; i < q.length; i++) dot += q[i] * v.vec[i];
    return { ...v, vec: undefined, score: dot };
  });
  scored.sort((a, b) => b.score - a.score);

  const candidates = scored.slice(0, Math.max(k * 3, 10)).filter((s) => s.score >= 0.2);
  if (candidates.length) {
    const ranked = await rerank(query.slice(0, 2000), candidates.map((s) => s.content));
    if (ranked) {
      const raw = new Map(ranked.map((r) => [r.index, r.score]));
      const out = candidates.map((s, i) => ({
        ...s,
        score: 1 / (1 + Math.exp(-(raw.has(i) ? raw.get(i) : -12))),
      }));
      out.sort((a, b) => b.score - a.score);
      return out.filter((s) => s.score >= 0.3).slice(0, k);
    }
  }
  return scored.slice(0, k).filter((s) => s.score >= minScore);
}

export async function ingestDocument(docId, filePath, name, ext) {
  try {
    const text = await extractText(filePath, ext);
    const chunks = chunkText(text, CODE_EXTS.has(ext));
    if (!chunks.length) throw new Error('متن قابل استخراجی یافت نشد');
    const insert = db.prepare('INSERT INTO chunks (doc_id, idx, content, embedding) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < chunks.length; i += 8) {
      const batch = chunks.slice(i, i + 8);
      const vectors = await embedWithRetry(batch);
      for (let j = 0; j < batch.length; j++) {
        insert.run(docId, i + j, batch[j], Buffer.from(Float32Array.from(vectors[j]).buffer));
      }
      db.prepare('UPDATE documents SET chunks = ? WHERE id = ?').run(i + batch.length, docId);
    }
    db.prepare("UPDATE documents SET status = 'ready', error = NULL, chunks = ? WHERE id = ?").run(chunks.length, docId);
    invalidateVectorCache();
    fs.unlink(filePath).catch(() => {});
  } catch (err) {
    db.prepare("UPDATE documents SET status = 'error', error = ? WHERE id = ?").run(String(err.message || err).slice(0, 500), docId);
  }
}