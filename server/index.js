import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import db from './db.js';
import { APP_ROOT, DATA_ROOT, UPLOADS_DIR, MODELS_DIR, INTERNAL_MODELS_DIR, PUBLIC_DIR } from './paths.js';
import { loadConfig, saveConfig, exportsDir } from './config.js';
import {
  userCount, createUser, findUser, getUser, createSession, sessionUser,
  destroySession, cleanSessions, parseCookie, sessionCookie, loginAllowed,
  recordFailure, claimOrphanedData, verifyPassword, hashPassword,
} from './auth.js';
import { startLlama, shutdown, status, chatStream, switchChatModel, restartLlama, restartRerank, ensureChatModel, isChatModelLoaded, isThinkingModel } from './llama.js';
import { ingestDocument, search, supportedExt, invalidateVectorCache } from './rag.js';
import { listModels, resolveModelRef, validChatRef, validMmprojRef, invalidateModelIndex, modelPairing, mmprojForModel } from './models.js';
import { conversationToDocx } from './export.js';
import { startWhisper, shutdownWhisper, restartWhisper, whisperStatus, transcribe } from './whisper.js';
import { APP_INFO, CREDITS } from './appinfo.js';

const cfg0 = loadConfig();
const PORT = cfg0.port;
const HOST = cfg0.host || '127.0.0.1';
let activeChats = 0;
let browseBusy = false;
const activeConversations = new Set();
const translationJobs = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.ico': 'image/x-icon',
};

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const SYSTEM_BASE = 'تو «گپ‌یار» هستی؛ یک دستیار هوشمند فارسی‌زبان که کاملاً آفلاین روی رایانهٔ کاربر اجرا می‌شوی. دقیق، مفید و صادقانه پاسخ بده. اگر چیزی را نمی‌دانی، صریح بگو. قالب‌بندی پاسخ با Markdown باشد: کدها را در بلوک کد قرار بده، جدول‌ها را با نحو Markdown (| ستون |) بساز و فرمول‌های ریاضی را با $...$ برای درون‌خطی و $$...$$ برای بلوک بنویس.';

function buildMessages(history, sources, agent) {
  let system = SYSTEM_BASE;
  if (agent && agent.prompt) system += `\n\n# نقش و دستورالعمل ویژهٔ این گفتگو\n${agent.prompt}`;
  if (sources.length) {
    const context = sources.map((s, i) => `[${i + 1}] (${s.docName}):\n${s.content}`).join('\n\n');
    system += `\n\nبرای پاسخ به پرسش کاربر، از منابع زیر استفاده کن و هرجا از آن‌ها استفاده کردی با شمارهٔ منبع مثل [1] ارجاع بده. اگر پاسخ در منابع نبود، بگو که در اسناد موجود نیست و سپس از دانش خودت پاسخ بده.\n\n# منابع\n${context}`;
  }
  const msgs = [{ role: 'system', content: system }];
  let budget = 5000;
  const recent = [];
  for (let i = history.length - 1; i >= 0 && recent.length < 10; i--) {
    const m = history[i];
    budget -= m.content.length;
    if (budget < 0) break;
    recent.unshift(m);
  }
  for (let i = 0; i < recent.length; i++) {
    const m = recent[i];
    const isLastUser = i === recent.length - 1 && m.role === 'user';
    const images = isLastUser && m.images ? JSON.parse(m.images) : [];
    if (images.length) {
      const parts = [{ type: 'text', text: m.content }];
      for (const name of images) {
        try {
          const buf = fs.readFileSync(path.join(UPLOADS_DIR, name));
          const ext = path.extname(name).slice(1);
          parts.push({ type: 'image_url', image_url: { url: buf.toString('base64') } });
        } catch {}
      }
      msgs.push({ role: 'user', content: parts });
    } else {
      msgs.push({ role: m.role, content: m.content });
    }
  }
  return msgs;
}

function ownedConv(id, userId) {
  return db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(id, userId);
}

function attachedDocIds(convId) {
  return db.prepare('SELECT doc_id FROM conversation_documents WHERE conv_id = ?').all(convId).map((r) => r.doc_id);
}

function messageImageNames(convId) {
  const names = [];
  for (const r of db.prepare('SELECT images FROM messages WHERE conv_id = ? AND images IS NOT NULL').all(convId)) {
    try { names.push(...JSON.parse(r.images)); } catch {}
  }
  return names;
}

function unlinkImages(names) {
  for (const n of names) {
    if (/^msg-[\w-]+\.(png|jpg|jpeg|webp)$/.test(n)) fs.promises.unlink(path.join(UPLOADS_DIR, n)).catch(() => {});
  }
}

function deleteConversation(id) {
  unlinkImages(messageImageNames(id));
  db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
}

function validModelName(n) {
  return validChatRef(n);
}

function validMmprojName(n) {
  return validMmprojRef(n);
}

const PICK_PRELUDE = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class GapYarWindow {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public static IntPtr FindDialog(uint pid, IntPtr skip) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p == pid && h != skip && IsWindowVisible(h)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$owner = New-Object System.Windows.Forms.Form
$owner.Text = 'GapYar'
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.Opacity = 0.01
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(0, 0)
$owner.Show()
$owner.Activate()
$global:gapSkip = $owner.Handle
$global:gapPid = [uint32]$PID
$global:gapTimer = New-Object System.Windows.Forms.Timer
$global:gapTimer.Interval = 200
$global:gapTimer.Add_Tick({
  param($sender, $eventArgs)
  $h = [GapYarWindow]::FindDialog($global:gapPid, $global:gapSkip)
  if ($h -ne [IntPtr]::Zero) {
    [GapYarWindow]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x43) | Out-Null
    [GapYarWindow]::ShowWindow($h, 9) | Out-Null
    [GapYarWindow]::BringWindowToTop($h) | Out-Null
    [GapYarWindow]::SetForegroundWindow($h) | Out-Null
    $sender.Stop()
  }
})
`;

const PICK_FILE_SCRIPT = PICK_PRELUDE + `$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = 'انتخاب فایل مدل GGUF'
$d.Filter = 'مدل GGUF (*.gguf)|*.gguf'
$d.CheckFileExists = $true
$d.Multiselect = $false
$global:gapTimer.Start()
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }
$global:gapTimer.Stop()
$owner.Close()`;

const PICK_FOLDER_SCRIPT = PICK_PRELUDE + `$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = 'انتخاب پوشهٔ مدل'
$d.ShowNewFolderButton = $false
$global:gapTimer.Start()
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
$global:gapTimer.Stop()
$owner.Close()`;

function pickNativePath(kind) {
  const script = kind === 'folder' ? PICK_FOLDER_SCRIPT : PICK_FILE_SCRIPT;
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      encoding: 'utf8', timeout: 240000, windowsHide: true, maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).slice(0, 300)));
      else resolve(String(stdout || '').trim());
    });
  });
}

function isUnder(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function validAgentId(id) {
  return typeof id === 'string' && /^[\w-]{1,64}$/.test(id) && Boolean(db.prepare('SELECT id FROM agents WHERE id = ?').get(id));
}

const THINKING_LEVELS = ['off', 'low', 'medium', 'high'];
function validThinking(v) {
  return typeof v === 'string' && THINKING_LEVELS.includes(v);
}

function cleanAgentFields(b, partial) {
  const out = {};
  if (!partial || b.name !== undefined) {
    const name = String(b.name ?? '').trim();
    if (name.length < 1 || name.length > 60) return { error: 'نام دستیار نباید خالی یا بیش از ۶۰ نویسه باشد' };
    out.name = name;
  }
  if (!partial || b.emoji !== undefined) {
    const emoji = String(b.emoji ?? '✨').trim().slice(0, 8);
    out.emoji = emoji || '✨';
  }
  if (!partial || b.description !== undefined) {
    out.description = String(b.description ?? '').trim().slice(0, 200);
  }
  if (!partial || b.prompt !== undefined) {
    const prompt = String(b.prompt ?? '').trim();
    if (prompt.length < 1 || prompt.length > 8000) return { error: 'دستورالعمل نباید خالی یا بیش از حد مجاز باشد' };
    out.prompt = prompt;
  }
  if (!partial || b.temperature !== undefined) {
    if (b.temperature === null || b.temperature === '') out.temperature = null;
    else if (typeof b.temperature === 'number' && b.temperature >= 0 && b.temperature <= 2) out.temperature = b.temperature;
    else return { error: 'دما باید بین ۰ و ۲ یا خالی باشد' };
  }
  if (!partial || b.model !== undefined) {
    if (b.model === null || b.model === '') out.model = null;
    else if (validModelName(String(b.model))) out.model = String(b.model);
    else return { error: 'مدل پیش‌فرض دستیار معتبر نیست' };
  }
  if (!partial || b.mmproj !== undefined) {
    if (b.mmproj === null || b.mmproj === '') out.mmproj = '';
    else if (validMmprojName(String(b.mmproj))) out.mmproj = String(b.mmproj);
    else return { error: 'فایل mmproj دستیار معتبر نیست' };
  }
  return out;
}

const AGENT_PROFILES = {
  cpu: {
    coder: { model: 'DeepSeek-Coder-V2-Lite-Instruct-Q4_K_M.gguf', mmproj: '' },
    translator: { model: 'Index-Translate-2B.Q4_K_M.gguf', mmproj: '' },
    summarizer: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    analyst: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    teacher: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    editor: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    creative: { model: 'Mistral-Nemo-2407-12B-Thinking-Claude-Gemini-GPT5.2-Uncensored-HERETIC.i1-Q4_K_M.gguf', mmproj: '' },
  },
  gpu8: {
    coder: { model: 'OxCoder-9B.Q4_K_M.gguf', mmproj: 'OxCoder-9B.mmproj-bf16.gguf' },
    translator: { model: 'Index-Translate-2B.Q4_K_M.gguf', mmproj: '' },
    summarizer: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    analyst: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    teacher: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    editor: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    creative: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
  },
  gpu12: {
    coder: { model: 'DeepSeek-Coder-V2-Lite-Instruct-Q4_K_M.gguf', mmproj: '' },
    translator: { model: 'Index-Translate-2B.Q4_K_M.gguf', mmproj: '' },
    summarizer: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    analyst: { model: 'gpt-oss-20b-UD-Q4_K_XL.gguf', mmproj: '' },
    teacher: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    editor: { model: 'Qwen3-8B-Q4_K_M.gguf', mmproj: '' },
    creative: { model: 'Mistral-Nemo-2407-12B-Thinking-Claude-Gemini-GPT5.2-Uncensored-HERETIC.i1-Q4_K_M.gguf', mmproj: '' },
  },
};

async function handleChat(req, res, body, user) {
  const { conversationId, message, useRag, images } = JSON.parse(body.toString('utf8'));
  if (!conversationId || typeof message !== 'string' || !message.trim()) {
    return json(res, 400, { error: 'درخواست نامعتبر است' });
  }
  const conv = ownedConv(conversationId, user.id);
  if (!conv) return json(res, 404, { error: 'گفتگو یافت نشد' });
  if (activeConversations.has(conversationId)) return json(res, 409, { error: 'تا پایان پاسخ فعلی صبر کنید' });

  const targetModel = conv.model || loadConfig().chatModel;
  const pairing = targetModel ? modelPairing(targetModel) : null;
  let targetMmproj = pairing ? (pairing.mmproj || conv.mmproj || '') : (conv.mmproj || '');
  if (pairing && pairing.mode === 'none') targetMmproj = '';
  if (!conv.model && !targetMmproj) targetMmproj = loadConfig().mmproj || '';
  const thinking = conv.thinking || 'off';
  const agent = conv.agent_id ? db.prepare('SELECT prompt, temperature FROM agents WHERE id = ?').get(conv.agent_id) : null;
  const wantVision = Array.isArray(images) && images.length > 0;
  if (wantVision && !targetMmproj) {
    return json(res, 400, { error: 'مدل این گفتگو تصویری نیست؛ در نوار مدل یک mmproj انتخاب کنید' });
  }
  const needSwap = !isChatModelLoaded(targetModel, targetMmproj);
  if (needSwap && activeChats > 0) return json(res, 409, { error: 'تا پایان پاسخ فعلی صبر کنید' });

  activeConversations.add(conversationId);
  try {
    return await streamChat(res, { conversationId, message, useRag, images, conv, targetModel, targetMmproj, thinking, agent, wantVision, needSwap });
  } finally {
    activeConversations.delete(conversationId);
  }
}

async function streamChat(res, { conversationId, message, useRag, images, conv, targetModel, targetMmproj, thinking, agent, wantVision, needSwap }) {
  const imageNames = [];
  if (wantVision) {
    if (images.length > 3) return json(res, 400, { error: 'حداکثر ۳ تصویر در هر پیام' });
    for (const dataUrl of images) {
      const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!m) return json(res, 400, { error: 'فرمت تصویر نامعتبر است' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 8 * 1024 * 1024) return json(res, 400, { error: 'حجم هر تصویر حداکثر ۸ مگابایت' });
      const name = `msg-${randomUUID()}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
      await fsp.writeFile(path.join(UPLOADS_DIR, name), buf);
      imageNames.push(name);
    }
  }

  activeChats++;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  const abort = new AbortController();
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) { clientGone = true; abort.abort(); }
  });
  const send = (event, data) => { if (!clientGone) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };

  try {
    send('model', { model: targetModel || loadConfig().chatModel, mmproj: targetMmproj, loading: needSwap });
    await ensureChatModel(targetModel, targetMmproj);
    if (clientGone) return;

    const now = Date.now();
    const savedUserMessage = db.prepare('INSERT INTO messages (conv_id, role, content, images, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(conversationId, 'user', message, imageNames.length ? JSON.stringify(imageNames) : null, now);
    send('user', { messageId: Number(savedUserMessage.lastInsertRowid) });
    if (conv.title === 'گفتگوی جدید') {
      db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(message.trim().slice(0, 45), conversationId);
    }
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);

    let sources = [];
    const docIds = attachedDocIds(conversationId);
    if (useRag && status().embedReady && docIds.length) {
      try { sources = await search(message, docIds); } catch (err) { console.error('search failed:', err.message); }
    }
    const history = db.prepare('SELECT role, content, images FROM messages WHERE conv_id = ? ORDER BY id').all(conversationId);
    const msgs = buildMessages(history, sources, agent);
    send('sources', sources.map((s, i) => ({ n: i + 1, docName: s.docName, content: s.content, score: s.score })));

    let full = '';
    let reasoning = '';
    let reasoningSeen = false;
    let usage = null;
    const genOpts = { signal: abort.signal, thinking };
    if (agent && agent.temperature != null) genOpts.temperature = agent.temperature;
    for await (const part of chatStream(msgs, genOpts)) {
      if (part.type === 'usage') {
        const u = part.usage || {};
        usage = {
          prompt_tokens: Number(u.prompt_tokens || 0),
          completion_tokens: Number(u.completion_tokens || 0),
          total_tokens: Number(u.total_tokens || 0),
        };
        if (!usage.total_tokens) usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
        send('usage', { ...usage, context: loadConfig().contextSize });
        continue;
      }
      if (part.type === 'reasoning') {
        reasoningSeen = true;
        reasoning += part.text;
        send('thinking', { delta: part.text });
        continue;
      }
      full += part.text;
      send('token', { delta: part.text });
    }

    if (!full && reasoningSeen && !abort.signal.aborted) {
      send('error', { error: 'مدل فقط مرحلهٔ تفکر را تولید کرد و به پاسخ نهایی نرسید؛ سطح تفکر را کمتر کنید یا سقف توکن پاسخ را در تنظیمات افزایش دهید.' });
    }

    let messageId = null;
    if (full) {
      const result = db.prepare('INSERT INTO messages (conv_id, role, content, reasoning, sources, prompt_tokens, completion_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(conversationId, 'assistant', full, reasoning || null, sources.length ? JSON.stringify(sources.map((s, i) => ({ n: i + 1, docName: s.docName, content: s.content, score: s.score }))) : null, usage ? usage.prompt_tokens : null, usage ? usage.completion_tokens : null, Date.now());
      messageId = Number(result.lastInsertRowid);
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), conversationId);
    }
    send('done', { messageId, usage });
  } catch (err) {
    send('error', { error: String(err.message || err) });
  } finally {
    activeChats--;
    if (!clientGone) res.end();
  }
}

function translationSystemPrompt(target) {
  return target === 'en'
    ? 'You are a precise technical translator. Translate the user text into fluent English. Preserve numbers, units, part numbers, names and technical terms. Output only the translation, without explanations.'
    : 'تو یک مترجم فنی دقیق هستی. متن کاربر را کامل و روان به فارسی ترجمه کن؛ اعداد، واحدها، شماره قطعات، نام‌ها و اصطلاحات فنی را حفظ کن. فقط ترجمه را برگردان و توضیح اضافه نده.';
}

async function translateChunk(text, target) {
  const maxTokens = Math.min(4096, Math.max(512, Math.ceil(text.length / 1.5)));
  const messages = [
    { role: 'system', content: translationSystemPrompt(target) },
    { role: 'user', content: text },
  ];
  let out = '';
  for await (const part of chatStream(messages, { temperature: 0.2, maxTokens, thinking: 'off' })) {
    if (part.type === 'token') out += part.text;
  }
  return out.trim();
}

async function runDocumentTranslation(doc, target, job) {
  activeChats++;
  try {
    const rows = db.prepare('SELECT idx, content FROM chunks WHERE doc_id = ? ORDER BY idx').all(doc.id);
    if (!rows.length) throw new Error('چانکی برای ترجمه یافت نشد');
    job.total = rows.length;
    const parts = [];
    for (let i = 0; i < rows.length; i++) {
      if (job.status !== 'running') break;
      const translated = await translateChunk(rows[i].content, target);
      if (!translated) throw new Error(`پاسخ خالی از مدل برای بخش ${i + 1}`);
      parts.push(translated);
      job.done = i + 1;
    }
    if (job.status !== 'running') return;
    const base = doc.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'document';
    const file = path.join(exportsDir(), `${base}-translation-${new Date().toISOString().slice(0, 10)}.txt`);
    const header = target === 'en' ? `Translation of ${doc.name}` : `ترجمهٔ ${doc.name}`;
    await fsp.writeFile(file, '\uFEFF' + header + '\n\n' + parts.join('\n\n---\n\n'), 'utf8');
    job.file = file;
    job.status = 'done';
    job.finishedAt = Date.now();
  } catch (err) {
    job.status = 'error';
    job.error = String(err.message || err).slice(0, 500);
    console.error('translation failed:', job.error);
  } finally {
    activeChats--;
  }
}

function safeSettings(user) {
  const c = loadConfig();
  const st = status();
  const out = {
    backend: c.backend, gpuLayers: c.gpuLayers, temperature: c.temperature,
    backendActive: st.backend, backendDir: st.backendDir, gpuBuild: st.gpuBuild, gpuName: st.gpuName, gpuNote: st.gpuNote,
    maxTokens: c.maxTokens, contextSize: c.contextSize, threads: c.threads,
    chatPort: c.chatPort, embedPort: c.embedPort, rerankPort: c.rerankPort,
    rerankReady: st.rerankReady, rerankModel: c.rerankModel, rerankEnabled: c.rerankEnabled,
    retentionDays: c.retentionDays, maxDocChunks: c.maxDocChunks,
    maxExtractChars: c.maxExtractChars, exportDir: c.exportDir,
    chatModel: c.chatModel, mmproj: c.mmproj, embedModel: c.embedModel, extraModelDirs: c.extraModelDirs || [],
    whisperModel: c.whisperModel, whisperLang: c.whisperLang, whisperPort: c.whisperPort, whisperThreads: c.whisperThreads,
    dataRoot: DATA_ROOT, appRoot: APP_ROOT,
  };
  if (user.role === 'admin') { out.apiKey = c.apiKey; out.host = c.host; out.port = c.port; }
  return out;
}

const SETTING_RULES = {
  backend: (v) => ['auto', 'cpu', 'gpu', 'cuda', 'vulkan'].includes(v) ? v : null,
  gpuLayers: (v) => Number.isInteger(v) && v >= 0 && v <= 999 ? v : null,
  temperature: (v) => typeof v === 'number' && v >= 0 && v <= 2 ? v : null,
  maxTokens: (v) => Number.isInteger(v) && v >= 64 && v <= 32768 ? v : null,
  contextSize: (v) => Number.isInteger(v) && v >= 512 && v <= 131072 ? v : null,
  threads: (v) => Number.isInteger(v) && v >= 1 && v <= 64 ? v : null,
  chatPort: (v) => Number.isInteger(v) && v >= 1024 && v <= 65535 ? v : null,
  embedPort: (v) => Number.isInteger(v) && v >= 1024 && v <= 65535 ? v : null,
  rerankPort: (v) => Number.isInteger(v) && v >= 1024 && v <= 65535 ? v : null,
  rerankEnabled: (v) => typeof v === 'boolean' ? v : null,
  retentionDays: (v) => Number.isInteger(v) && v >= 0 && v <= 3650 ? v : null,
  maxDocChunks: (v) => Number.isInteger(v) && v >= 10 && v <= 5000 ? v : null,
  maxExtractChars: (v) => Number.isInteger(v) && v >= 1000 && v <= 50000000 ? v : null,
  apiKey: (v) => typeof v === 'string' && v.length <= 200 ? v : null,
  exportDir: (v) => typeof v === 'string' && v.length > 0 && v.length <= 300 && !v.includes('..') ? v : null,
  host: (v) => typeof v === 'string' && /^[\w.:-]{1,100}$/.test(v) ? v : null,
  port: (v) => Number.isInteger(v) && v >= 1024 && v <= 65535 ? v : null,
  whisperModel: (v) => typeof v === 'string' && path.basename(v) === v && v.toLowerCase().endsWith('.bin') ? v : null,
  whisperLang: (v) => typeof v === 'string' && /^[a-z]{2,8}$/i.test(v) ? v : null,
  whisperPort: (v) => Number.isInteger(v) && v >= 1024 && v <= 65535 ? v : null,
  whisperThreads: (v) => Number.isInteger(v) && v >= 1 && v <= 64 ? v : null,
  extraModelDirs: (v) => Array.isArray(v) && v.length <= 10
    && v.every((d) => typeof d === 'string' && d.trim() && d.trim().length <= 300 && path.isAbsolute(d.trim()))
    ? [...new Set(v.map((d) => path.resolve(d.trim())))] : null,
};
const LLAMA_KEYS = ['backend', 'gpuLayers', 'contextSize', 'threads', 'apiKey', 'chatPort', 'embedPort'];
const RERANK_KEYS = ['rerankPort', 'rerankEnabled'];
const WHISPER_KEYS = ['whisperModel', 'whisperLang', 'whisperPort', 'whisperThreads'];

function dirSize(dir) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirSize(full);
      else total += fs.statSync(full).size;
    } catch {}
  }
  return total;
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function runRetention() {
  const days = loadConfig().retentionDays;
  if (!days || days <= 0) return 0;
  const cutoff = Date.now() - days * 86400000;
  const old = db.prepare('SELECT id FROM conversations WHERE updated_at < ?').all(cutoff);
  for (const r of old) deleteConversation(r.id);
  return old.length;
}

function cleanupStorage() {
  const referenced = new Set();
  for (const r of db.prepare('SELECT images FROM messages WHERE images IS NOT NULL').all()) {
    try { for (const n of JSON.parse(r.images)) referenced.add(n); } catch {}
  }
  for (const d of db.prepare('SELECT id, ext FROM documents').all()) referenced.add(`${d.id}.${d.ext}`);
  let removed = 0;
  try {
    for (const f of fs.readdirSync(UPLOADS_DIR)) {
      if (referenced.has(f)) continue;
      try {
        const fp = path.join(UPLOADS_DIR, f);
        if (fs.statSync(fp).isFile()) { fs.unlinkSync(fp); removed++; }
      } catch {}
    }
  } catch {}
  cleanSessions();
  const pruned = runRetention();
  try { db.exec('VACUUM'); } catch (err) { console.error('vacuum:', err.message); }
  invalidateVectorCache();
  return { removedFiles: removed, prunedConversations: pruned };
}

function deleteUserCascade(id) {
  const convs = db.prepare('SELECT id FROM conversations WHERE user_id = ?').all(id);
  for (const c of convs) unlinkImages(messageImageNames(c.id));
  db.prepare('DELETE FROM conversations WHERE user_id = ?').run(id);
  for (const d of db.prepare('SELECT id FROM documents WHERE user_id = ?').all(id)) {
    const job = translationJobs.get(d.id);
    if (job && job.file) fs.promises.unlink(job.file).catch(() => {});
    translationJobs.delete(d.id);
  }
  db.prepare('DELETE FROM documents WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  invalidateVectorCache();
}

async function handleAuth(req, res, p) {
  if (p === '/api/auth/me' && req.method === 'GET') {
    const user = sessionUser(parseCookie(req));
    return json(res, 200, { user: user || null, needsSetup: userCount() === 0 });
  }
  if (p === '/api/auth/setup' && req.method === 'POST') {
    if (userCount() > 0) return json(res, 409, { error: 'راه‌اندازی قبلاً انجام شده است' });
    const { username, password } = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const u = String(username || '').trim();
    if (!/^[\w.@-]{3,40}$/.test(u)) return json(res, 400, { error: 'نام کاربری باید ۳ تا ۴۰ نویسهٔ معتبر باشد' });
    if (typeof password !== 'string' || password.length < 6) return json(res, 400, { error: 'گذرواژه باید حداقل ۶ نویسه باشد' });
    const id = createUser(u, password, 'admin');
    claimOrphanedData(id);
    const token = createSession(id);
    res.setHeader('Set-Cookie', sessionCookie(token));
    return json(res, 201, { user: getUser(id) });
  }
  if (p === '/api/auth/login' && req.method === 'POST') {
    const { username, password } = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const key = `${req.socket.remoteAddress}:${String(username || '').toLowerCase()}`;
    if (!loginAllowed(key)) return json(res, 429, { error: 'تلاش‌های ناموفق زیاد؛ یک دقیقه صبر کنید' });
    const user = findUser(String(username || '').trim());
    if (!user || !verifyPassword(String(password || ''), user.pass_hash)) {
      recordFailure(key);
      return json(res, 401, { error: 'نام کاربری یا گذرواژه نادرست است' });
    }
    const token = createSession(user.id);
    res.setHeader('Set-Cookie', sessionCookie(token));
    return json(res, 200, { user: getUser(user.id) });
  }
  if (p === '/api/auth/logout' && req.method === 'POST') {
    destroySession(parseCookie(req));
    res.setHeader('Set-Cookie', sessionCookie('', true));
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'not found' });
}

async function serveStatic(res, p) {
  const filePath = path.normalize(path.join(PUBLIC_DIR, p === '/' ? 'index.html' : p));
  const rel = path.relative(PUBLIC_DIR, filePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403); return res.end(); }
  try {
    const data = await fsp.readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

async function route(req, res) {
  const url = new URL(req.url, `http://${currentHost}:${currentPort}`);
  const p = url.pathname;

  if (req.method !== 'GET' && req.method !== 'HEAD' && p.startsWith('/api/') && !sameOrigin(req)) {
    return json(res, 403, { error: 'درخواست از مبدأ نامعتبر رد شد' });
  }

  if (p.startsWith('/api/auth/')) return handleAuth(req, res, p);

  if (p === '/api/about' && req.method === 'GET') {
    return json(res, 200, {
      ...APP_INFO,
      credits: CREDITS,
      node: process.versions.node,
      platform: `${process.platform} ${process.arch}`,
    });
  }

  if (req.method === 'GET' && !p.startsWith('/api/') && !p.startsWith('/uploads/')) {
    return serveStatic(res, p);
  }

  const user = sessionUser(parseCookie(req));
  if (!user) return json(res, 401, { error: 'وارد نشده‌اید', needsSetup: userCount() === 0 });
  const isAdmin = user.role === 'admin';
  const adminOnly = () => { if (!isAdmin) { json(res, 403, { error: 'این عملیات مخصوص مدیر است' }); return false; } return true; };

  const uploadMatch = p.match(/^\/uploads\/(msg-[\w-]+\.(?:png|jpg|jpeg|webp))$/);
  if (uploadMatch && req.method === 'GET') {
    try {
      const data = await fsp.readFile(path.join(UPLOADS_DIR, uploadMatch[1]));
      const ext = path.extname(uploadMatch[1]).slice(1);
      res.writeHead(200, { 'Content-Type': `image/${ext === 'jpg' ? 'jpeg' : ext}` });
      res.end(data);
    } catch { res.writeHead(404); res.end(); }
    return;
  }

  if (p === '/api/status' && req.method === 'GET') {
    const docs = db.prepare("SELECT COUNT(*) AS n FROM documents WHERE status = 'ready' AND user_id = ?").get(user.id).n;
    return json(res, 200, { ...status(), ...whisperStatus(), documents: docs, contextSize: loadConfig().contextSize, user });
  }

  if (p === '/api/conversations' && req.method === 'GET') {
    const rows = db.prepare(`
      SELECT c.id, c.title, c.created_at, c.updated_at, c.model, c.mmproj, c.agent_id, c.thinking,
        (SELECT content FROM messages m WHERE m.conv_id = c.id ORDER BY m.id DESC LIMIT 1) AS preview
      FROM conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC
    `).all(user.id);
    return json(res, 200, rows);
  }
  if (p === '/api/conversations' && req.method === 'POST') {
    const id = randomUUID();
    const now = Date.now();
    let b = {};
    const raw = (await readBody(req, 65536)).toString('utf8');
    if (raw.trim()) { try { b = JSON.parse(raw); } catch { return json(res, 400, { error: 'درخواست نامعتبر است' }); } }
    let model = null, mmprojOverride, agentId = null;
    if (b.agentId) {
      if (!validAgentId(String(b.agentId))) return json(res, 400, { error: 'دستیار انتخاب‌شده معتبر نیست' });
      agentId = String(b.agentId);
      const ag = db.prepare('SELECT model, mmproj FROM agents WHERE id = ?').get(agentId);
      if (ag && ag.model) { model = ag.model; if (ag.mmproj) mmprojOverride = ag.mmproj; }
    }
    if (b.model) {
      if (!validModelName(String(b.model))) return json(res, 400, { error: 'فایل مدل نامعتبر است' });
      model = String(b.model);
      mmprojOverride = undefined;
    }
    if (b.mmproj) { if (!validMmprojName(String(b.mmproj))) return json(res, 400, { error: 'فایل mmproj نامعتبر است' }); mmprojOverride = String(b.mmproj); }
    if (!model) model = loadConfig().chatModel || null;
    let mmproj;
    if (mmprojOverride !== undefined) mmproj = mmprojOverride;
    else {
      mmproj = mmprojForModel(model);
      if (!mmproj && !b.agentId && !b.model) mmproj = loadConfig().mmproj || '';
    }
    const thinking = b.thinking === undefined ? 'off' : b.thinking;
    if (!validThinking(thinking)) return json(res, 400, { error: 'سطح تفکر نامعتبر است' });
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, user_id, model, mmproj, agent_id, thinking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'گفتگوی جدید', now, now, user.id, model, mmproj, agentId, thinking);
    return json(res, 201, { id, title: 'گفتگوی جدید', model, mmproj, agent_id: agentId, thinking });
  }

  const convDocsMatch = p.match(/^\/api\/conversations\/([\w-]+)\/documents$/);
  if (convDocsMatch) {
    const id = convDocsMatch[1];
    if (!ownedConv(id, user.id)) return json(res, 404, { error: 'گفتگو یافت نشد' });
    if (req.method === 'GET') return json(res, 200, { attached: attachedDocIds(id) });
    if (req.method === 'POST') {
      const { docId, attached } = JSON.parse((await readBody(req, 65536)).toString('utf8'));
      const doc = db.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').get(String(docId), user.id);
      if (!doc) return json(res, 404, { error: 'سند یافت نشد' });
      if (attached) db.prepare('INSERT OR IGNORE INTO conversation_documents (conv_id, doc_id) VALUES (?, ?)').run(id, docId);
      else db.prepare('DELETE FROM conversation_documents WHERE conv_id = ? AND doc_id = ?').run(id, docId);
      return json(res, 200, { attached: attachedDocIds(id) });
    }
  }

  const exportMatch = p.match(/^\/api\/conversations\/([\w-]+)\/export$/);
  if (exportMatch && req.method === 'GET') {
    const id = exportMatch[1];
    const conv = ownedConv(id, user.id);
    if (!conv) return json(res, 404, { error: 'گفتگو یافت نشد' });
    const messages = db.prepare('SELECT role, content FROM messages WHERE conv_id = ? ORDER BY id').all(id);
    const buffer = await conversationToDocx(conv.title, messages);
    const safeTitle = conv.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'conversation';
    const fileName = `${safeTitle}-${new Date().toISOString().slice(0, 10)}.docx`;
    try { await fsp.writeFile(path.join(exportsDir(), fileName), buffer); } catch (err) { console.error('export save:', err.message); }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="export.docx"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Content-Length': buffer.length,
    });
    res.end(buffer);
    return;
  }

  const convMatch = p.match(/^\/api\/conversations\/([\w-]+)$/);
  if (convMatch) {
    const id = convMatch[1];
    if (!ownedConv(id, user.id)) return json(res, 404, { error: 'گفتگو یافت نشد' });
    if (req.method === 'PATCH') {
      const b = JSON.parse((await readBody(req, 65536)).toString('utf8'));
      if (b.title !== undefined) {
        db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(String(b.title).slice(0, 80), id);
      }
      if (b.model !== undefined) {
        const m = b.model ? String(b.model) : null;
        if (m && !validModelName(m)) return json(res, 400, { error: 'فایل مدل نامعتبر است' });
        db.prepare('UPDATE conversations SET model = ? WHERE id = ?').run(m, id);
        if (b.mmproj === undefined) {
          db.prepare('UPDATE conversations SET mmproj = ? WHERE id = ?').run(m ? mmprojForModel(m) : '', id);
        }
      }
      if (b.mmproj !== undefined) {
        const mp = b.mmproj ? String(b.mmproj) : '';
        if (mp && !validMmprojName(mp)) return json(res, 400, { error: 'فایل mmproj نامعتبر است' });
        db.prepare('UPDATE conversations SET mmproj = ? WHERE id = ?').run(mp, id);
      }
      if (b.agentId !== undefined) {
        const agId = b.agentId ? String(b.agentId) : null;
        if (agId && !validAgentId(agId)) return json(res, 400, { error: 'دستیار انتخاب‌شده معتبر نیست' });
        db.prepare('UPDATE conversations SET agent_id = ? WHERE id = ?').run(agId, id);
        if (agId && b.model === undefined && b.mmproj === undefined) {
          const ag = db.prepare('SELECT model, mmproj FROM agents WHERE id = ?').get(agId);
          if (ag && ag.model) {
            const mmproj = ag.mmproj || mmprojForModel(ag.model);
            db.prepare('UPDATE conversations SET model = ?, mmproj = ? WHERE id = ?').run(ag.model, mmproj, id);
          }
        }
      }
      if (b.thinking !== undefined) {
        if (!validThinking(b.thinking)) return json(res, 400, { error: 'سطح تفکر نامعتبر است' });
        db.prepare('UPDATE conversations SET thinking = ? WHERE id = ?').run(b.thinking, id);
      }
      const updated = db.prepare('SELECT model, mmproj, agent_id, thinking FROM conversations WHERE id = ?').get(id);
      return json(res, 200, { ok: true, ...updated });
    }
    if (req.method === 'DELETE') {
      if (activeConversations.has(id)) return json(res, 409, { error: 'تا پایان پاسخ فعلی صبر کنید' });
      deleteConversation(id);
      return json(res, 200, { ok: true });
    }
  }

  const messageMatch = p.match(/^\/api\/conversations\/([\w-]+)\/messages\/(\d+)$/);
  if (messageMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const [, convId, messageId] = messageMatch;
    if (!ownedConv(convId, user.id)) return json(res, 404, { error: 'گفتگو یافت نشد' });
    if (activeConversations.has(convId)) return json(res, 409, { error: 'تا پایان پاسخ فعلی صبر کنید' });
    const message = db.prepare('SELECT role, images FROM messages WHERE id = ? AND conv_id = ?').get(messageId, convId);
    if (!message) return json(res, 404, { error: 'پیام یافت نشد' });
    if (req.method === 'PATCH') {
      if (message.role !== 'user') return json(res, 400, { error: 'فقط پیام‌های ارسالی قابل ویرایش هستند' });
      let body;
      try { body = JSON.parse((await readBody(req, 32 * 1024 * 1024)).toString('utf8')); }
      catch { return json(res, 400, { error: 'درخواست نامعتبر است' }); }
      if (typeof body?.content !== 'string' || !body.content.trim()) return json(res, 400, { error: 'متن پیام نباید خالی باشد' });
      if (activeConversations.has(convId)) return json(res, 409, { error: 'تا پایان پاسخ فعلی صبر کنید' });
      const result = db.prepare("UPDATE messages SET content = ? WHERE id = ? AND conv_id = ? AND role = 'user'").run(body.content.trim(), messageId, convId);
      if (!result.changes) return json(res, 404, { error: 'پیام یافت نشد' });
    } else {
      db.prepare('DELETE FROM messages WHERE id = ? AND conv_id = ?').run(messageId, convId);
      if (message.images) { try { unlinkImages(JSON.parse(message.images)); } catch {} }
    }
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), convId);
    return json(res, 200, { ok: true });
  }

  const msgsMatch = p.match(/^\/api\/conversations\/([\w-]+)\/messages$/);
  if (msgsMatch && req.method === 'GET') {
    if (!ownedConv(msgsMatch[1], user.id)) return json(res, 404, { error: 'گفتگو یافت نشد' });
    const rows = db.prepare('SELECT id, role, content, reasoning, sources, images, prompt_tokens, completion_tokens, created_at FROM messages WHERE conv_id = ? ORDER BY id').all(msgsMatch[1]);
    return json(res, 200, rows.map((r) => ({
      ...r,
      sources: r.sources ? JSON.parse(r.sources) : null,
      images: r.images ? JSON.parse(r.images) : null,
    })));
  }

  if (p === '/api/chat' && req.method === 'POST') {
    return handleChat(req, res, await readBody(req, 32 * 1024 * 1024), user);
  }

  if (p === '/api/transcribe' && req.method === 'POST') {
    const body = await readBody(req, 25 * 1024 * 1024);
    if (!body.length) return json(res, 400, { error: 'صدایی دریافت نشد' });
    try {
      const text = await transcribe(body);
      return json(res, 200, { text });
    } catch (err) {
      return json(res, 503, { error: String(err.message || err) });
    }
  }

  if (p === '/api/agents' && req.method === 'GET') {
    const rows = db.prepare('SELECT id, name, emoji, description, prompt, temperature, model, mmproj, builtin, created_at, updated_at FROM agents ORDER BY builtin DESC, created_at').all();
    return json(res, 200, rows);
  }
  if (p === '/api/agents' && req.method === 'POST') {
    if (!adminOnly()) return;
    const b = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const fields = cleanAgentFields(b, false);
    if (fields.error) return json(res, 400, { error: fields.error });
    const id = randomUUID();
    const now = Date.now();
    db.prepare('INSERT INTO agents (id, name, emoji, description, prompt, temperature, model, mmproj, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)')
      .run(id, fields.name, fields.emoji, fields.description, fields.prompt, fields.temperature, fields.model || null, fields.mmproj || '', now, now);
    return json(res, 201, { agent: db.prepare('SELECT * FROM agents WHERE id = ?').get(id) });
  }
  if (p === '/api/agents/profile' && req.method === 'POST') {
    if (!adminOnly()) return;
    const b = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const profile = AGENT_PROFILES[b.profile];
    if (!profile) return json(res, 400, { error: 'پروفایل نامعتبر است' });
    const missing = [];
    let updated = 0;
    for (const [id, preset] of Object.entries(profile)) {
      const exists = db.prepare('SELECT id FROM agents WHERE id = ?').get(id);
      if (!exists) continue;
      let model = null;
      let mmproj = '';
      if (preset.model) {
        if (resolveModelRef(preset.model)) model = preset.model;
        else missing.push(preset.model);
      }
      if (model) {
        if (preset.mmproj) {
          if (resolveModelRef(preset.mmproj)) mmproj = preset.mmproj;
          else missing.push(preset.mmproj);
        }
        if (!mmproj) mmproj = mmprojForModel(model);
      }
      db.prepare('UPDATE agents SET model = ?, mmproj = ?, updated_at = ? WHERE id = ?')
        .run(model, mmproj, Date.now(), id);
      updated++;
    }
    return json(res, 200, { ok: true, updated, missing: [...new Set(missing)] });
  }
  const agentMatch = p.match(/^\/api\/agents\/([\w-]+)$/);
  if (agentMatch) {
    const id = agentMatch[1];
    const existing = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    if (!existing) return json(res, 404, { error: 'دستیار یافت نشد' });
    if (req.method === 'PATCH') {
      if (!adminOnly()) return;
      const b = JSON.parse((await readBody(req, 65536)).toString('utf8'));
      const fields = cleanAgentFields(b, true);
      if (fields.error) return json(res, 400, { error: fields.error });
      const merged = { ...existing, ...fields, updated_at: Date.now() };
      db.prepare('UPDATE agents SET name = ?, emoji = ?, description = ?, prompt = ?, temperature = ?, model = ?, mmproj = ?, updated_at = ? WHERE id = ?')
        .run(merged.name, merged.emoji, merged.description, merged.prompt, merged.temperature, merged.model || null, merged.mmproj || '', merged.updated_at, id);
      return json(res, 200, { agent: db.prepare('SELECT * FROM agents WHERE id = ?').get(id) });
    }
    if (req.method === 'DELETE') {
      if (!adminOnly()) return;
      db.prepare('UPDATE conversations SET agent_id = NULL WHERE agent_id = ?').run(id);
      db.prepare('DELETE FROM agents WHERE id = ?').run(id);
      return json(res, 200, { ok: true });
    }
  }

  if (p === '/api/models' && req.method === 'GET') {
    const cfg = loadConfig();
    const files = listModels().map((f) => ({
      name: f.name, ref: f.ref, source: f.source, size: f.size,
      mmproj: f.mmproj, thinking: isThinkingModel(f.name),
      pairedMmproj: f.pairedMmproj || '', mmprojMode: f.mmprojMode || '',
    }));
    const st = status();
    return json(res, 200, { files, active: cfg.chatModel, activeMmproj: cfg.mmproj, backend: cfg.backend, activeBackend: st.backend, gpuBuild: st.gpuBuild, gpuNote: st.gpuNote, busy: activeChats > 0, isAdmin });
  }
  if (p === '/api/models/browse' && req.method === 'POST') {
    if (!adminOnly()) return;
    const b = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const kind = b.kind === 'folder' ? 'folder' : b.kind === 'file' ? 'file' : null;
    if (!kind) return json(res, 400, { error: 'نوع انتخاب نامعتبر است' });
    if (browseBusy) return json(res, 429, { error: 'یک پنجرهٔ انتخاب دیگر باز است' });
    browseBusy = true;
    try {
      const selected = await pickNativePath(kind);
      return json(res, 200, { path: selected });
    } catch (err) {
      return json(res, 500, { error: 'باز کردن پنجرهٔ انتخاب ناموفق بود: ' + String(err.message || err).slice(0, 200) });
    } finally {
      browseBusy = false;
    }
  }
  if (p === '/api/models/add' && req.method === 'POST') {
    if (!adminOnly()) return;
    const b = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const input = String(b.path || '').trim();
    if (!input || input.length > 400 || !path.isAbsolute(input)) {
      return json(res, 400, { error: 'یک مسیر مطلق معتبر وارد کنید' });
    }
    let stat;
    try { stat = fs.statSync(input); } catch { return json(res, 400, { error: 'این مسیر پیدا نشد' }); }
    const resolved = path.resolve(input);
    let dir, file = null;
    if (stat.isDirectory()) dir = resolved;
    else if (stat.isFile()) {
      if (!resolved.toLowerCase().endsWith('.gguf')) return json(res, 400, { error: 'فایل باید .gguf باشد' });
      if (/mmproj/i.test(path.basename(resolved))) return json(res, 400, { error: 'این فایل mmproj است؛ آن را به‌عنوان پروجکشن مدل انتخاب کنید' });
      dir = path.dirname(resolved);
      file = resolved;
    } else return json(res, 400, { error: 'مسیر باید فایل یا پوشه باشد' });
    let realDir;
    try { realDir = fs.realpathSync(dir); } catch { return json(res, 400, { error: 'دسترسی به این پوشه ممکن نیست' }); }
    const cfg = loadConfig();
    const dirs = (cfg.extraModelDirs || []).slice();
    const covered = [MODELS_DIR, ...dirs].some((d) => {
      try { return isUnder(fs.realpathSync(d), realDir); } catch { return false; }
    });
    if (!covered) {
      if (dirs.length >= 10) return json(res, 400, { error: 'حداکثر ۱۰ پوشهٔ مدل خارجی مجاز است' });
      saveConfig({ extraModelDirs: [...dirs, dir] });
      invalidateModelIndex();
    }
    const models = listModels().filter((f) => !f.mmproj);
    const realFile = file ? fs.realpathSync(file) : null;
    const added = file
      ? models.find((f) => { try { return fs.realpathSync(f.path) === realFile; } catch { return false; } })
      : models.find((f) => { try { return isUnder(realDir, fs.realpathSync(f.path)); } catch { return false; } });
    if (!added) {
      if (!covered) { saveConfig({ extraModelDirs: dirs }); invalidateModelIndex(); }
      return json(res, 400, { error: 'در این مسیر مدل GGUF معتبری پیدا نشد' });
    }
    return json(res, 201, { ok: true, ref: added.ref, name: added.name, dir });
  }
  if (p === '/api/models/select' && req.method === 'POST') {
    if (!adminOnly()) return;
    const { model, mmproj } = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    if (typeof model !== 'string' || !validModelName(model)) {
      return json(res, 400, { error: 'فایل مدل نامعتبر است' });
    }
    if (path.basename(model) === loadConfig().embedModel) return json(res, 400, { error: 'این فایل مدل امبدینگ است و برای چت مناسب نیست' });
    if (activeChats > 0) return json(res, 409, { error: 'تا پایان پاسخ فعلی صبر کنید' });
    const key = path.basename(model);
    const mapping = { ...(loadConfig().modelMmproj || {}) };
    for (const k of Object.keys(mapping)) if (k.toLowerCase() === key.toLowerCase()) delete mapping[k];
    if (mmproj === '__auto__' || mmproj == null) {
      // auto: find a projection next to the model (or none)
    } else if (mmproj === '__none__' || mmproj === '') {
      mapping[key] = '__none__';
    } else if (typeof mmproj === 'string' && validMmprojName(mmproj)) {
      mapping[key] = mmproj;
    } else {
      return json(res, 400, { error: 'فایل mmproj نامعتبر است' });
    }
    saveConfig({ modelMmproj: mapping });
    invalidateModelIndex();
    const effectiveMmproj = mmprojForModel(model);
    await switchChatModel(model, effectiveMmproj);
    return json(res, 200, { ok: true, mmproj: effectiveMmproj });
  }
  const modelDelMatch = p.match(/^\/api\/models\/(.+)$/);
  if (modelDelMatch && req.method === 'DELETE' && modelDelMatch[1] !== 'select' && modelDelMatch[1] !== 'add') {
    if (!adminOnly()) return;
    const name = path.basename(decodeURIComponent(modelDelMatch[1]));
    const target = path.join(MODELS_DIR, name);
    if (!fs.existsSync(target)) return json(res, 404, { error: 'یافت نشد' });
    const cfg = loadConfig();
    const realTarget = fs.realpathSync(target);
    const activePaths = [resolveModelRef(cfg.chatModel), resolveModelRef(cfg.mmproj)].filter(Boolean);
    if (activePaths.includes(realTarget)) return json(res, 409, { error: 'مدل فعال قابل حذف نیست' });
    await fsp.unlink(target);
    invalidateModelIndex();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/documents' && req.method === 'GET') {
    const rows = db.prepare('SELECT id, name, ext, size, chunks, status, error, created_at FROM documents WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
    return json(res, 200, rows.map((d) => {
      const job = translationJobs.get(d.id);
      return {
        ...d,
        translation: job ? {
          status: job.status, done: job.done, total: job.total, target: job.target,
          error: job.error || null, download: Boolean(job.file && job.status === 'done'),
        } : null,
      };
    }));
  }
  if (p === '/api/documents' && req.method === 'POST') {
    const name = url.searchParams.get('name') || 'file';
    const ext = supportedExt(name);
    if (!ext) return json(res, 415, { error: 'این نوع فایل پشتیبانی نمی‌شود' });
    const body = await readBody(req, 40 * 1024 * 1024);
    if (!body.length) return json(res, 400, { error: 'فایل خالی است' });
    const id = randomUUID();
    const filePath = path.join(UPLOADS_DIR, `${id}.${ext}`);
    await fsp.writeFile(filePath, body);
    db.prepare('INSERT INTO documents (id, name, ext, size, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, ext, body.length, Date.now(), user.id);
    json(res, 201, { id, status: 'processing' });
    waitForEmbed()
      .then(() => ingestDocument(id, filePath, name, ext))
      .catch((err) => {
        db.prepare("UPDATE documents SET status = 'error', error = ? WHERE id = ?")
          .run(String(err.message || err).slice(0, 500), id);
      });
    return;
  }
  const docRetryMatch = p.match(/^\/api\/documents\/([\w-]+)\/retry$/);
  if (docRetryMatch && req.method === 'POST') {
    const doc = db.prepare('SELECT id, name, ext, status FROM documents WHERE id = ? AND user_id = ?').get(docRetryMatch[1], user.id);
    if (!doc) return json(res, 404, { error: 'سند یافت نشد' });
    if (doc.status !== 'error') return json(res, 409, { error: 'فقط سندهای خطادار قابل تلاش دوباره هستند' });
    const filePath = path.join(UPLOADS_DIR, `${doc.id}.${doc.ext}`);
    if (!fs.existsSync(filePath)) return json(res, 409, { error: 'فایل اصلی این سند حفظ نشده است؛ آن را دوباره آپلود کنید' });
    db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(doc.id);
    db.prepare("UPDATE documents SET status = 'processing', error = NULL, chunks = 0 WHERE id = ?").run(doc.id);
    invalidateVectorCache();
    json(res, 202, { ok: true, status: 'processing' });
    waitForEmbed()
      .then(() => ingestDocument(doc.id, filePath, doc.name, doc.ext))
      .catch((err) => {
        db.prepare("UPDATE documents SET status = 'error', error = ? WHERE id = ?")
          .run(String(err.message || err).slice(0, 500), doc.id);
      });
    return;
  }
  const docTranslateMatch = p.match(/^\/api\/documents\/([\w-]+)\/translate$/);
  if (docTranslateMatch && req.method === 'POST') {
    const doc = db.prepare('SELECT id, name, ext, status FROM documents WHERE id = ? AND user_id = ?').get(docTranslateMatch[1], user.id);
    if (!doc) return json(res, 404, { error: 'سند یافت نشد' });
    if (doc.status !== 'ready') return json(res, 409, { error: 'سند هنوز آماده نیست یا در پردازش خطا داشته است' });
    const existing = translationJobs.get(doc.id);
    if (existing && existing.status === 'running') return json(res, 409, { error: 'ترجمهٔ این سند در حال انجام است' });
    if (!status().chatReady) return json(res, 503, { error: 'مدل چت هنوز آماده نیست' });
    const raw = (await readBody(req, 65536)).toString('utf8');
    let body = {};
    if (raw.trim()) { try { body = JSON.parse(raw); } catch {} }
    const target = body.target === 'en' ? 'en' : 'fa';
    const job = { status: 'running', done: 0, total: 0, target, startedAt: Date.now() };
    translationJobs.set(doc.id, job);
    runDocumentTranslation(doc, target, job).catch((err) => {
      job.status = 'error';
      job.error = String(err.message || err).slice(0, 500);
    });
    return json(res, 202, { ok: true, translation: { status: 'running', done: 0, total: 0, target } });
  }
  const docTrMatch = p.match(/^\/api\/documents\/([\w-]+)\/translation$/);
  if (docTrMatch && req.method === 'GET') {
    const doc = db.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').get(docTrMatch[1], user.id);
    if (!doc) return json(res, 404, { error: 'سند یافت نشد' });
    const job = translationJobs.get(doc.id);
    if (!job) return json(res, 404, { error: 'ترجمه‌ای برای این سند وجود ندارد' });
    return json(res, 200, {
      status: job.status, done: job.done, total: job.total, target: job.target,
      error: job.error || null, download: Boolean(job.file && job.status === 'done'),
    });
  }
  const docTrDownloadMatch = p.match(/^\/api\/documents\/([\w-]+)\/translation\/download$/);
  if (docTrDownloadMatch && req.method === 'GET') {
    const doc = db.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').get(docTrDownloadMatch[1], user.id);
    if (!doc) return json(res, 404, { error: 'سند یافت نشد' });
    const job = translationJobs.get(doc.id);
    if (!job || job.status !== 'done' || !job.file || !fs.existsSync(job.file)) {
      return json(res, 404, { error: 'فایل ترجمه آماده نیست' });
    }
    const data = await fsp.readFile(job.file);
    const fileName = path.basename(job.file);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="translation.txt"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Content-Length': data.length,
    });
    res.end(data);
    return;
  }
  const docMatch = p.match(/^\/api\/documents\/([\w-]+)$/);
  if (docMatch && req.method === 'DELETE') {
    const doc = db.prepare('SELECT id, ext FROM documents WHERE id = ? AND user_id = ?').get(docMatch[1], user.id);
    if (!doc) return json(res, 404, { error: 'سند یافت نشد' });
    const job = translationJobs.get(doc.id);
    if (job) {
      if (job.status === 'running') job.status = 'cancelled';
      if (job.file) fs.promises.unlink(job.file).catch(() => {});
    }
    translationJobs.delete(doc.id);
    db.prepare('DELETE FROM documents WHERE id = ?').run(doc.id);
    fs.promises.unlink(path.join(UPLOADS_DIR, `${doc.id}.${doc.ext}`)).catch(() => {});
    invalidateVectorCache();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/settings' && req.method === 'GET') {
    return json(res, 200, safeSettings(user));
  }
  if (p === '/api/settings' && req.method === 'POST') {
    if (!adminOnly()) return;
    const patch = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const clean = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!SETTING_RULES[k]) continue;
      const validated = SETTING_RULES[k](v);
      if (validated === null) return json(res, 400, { error: `مقدار نامعتبر برای ${k}` });
      clean[k] = validated;
    }
    const before = loadConfig();
    const newHost = ('host' in clean) ? clean.host : before.host;
    const newPort = ('port' in clean) ? clean.port : before.port;
    const bindChanged = newHost !== before.host || newPort !== before.port;
    saveConfig(clean);
    if ('extraModelDirs' in clean) invalidateModelIndex();
    const needsRestart = LLAMA_KEYS.some((k) => k in clean && clean[k] !== before[k]);
    if (needsRestart && activeChats === 0) restartLlama();
    else if (RERANK_KEYS.some((k) => k in clean && clean[k] !== before[k])) restartRerank();
    const whisperChanged = WHISPER_KEYS.some((k) => k in clean && clean[k] !== before[k]);
    if (whisperChanged) restartWhisper();
    if (bindChanged && activeChats === 0) {
      const portChanged = newPort !== before.port;
      if (portChanged) {
        const free = await testBind(newHost, newPort);
        if (!free) {
          saveConfig({ host: before.host, port: before.port });
          return json(res, 409, { error: 'آدرس یا پورت جدید قابل استفاده نیست (احتمالاً اشغال است). مقدار قبلی حفظ شد.' });
        }
      }
      json(res, 200, { ok: true, settings: safeSettings(user), restarted: needsRestart, rebind: { host: newHost, port: newPort } });
      setTimeout(() => { rebindServer(newHost, newPort).catch((err) => console.error('rebind:', err.message)); }, 400);
      return;
    }
    return json(res, 200, { ok: true, settings: safeSettings(user), restarted: needsRestart, bindPending: bindChanged });
  }

  if (p === '/api/users' && req.method === 'GET') {
    if (!adminOnly()) return;
    const rows = db.prepare(`
      SELECT u.id, u.username, u.role, u.created_at,
        (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id) AS conversations,
        (SELECT COUNT(*) FROM documents d WHERE d.user_id = u.id) AS documents
      FROM users u ORDER BY u.created_at
    `).all();
    return json(res, 200, rows);
  }
  if (p === '/api/users' && req.method === 'POST') {
    if (!adminOnly()) return;
    const { username, password, role } = JSON.parse((await readBody(req, 65536)).toString('utf8'));
    const u = String(username || '').trim();
    if (!/^[\w.@-]{3,40}$/.test(u)) return json(res, 400, { error: 'نام کاربری باید ۳ تا ۴۰ نویسهٔ معتبر باشد' });
    if (typeof password !== 'string' || password.length < 6) return json(res, 400, { error: 'گذرواژه باید حداقل ۶ نویسه باشد' });
    if (findUser(u)) return json(res, 409, { error: 'این نام کاربری وجود دارد' });
    const id = createUser(u, password, role === 'admin' ? 'admin' : 'user');
    return json(res, 201, { user: getUser(id) });
  }
  const userMatch = p.match(/^\/api\/users\/([\w-]+)$/);
  if (userMatch) {
    const id = userMatch[1];
    const target = getUser(id);
    if (!target) return json(res, 404, { error: 'کاربر یافت نشد' });
    if (req.method === 'DELETE') {
      if (!adminOnly()) return;
      if (id === user.id) return json(res, 400, { error: 'حذف حساب خودتان ممکن نیست' });
      deleteUserCascade(id);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'PATCH') {
      const body = JSON.parse((await readBody(req, 65536)).toString('utf8'));
      const isSelf = id === user.id;
      if (!isSelf && !isAdmin) return json(res, 403, { error: 'اجازهٔ ویرایش این کاربر را ندارید' });
      if (body.password !== undefined) {
        if (typeof body.password !== 'string' || body.password.length < 6) return json(res, 400, { error: 'گذرواژه باید حداقل ۶ نویسه باشد' });
        if (isSelf) {
          const full = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(id);
          if (!verifyPassword(String(body.currentPassword || ''), full.pass_hash)) return json(res, 400, { error: 'گذرواژهٔ فعلی نادرست است' });
        }
        db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(body.password), id);
      }
      if (body.role !== undefined && isAdmin && !isSelf) {
        db.prepare('UPDATE users SET role = ? WHERE id = ?').run(body.role === 'admin' ? 'admin' : 'user', id);
      }
      return json(res, 200, { user: getUser(id) });
    }
  }

  if (p === '/api/storage' && req.method === 'GET') {
    const dbSize = fileSize(path.join(DATA_ROOT, 'chat.db')) + fileSize(path.join(DATA_ROOT, 'chat.db-wal'));
    const out = {
      db: dbSize,
      uploads: dirSize(UPLOADS_DIR),
      models: dirSize(MODELS_DIR),
      internalModels: dirSize(INTERNAL_MODELS_DIR),
      exports: dirSize(exportsDir()),
      dataRoot: DATA_ROOT,
    };
    out.total = out.db + out.uploads + out.exports;
    if (isAdmin) {
      out.perUser = db.prepare(`
        SELECT u.username,
          (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id) AS conversations,
          (SELECT COUNT(*) FROM documents d WHERE d.user_id = u.id) AS documents,
          (SELECT COALESCE(SUM(size),0) FROM documents d WHERE d.user_id = u.id) AS docBytes
        FROM users u ORDER BY u.created_at
      `).all();
    }
    return json(res, 200, out);
  }
  if (p === '/api/storage/cleanup' && req.method === 'POST') {
    if (!adminOnly()) return;
    const result = cleanupStorage();
    return json(res, 200, { ok: true, ...result });
  }

  if (p === '/api/shutdown' && req.method === 'POST') {
    if (!adminOnly()) return;
    json(res, 200, { ok: true });
    shutdown();
    shutdownWhisper();
    setTimeout(() => process.exit(0), 400);
    return;
  }

  json(res, 404, { error: 'not found' });
}

async function waitForEmbed() {
  const deadline = Date.now() + 240000;
  while (!status().embedReady) {
    if (Date.now() > deadline) throw new Error('embedding model not ready');
    await new Promise((r) => setTimeout(r, 500));
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: String(err.message || err) });
    else res.end();
  });
});

let currentHost = HOST;
let currentPort = PORT;

function testBind(host, port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { probe.close(); } catch {} resolve(ok); };
    probe.once('error', () => finish(false));
    probe.once('listening', () => finish(true));
    probe.listen(port, host);
  });
}

function bind(host, port) {
  return new Promise((resolve, reject) => {
    const onErr = (err) => { server.removeListener('listening', onOk); reject(err); };
    const onOk = () => { server.removeListener('error', onErr); resolve(); };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(port, host);
  });
}

async function rebindServer(newHost, newPort) {
  if (newHost === currentHost && newPort === currentPort) return;
  const oldHost = currentHost, oldPort = currentPort;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    server.close(finish);
    try { server.closeAllConnections(); } catch {}
    setTimeout(finish, 1500);
  });
  try {
    await bind(newHost, newPort);
    currentHost = newHost; currentPort = newPort;
    console.log(`گپ‌یار rebound to http://${newHost}:${newPort}`);
  } catch (err) {
    console.error(`rebind to ${newHost}:${newPort} failed (${err.message}); reverting to ${oldHost}:${oldPort}`);
    try { await bind(oldHost, oldPort); currentHost = oldHost; currentPort = oldPort; saveConfig({ host: oldHost, port: oldPort }); } catch (e) { console.error('revert failed:', e.message); }
    throw err;
  }
}

function startup() {
  db.prepare("UPDATE documents SET status = 'error', error = 'پردازش ناتمام ماند؛ سند را دوباره آپلود کنید' WHERE status = 'processing'").run();
  cleanSessions();
  runRetention();
  setInterval(runRetention, 86400000).unref();
  console.log(`گپ‌یار running at http://${currentHost}:${currentPort} (data: ${DATA_ROOT})`);
  startLlama();
  startWhisper();
  spawn('cmd', ['/c', 'start', '', `http://${currentHost}:${currentPort}`], { stdio: 'ignore', detached: true }).unref();
}

bind(HOST, PORT).then(startup).catch((err) => {
  console.error(`server bind failed: ${err.message}`);
  shutdown(); shutdownWhisper();
  process.exit(1);
});

process.on('SIGINT', () => { shutdown(); shutdownWhisper(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); shutdownWhisper(); process.exit(0); });
process.on('exit', () => { shutdown(); shutdownWhisper(); });