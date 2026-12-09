const $ = (s) => document.querySelector(s);

const state = {
  user: null,
  isAdmin: false,
  conversations: [],
  activeId: null,
  messages: [],
  editingMessageId: null,
  streaming: false,
  abort: null,
  docs: [],
  attachedDocs: new Set(),
  status: { chatReady: false, embedReady: false, vision: false },
  docsPoll: null,
  pendingImages: [],
  models: null,
  selectedModel: null,
  settings: null,
  pendingModel: '',
  agents: [],
  pendingAgent: '',
  pendingThinking: 'off',
  showThinking: localStorage.getItem('gapyar-show-thinking') !== '0',
  voiceOut: false,
  recording: false,
  about: null,
  modelBusy: false,
  lastUsage: null,
};

const ICON_CHAT = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2C6.48 2 2 6.02 2 11c0 2.5 1.16 4.76 3.05 6.36L4 22l4.9-2.45c.98.26 2.02.45 3.1.45 5.52 0 10-4.02 10-9S17.52 2 12 2z"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>';

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function prettyModel(name) {
  if (!name) return '';
  const base = String(name).split(/[\\/]/).pop().replace(/\.gguf$/i, '');
  const quant = /^(UD|GGUF|Q\d.*|IQ\d.*|F16|F32|BF16|FP16|FP32|MXFP4.*|NVFP4.*)$/i;
  const kept = base.split('-').filter((p) => p && !quant.test(p));
  while (kept.length > 1 && /^\d{4,6}$/.test(kept[kept.length - 1])) kept.pop();
  return kept.join('-') || base;
}

function modelKey(ref) {
  return String(ref || '').split(/[\\/]/).pop().toLowerCase();
}

function sameModel(a, b) {
  return Boolean(a) && Boolean(b) && (a === b || modelKey(a) === modelKey(b));
}

function sourceLabel(f) {
  if (!f || !f.source || f.source === 'models') return '';
  return String(f.source).split(/[\\/]/).filter(Boolean).pop() || 'خارجی';
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function renderMath(tex, display) {
  if (window.katex) {
    try { return window.katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html' }); }
    catch {}
  }
  return '<code class="math-fallback">' + escapeHtml(tex) + '</code>';
}

function makeTableHtml(rows) {
  if (!rows.length) return '';
  const head = rows[0];
  let h = '<div class="table-wrap"><table><thead><tr>';
  for (const c of head) h += '<th>' + c + '</th>';
  h += '</tr></thead><tbody>';
  for (const r of rows.slice(1)) {
    h += '<tr>';
    for (let ci = 0; ci < head.length; ci++) h += '<td>' + (r[ci] || '') + '</td>';
    h += '</tr>';
  }
  return h + '</tbody></table></div>';
}

function renderMarkdown(src) {
  const stash = [];
  const put = (html) => { stash.push(html); return '\u0000' + (stash.length - 1) + '\u0000'; };
  src = src.replace(/```[\w-]*\n?([\s\S]*?)(?:```|$)/g, (m, code) => put('<pre><code>' + escapeHtml(code.replace(/\n$/, '')) + '</code></pre>'));
  src = src.replace(/\$\$([\s\S]+?)\$\$/g, (m, tex) => put(renderMath(tex.trim(), true)));
  src = src.replace(/`([^`\n]+)`/g, (m, code) => put('<code>' + escapeHtml(code) + '</code>'));
  src = src.replace(/\$([^$\n]+?)\$/g, (m, tex) => put(renderMath(tex.trim(), false)));

  let html = escapeHtml(src);
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  html = html.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  const lines = html.split('\n');
  const out = [];
  let para = [];
  const flush = () => { if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; } };
  const parseRow = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t) { flush(); i++; continue; }
    if (t.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flush();
      const rows = [parseRow(lines[i])];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) { rows.push(parseRow(lines[i])); i++; }
      out.push(makeTableHtml(rows));
      continue;
    }
    const h = t.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flush(); out.push('<h3>' + h[2] + '</h3>'); i++; continue; }
    if (/^\u0000\d+\u0000$/.test(t)) { flush(); out.push(t); i++; continue; }
    if (/^[-*]\s+/.test(t)) {
      flush();
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) { items.push('<li>' + lines[i].trim().replace(/^[-*]\s+/, '') + '</li>'); i++; }
      out.push('<ul>' + items.join('') + '</ul>');
      continue;
    }
    if (/^\d+[.)]\s+/.test(t)) {
      flush();
      const items = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) { items.push('<li>' + lines[i].trim().replace(/^\d+[.)]\s+/, '') + '</li>'); i++; }
      out.push('<ol>' + items.join('') + '</ol>');
      continue;
    }
    para.push(t);
    i++;
  }
  flush();
  html = out.join('\n');
  return html.replace(/\u0000(\d+)\u0000/g, (m, n) => stash[Number(n)]);
}

function faDate(ts) {
  return new Date(ts).toLocaleDateString('fa-IR', { month: 'short', day: 'numeric' }) +
    ' ' + new Date(ts).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
}

function faNum(n) {
  return Number(n || 0).toLocaleString('fa-IR');
}

function renderTokenMeter(usage) {
  const meter = $('#token-meter');
  if (!meter) return;
  const context = Number((usage && usage.context) || state.status.contextSize || 0);
  if (!context) { meter.hidden = true; return; }
  const prompt = Number((usage && usage.prompt_tokens) || 0);
  const completion = Number((usage && usage.completion_tokens) || 0);
  const total = Number((usage && usage.total_tokens) || (prompt + completion));
  meter.hidden = false;
  const fill = $('#token-meter-fill');
  if (usage && (prompt || completion || total)) {
    const remain = Math.max(0, context - total);
    $('#token-meter-text').textContent = `مصرف این پاسخ: ${faNum(total)} از ${faNum(context)} توکن · باقی‌مانده: ${faNum(remain)}`;
    const pct = Math.min(100, Math.round((total / context) * 100));
    fill.style.width = pct + '%';
    fill.className = pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : '';
  } else {
    $('#token-meter-text').textContent = `زمینهٔ مدل: ${faNum(context)} توکن`;
    fill.style.width = '0%';
    fill.className = '';
  }
}

function restoreTokenMeter() {
  const last = [...state.messages].reverse().find((m) => m.role === 'assistant'
    && (m.prompt_tokens != null || m.completion_tokens != null));
  state.lastUsage = last ? {
    prompt_tokens: Number(last.prompt_tokens || 0),
    completion_tokens: Number(last.completion_tokens || 0),
    total_tokens: Number(last.prompt_tokens || 0) + Number(last.completion_tokens || 0),
    context: state.status.contextSize,
  } : null;
  renderTokenMeter(state.lastUsage);
}

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  if (res.status === 401) {
    let data = {}; try { data = await res.json(); } catch {}
    if (state.user) { state.user = null; showAuth(false); }
    throw new Error(data.error || 'وارد نشده‌اید');
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  return res.json();
}

/* ---------- auth ---------- */

function showAuth(setup) {
  $('#auth-overlay').hidden = false;
  $('#login-form').hidden = setup;
  $('#setup-form').hidden = !setup;
  $('#login-error').textContent = '';
  $('#setup-error').textContent = '';
  setTimeout(() => (setup ? $('#setup-username') : $('#login-username')).focus(), 60);
}

function enterApp(user) {
  state.user = user;
  state.isAdmin = user.role === 'admin';
  document.body.classList.toggle('is-admin', state.isAdmin);
  $('#auth-overlay').hidden = true;
  $('#user-btn-name').textContent = user.username;
  $('#user-menu-name').textContent = user.username + (state.isAdmin ? ' (مدیر)' : '');
  if (innerWidth < 1100) $('#app').classList.add('docs-closed');
  loadConversations().then(async () => {
    await loadModels();
    await loadAgents();
    if (state.conversations.length) openConversation(state.conversations[0].id);
    else { renderMessages(); renderConvModelBar(); }
  });
  loadDocs();
  pollStatus();
}

async function bootstrap() {
  applyTheme(localStorage.getItem('gapyar-theme') ||
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  let me;
  try { me = await api('/api/auth/me'); }
  catch { showAuth(false); return; }
  if (me.needsSetup) showAuth(true);
  else if (me.user) enterApp(me.user);
  else showAuth(false);
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
  location.reload();
}

/* ---------- conversations ---------- */

async function loadConversations() {
  state.conversations = await api('/api/conversations');
  renderConvList();
}

function renderConvList() {
  const q = $('#conv-search').value.trim();
  const list = $('#conv-list');
  list.innerHTML = '';
  for (const c of state.conversations) {
    if (q && !c.title.includes(q) && !(c.preview || '').includes(q)) continue;
    const el = document.createElement('div');
    el.className = 'conv-item' + (c.id === state.activeId ? ' active' : '');
    el.innerHTML =
      '<div class="title"></div>' +
      '<div class="preview"></div>' +
      '<div class="date">' + faDate(c.updated_at) + '</div>' +
      '<div class="conv-actions">' +
        '<button class="rename" title="تغییر نام">' + ICON_EDIT + '</button>' +
        '<button class="del" title="حذف">' + ICON_TRASH + '</button>' +
      '</div>';
    el.querySelector('.title').textContent = c.title;
    el.querySelector('.preview').textContent = (c.preview || '').slice(0, 70);
    el.addEventListener('click', () => openConversation(c.id));
    el.querySelector('.rename').addEventListener('click', async (e) => {
      e.stopPropagation();
      const title = prompt('نام جدید گفتگو:', c.title);
      if (title && title.trim()) {
        await api('/api/conversations/' + c.id, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: title.trim() }),
        });
        await loadConversations();
        if (c.id === state.activeId) $('#chat-title').textContent = title.trim();
      }
    });
    el.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (c.id === state.activeId && state.streaming) { toast('تا پایان پاسخ فعلی صبر کنید'); return; }
      if (!confirm('این گفتگو برای همیشه حذف شود؟')) return;
      try {
        await api('/api/conversations/' + c.id, { method: 'DELETE' });
      } catch (err) { toast(err.message); return; }
      if (c.id === state.activeId) { state.activeId = null; state.messages = []; state.attachedDocs = new Set(); renderMessages(); renderDocs(); }
      await loadConversations();
    });
    list.appendChild(el);
  }
}

async function newConversation() {
  if (state.activeId && state.messages.length === 0) { $('#input').focus(); return; }
  const c = await api('/api/conversations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: state.pendingModel || undefined, agentId: state.pendingAgent || undefined, thinking: state.pendingThinking || undefined }),
  });
  state.activeId = c.id;
  state.pendingModel = ''; state.pendingAgent = ''; state.pendingThinking = 'off';
  state.messages = [];
  state.attachedDocs = new Set();
  $('#chat-title').textContent = c.title;
  renderMessages();
  renderDocs();
  await loadConversations();
  renderConvModelBar();
  $('#input').focus();
}

async function openConversation(id) {
  state.activeId = id;
  state.messages = await api('/api/conversations/' + id + '/messages');
  try {
    const r = await api('/api/conversations/' + id + '/documents');
    state.attachedDocs = new Set(r.attached);
  } catch { state.attachedDocs = new Set(); }
  const conv = state.conversations.find((c) => c.id === id);
  $('#chat-title').textContent = conv ? conv.title : '';
  renderMessages();
  renderConvList();
  renderDocs();
  renderConvModelBar();
  $('#app').classList.remove('conv-open');
  updateBackdrop();
}

/* ---------- messages ---------- */

function renderMessages() {
  state.editingMessageId = null;
  const box = $('#messages');
  box.innerHTML = '';
  if (!state.messages.length) {
    box.innerHTML =
      '<div class="empty-state">' +
        '<svg class="logo" viewBox="0 0 24 24"><path fill="currentColor" d="M12 2C6.48 2 2 6.02 2 11c0 2.5 1.16 4.76 3.05 6.36L4 22l4.9-2.45c.98.26 2.02.45 3.1.45 5.52 0 10-4.02 10-9S17.52 2 12 2z"/></svg>' +
        '<h2>سلام! من گپ‌یار هستم</h2>' +
        '<p>یک دستیار کاملاً آفلاین که روی رایانهٔ خودت اجرا می‌شود. سؤال بپرس، یا اسنادت را در پنل کناری اضافه کن و تیک بزن تا در این گفتگو از روی آن‌ها پاسخ بدهم. هیچ داده‌ای از این رایانه خارج نمی‌شود.</p>' +
        '<div class="suggestions">' +
          '<button>یک داستان کوتاه دربارهٔ پاییز بنویس</button>' +
          '<button>تفاوت list و tuple در پایتون چیست؟</button>' +
          '<button>فرمول بهاسکار را با LaTeX نشان بده</button>' +
        '</div>' +
      '</div>';
    box.querySelectorAll('.suggestions button').forEach((b) => {
      b.addEventListener('click', () => { $('#input').value = b.textContent; $('#input').focus(); });
    });
    state.lastUsage = null;
    renderTokenMeter(null);
    return;
  }
  for (const m of state.messages) appendMessageEl(m);
  box.scrollTop = box.scrollHeight;
  restoreTokenMeter();
}

function appendMessageEl(m) {
  const el = document.createElement('div');
  el.className = 'msg ' + m.role;
  if (m.role === 'user') {
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (m.images && m.images.length) {
      const row = document.createElement('div');
      row.className = 'msg-images';
      for (const name of m.images) {
        const img = document.createElement('img');
        img.src = name.startsWith('data:') ? name : '/uploads/' + name;
        row.appendChild(img);
      }
      bubble.appendChild(row);
    }
    bubble.appendChild(document.createTextNode(m.content));
    el.appendChild(bubble);
  } else {
    el.innerHTML = '<div class="who">' + ICON_CHAT + 'گپ‌یار</div><div class="body"></div>';
    const body = el.querySelector('.body');
    if (m.reasoning) el.insertBefore(makeThinkingBlock(m.reasoning, false), body);
    body.innerHTML = renderMarkdown(m.content);
    if (m.sources && m.sources.length) {
      const row = document.createElement('div');
      row.className = 'sources-row';
      for (const s of m.sources) {
        const chip = document.createElement('button');
        chip.className = 'source-chip';
        chip.textContent = '[' + s.n + '] ' + s.docName;
        chip.title = s.content.slice(0, 200);
        chip.addEventListener('click', () => showSources(m.sources, s.n));
        row.appendChild(chip);
      }
      el.appendChild(row);
    }
    if (m.prompt_tokens != null || m.completion_tokens != null) {
      const prompt = Number(m.prompt_tokens || 0);
      const completion = Number(m.completion_tokens || 0);
      const meta = document.createElement('div');
      meta.className = 'msg-usage';
      meta.textContent = `مصرف: ${faNum(prompt + completion)} توکن (${faNum(prompt)} پرامپت + ${faNum(completion)} پاسخ)`;
      el.appendChild(meta);
    }
  }
  if (m.id) appendMessageActions(el, m);
  $('#messages').appendChild(el);
  return el;
}

function renderMessagesAtPosition() {
  const top = $('#messages').scrollTop;
  renderMessages();
  $('#messages').scrollTop = top;
}

function appendMessageActions(el, message) {
  const actions = document.createElement('div');
  actions.className = 'message-actions';
  if (message.role === 'user') {
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'message-action edit-message';
    edit.title = 'ویرایش پیام';
    edit.setAttribute('aria-label', edit.title);
    edit.innerHTML = ICON_EDIT;
    edit.disabled = state.streaming;
    edit.addEventListener('click', () => editMessage(el, message));
    actions.appendChild(edit);
  }
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'message-action delete-message';
  del.title = 'حذف پیام';
  del.setAttribute('aria-label', del.title);
  del.innerHTML = ICON_TRASH;
  del.disabled = state.streaming;
  del.addEventListener('click', async () => {
    if (state.streaming || state.editingMessageId) return;
    if (!confirm('این پیام برای همیشه حذف شود؟ پیام‌های دیگر حذف نمی‌شوند.')) return;
    const convId = state.activeId;
    del.disabled = true;
    try {
      await api('/api/conversations/' + convId + '/messages/' + message.id, { method: 'DELETE' });
      if (state.activeId === convId) {
        state.messages = state.messages.filter((m) => m.id !== message.id);
        renderMessagesAtPosition();
      }
      await loadConversations();
    } catch (err) { toast(err.message); del.disabled = false; }
  });
  actions.appendChild(del);
  el.appendChild(actions);
}

function editMessage(el, message) {
  if (state.streaming || state.editingMessageId) return;
  state.editingMessageId = message.id;
  const convId = state.activeId;
  const bubble = el.querySelector('.bubble');
  const actions = el.querySelector('.message-actions');
  bubble.hidden = true;
  actions.hidden = true;
  const form = document.createElement('form');
  form.className = 'message-editor';
  form.innerHTML = '<textarea aria-label="متن پیام" rows="3"></textarea>' +
    '<p>پاسخ‌های بعدی تغییر نمی‌کنند و تصاویر پیوست حفظ می‌شوند.</p>' +
    '<div class="message-editor-buttons"><button type="button" class="cancel-edit">انصراف</button><button type="submit" class="save-edit">ذخیره</button></div>';
  const input = form.querySelector('textarea');
  input.value = message.content;
  const cancel = () => {
    state.editingMessageId = null;
    form.remove();
    bubble.hidden = false;
    actions.hidden = false;
  };
  form.querySelector('.cancel-edit').addEventListener('click', cancel);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); cancel(); }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const content = input.value.trim();
    if (!content) { toast('متن پیام نباید خالی باشد'); input.focus(); return; }
    const save = form.querySelector('.save-edit');
    const cancelButton = form.querySelector('.cancel-edit');
    save.disabled = true;
    cancelButton.disabled = true;
    input.disabled = true;
    try {
      await api('/api/conversations/' + convId + '/messages/' + message.id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
      });
      if (state.activeId === convId) {
        message.content = content;
        renderMessagesAtPosition();
      }
      await loadConversations();
    } catch (err) { toast(err.message); save.disabled = false; cancelButton.disabled = false; input.disabled = false; }
  });
  el.insertBefore(form, actions);
  input.focus();
}

function nearBottom() {
  const box = $('#messages');
  return box.scrollHeight - box.scrollTop - box.clientHeight < 120;
}

async function sendMessage() {
  const text = $('#input').value.trim();
  if (state.editingMessageId) { toast('ابتدا ویرایش پیام را ذخیره یا لغو کنید'); return; }
  if (!text || state.streaming) return;
  if (!state.status.chatReady) { alert('مدل هنوز در حال بارگذاری است؛ چند لحظه صبر کنید.'); return; }
  if (state.attachedDocs.size && /(ترجمه|translate)/i.test(text)) {
    toast('برای ترجمهٔ کامل فایل، از دکمهٔ «ترجمه» کنار سند در تب اسناد استفاده کنید.');
  }
  if (!state.activeId) {
    const c = await api('/api/conversations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: state.pendingModel || undefined, agentId: state.pendingAgent || undefined, thinking: state.pendingThinking || undefined }),
    });
    state.activeId = c.id;
    state.conversations.unshift({ id: c.id, title: c.title, model: c.model || null, mmproj: c.mmproj || '', agent_id: c.agent_id || null, thinking: c.thinking || 'off', created_at: Date.now(), updated_at: Date.now(), preview: '' });
    state.pendingModel = ''; state.pendingAgent = ''; state.pendingThinking = 'off';
    state.messages = [];
    state.attachedDocs = new Set();
    renderDocs();
    renderConvModelBar();
  }
  $('#input').value = '';
  $('#input').style.height = 'auto';
  const sentImages = state.pendingImages.slice();
  clearAttachments();
  const userMsg = { role: 'user', content: text, images: sentImages.length ? sentImages : null };
  state.messages.push(userMsg);
  if (state.messages.length === 1) renderMessages(); else appendMessageEl(userMsg);
  const userEl = $('#messages').lastElementChild;
  const conversationId = state.activeId;
  $('#messages').scrollTop = $('#messages').scrollHeight;

  setStreaming(true);
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.innerHTML = '<div class="who">' + ICON_CHAT + 'گپ‌یار</div><div class="body"></div>';
  const body = el.querySelector('.body');
  body.innerHTML = '<span class="cursor"></span>';
  $('#messages').appendChild(el);
  $('#messages').scrollTop = $('#messages').scrollHeight;

  let full = '';
  let reasoningText = '';
  let thinkEl = null;
  let thinkTextEl = null;
  let sources = [];
  let usage = null;
  let assistantMessageId = null;
  let errMsg = null;
  let aborted = false;
  let streamingDone = false;
  let paintTimer = null;
  const buildThink = () => {
    if (thinkEl) return;
    thinkEl = document.createElement('details');
    thinkEl.className = 'thinking-block streaming';
    thinkEl.open = true;
    thinkEl.hidden = !state.showThinking;
    const sum = document.createElement('summary');
    const sp = document.createElement('span');
    sp.className = 'spinner';
    sum.append(sp, document.createTextNode('در حال فکر کردن…'));
    thinkTextEl = document.createElement('div');
    thinkTextEl.className = 'thinking-text';
    thinkEl.append(sum, thinkTextEl);
    el.insertBefore(thinkEl, body);
  };
  liveThink = {
    applyPref: () => {
      if (!thinkEl) return;
      thinkEl.hidden = !state.showThinking;
      if (!full) body.innerHTML = state.showThinking ? '' : '<span class="muted">در حال فکر کردن…</span> <span class="cursor"></span>';
    },
  };
  const paintStream = () => {
    if (streamingDone || paintTimer) return;
    paintTimer = setTimeout(() => {
      paintTimer = null;
      if (streamingDone) return;
      body.innerHTML = renderMarkdown(full);
      const caret = document.createElement('span');
      caret.className = 'cursor';
      const last = body.lastElementChild;
      (last && /^(P|LI|H3|H4|PRE)$/.test(last.tagName) ? last : body).appendChild(caret);
      if (nearBottom()) $('#messages').scrollTop = $('#messages').scrollHeight;
    }, 50);
  };
  state.abort = new AbortController();
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId,
        message: text,
        useRag: $('#rag-toggle').checked,
        images: sentImages.length ? sentImages : undefined,
      }),
      signal: state.abort.signal,
    });
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).error || msg; } catch {}
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split('\n\n');
      buffer = events.pop();
      for (const ev of events) {
        let name = 'message', data = '';
        for (const line of ev.split('\n')) {
          if (line.startsWith('event:')) name = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        const payload = JSON.parse(data);
        if (name === 'model') {
          if (payload.loading) body.innerHTML = '<span class="muted">در حال بارگذاری مدل این گفتگو…</span> <span class="cursor"></span>';
        } else if (name === 'user') userMsg.id = payload.messageId;
        else if (name === 'done') {
          assistantMessageId = payload.messageId;
          if (!usage && payload.usage) {
            usage = { ...payload.usage, context: state.status.contextSize };
            state.lastUsage = usage;
            renderTokenMeter(usage);
          }
        } else if (name === 'sources') sources = payload;
        else if (name === 'usage') {
          usage = payload;
          state.lastUsage = usage;
          renderTokenMeter(usage);
        }
        else if (name === 'thinking') {
          reasoningText += payload.delta;
          buildThink();
          thinkTextEl.textContent = reasoningText;
          thinkEl.hidden = !state.showThinking;
          if (state.showThinking) { if (!full) body.innerHTML = ''; }
          else if (!full) body.innerHTML = '<span class="muted">در حال فکر کردن…</span> <span class="cursor"></span>';
          if (nearBottom()) $('#messages').scrollTop = $('#messages').scrollHeight;
        } else if (name === 'token') {
          if (thinkEl && thinkEl.classList.contains('streaming')) {
            thinkEl.classList.remove('streaming');
            thinkEl.querySelector('summary').textContent = 'تفکر مدل';
            thinkEl.open = false;
          }
          full += payload.delta;
          paintStream();
        } else if (name === 'error') errMsg = payload.error;
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') aborted = true;
    else errMsg = String(err.message || err);
  }

  streamingDone = true;
  if (paintTimer) { clearTimeout(paintTimer); paintTimer = null; }
  if (thinkEl && thinkEl.classList.contains('streaming')) {
    thinkEl.classList.remove('streaming');
    thinkEl.querySelector('summary').textContent = 'تفکر مدل';
    thinkEl.open = false;
  }
  body.innerHTML = full
    ? renderMarkdown(full)
    : aborted ? '<span class="muted">متوقف شد.</span>' : '<span class="muted">پاسخی دریافت نشد.</span>';
  liveThink = null;
  if (sources.length && full) {
    const row = document.createElement('div');
    row.className = 'sources-row';
    for (const s of sources) {
      const chip = document.createElement('button');
      chip.className = 'source-chip';
      chip.textContent = '[' + s.n + '] ' + s.docName;
      chip.addEventListener('click', () => showSources(sources, s.n));
      row.appendChild(chip);
    }
    el.appendChild(row);
  }
  if (errMsg) {
    const e = document.createElement('div');
    e.className = 'msg-error';
    e.textContent = 'خطا: ' + errMsg;
    el.appendChild(e);
  }
  state.lastUsage = usage;
  renderTokenMeter(usage);
  if (usage) {
    const meta = document.createElement('div');
    meta.className = 'msg-usage';
    meta.textContent = `مصرف: ${faNum(usage.total_tokens)} توکن (${faNum(usage.prompt_tokens)} پرامپت + ${faNum(usage.completion_tokens)} پاسخ)`;
    el.appendChild(meta);
  }
  const assistantMsg = {
    id: assistantMessageId, role: 'assistant', content: full, reasoning: reasoningText || null,
    sources: sources.length ? sources : null,
    prompt_tokens: usage ? usage.prompt_tokens : null,
    completion_tokens: usage ? usage.completion_tokens : null,
  };
  if (state.activeId === conversationId && el.isConnected) {
    state.messages.push(assistantMsg);
    if (userMsg.id && userEl.isConnected) appendMessageActions(userEl, userMsg);
    if (assistantMsg.id) appendMessageActions(el, assistantMsg);
  }
  setStreaming(false);
  if (state.activeId === conversationId && !el.isConnected) await openConversation(conversationId);
  if (state.voiceOut && full) speak(full);
  await loadConversations();
  const conv = state.conversations.find((c) => c.id === state.activeId);
  if (conv) $('#chat-title').textContent = conv.title;
}

function setStreaming(on) {
  state.streaming = on;
  document.querySelectorAll('.message-action').forEach((button) => { button.disabled = on; });
  $('#send').hidden = on;
  $('#stop').hidden = !on;
  $('#send').disabled = !state.status.chatReady;
}

/* ---------- documents ---------- */

async function loadDocs() {
  state.docs = await api('/api/documents');
  renderDocs();
  const busy = state.docs.some((d) => d.status === 'processing'
    || (d.translation && d.translation.status === 'running'));
  if (busy && !state.docsPoll) {
    state.docsPoll = setInterval(loadDocs, 1500);
  } else if (!busy && state.docsPoll) {
    clearInterval(state.docsPoll);
    state.docsPoll = null;
  }
}

function miniButton(label, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mini';
  button.textContent = label;
  button.addEventListener('click', (e) => { e.stopPropagation(); handler(); });
  return button;
}

async function startTranslation(doc) {
  const target = (prompt('زبان مقصد ترجمه (fa = فارسی، en = انگلیسی):', 'fa') || '').trim().toLowerCase();
  if (target !== 'fa' && target !== 'en') return;
  try {
    await api('/api/documents/' + doc.id + '/translate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target }),
    });
    await loadDocs();
  } catch (err) {
    alert('خطا: ' + err.message);
  }
}

async function retryDocument(doc) {
  try {
    await api('/api/documents/' + doc.id + '/retry', { method: 'POST' });
    await loadDocs();
  } catch (err) {
    alert('خطا: ' + err.message);
  }
}

function renderDocs() {
  const list = $('#doc-list');
  list.innerHTML = '';
  for (const d of state.docs) {
    const el = document.createElement('div');
    const attached = state.attachedDocs.has(d.id);
    el.className = 'doc-item' + (attached ? ' attached' : '');
    const size = d.size > 1048576 ? (d.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(d.size / 1024)) + ' KB';
    let meta;
    if (d.status === 'processing') meta = '<span class="spinner"></span> در حال پردازش… (' + d.chunks + ' بخش)';
    else if (d.status === 'error') meta = '<span class="err">خطا: ' + escapeHtml(d.error || 'نامشخص') + '</span>';
    else {
      meta = size + ' · ' + d.chunks + ' بخش';
      if (d.translation) {
        if (d.translation.status === 'running') {
          meta += ' · <span class="spinner"></span> ترجمه ' + (d.translation.total ? d.translation.done + '/' + d.translation.total : 'در حال آماده‌سازی…');
        } else if (d.translation.status === 'done') {
          meta += ' · ترجمه آماده';
        } else if (d.translation.status === 'error') {
          meta += ' · <span class="err">خطای ترجمه</span>';
        }
      }
    }
    el.innerHTML =
      '<input type="checkbox" class="doc-attach" title="افزودن/حذف از این گفتگو"' + (attached ? ' checked' : '') + (state.activeId ? '' : ' disabled') + '>' +
      '<div class="ext">' + escapeHtml(d.ext) + '</div>' +
      '<div class="info"><div class="name"></div><div class="meta">' + meta + '</div></div>' +
      '<div class="doc-actions"></div>' +
      '<button class="del" title="حذف سند">' + ICON_TRASH + '</button>';
    el.querySelector('.name').textContent = d.name;
    el.querySelector('.doc-attach').addEventListener('change', (e) => toggleDocAttachment(d.id, e.target.checked));
    const actions = el.querySelector('.doc-actions');
    if (d.status === 'error') {
      actions.appendChild(miniButton('تلاش دوباره', () => retryDocument(d)));
    } else if (d.status === 'ready') {
      if (d.translation && d.translation.status === 'running') {
        // progress is shown in meta
      } else if (d.translation && d.translation.status === 'done' && d.translation.download) {
        actions.appendChild(miniButton('دانلود ترجمه', () => window.open('/api/documents/' + d.id + '/translation/download', '_blank')));
      } else {
        actions.appendChild(miniButton(d.translation && d.translation.status === 'error' ? 'ترجمهٔ دوباره' : 'ترجمه', () => startTranslation(d)));
      }
    }
    el.querySelector('.del').addEventListener('click', async () => {
      if (!confirm('سند «' + d.name + '» حذف شود؟')) return;
      await api('/api/documents/' + d.id, { method: 'DELETE' });
      state.attachedDocs.delete(d.id);
      await loadDocs();
    });
    list.appendChild(el);
  }
}

async function toggleDocAttachment(docId, attached) {
  if (!state.activeId) { renderDocs(); return; }
  try {
    const r = await api('/api/conversations/' + state.activeId + '/documents', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docId, attached }),
    });
    state.attachedDocs = new Set(r.attached);
  } catch (err) { alert(err.message); }
  renderDocs();
}

async function uploadFiles(files) {
  for (const file of files) {
    try {
      await api('/api/documents?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
    } catch (err) {
      alert('خطا در آپلود «' + file.name + '»: ' + err.message);
    }
  }
  await loadDocs();
}

async function uploadToChat(files) {
  const list = [...files];
  if (!list.length) return;
  if (!state.activeId) {
    const c = await api('/api/conversations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: state.pendingModel || undefined, agentId: state.pendingAgent || undefined, thinking: state.pendingThinking || undefined }),
    });
    state.activeId = c.id;
    state.conversations.unshift({ id: c.id, title: c.title, model: c.model || null, mmproj: c.mmproj || '', agent_id: c.agent_id || null, thinking: c.thinking || 'off', created_at: Date.now(), updated_at: Date.now(), preview: '' });
    state.pendingModel = ''; state.pendingAgent = ''; state.pendingThinking = 'off';
    state.messages = []; state.attachedDocs = new Set();
    $('#chat-title').textContent = c.title;
    renderMessages(); renderConvModelBar();
    await loadConversations();
  }
  let added = 0;
  for (const file of list) {
    try {
      const r = await api('/api/documents?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
      await api('/api/conversations/' + state.activeId + '/documents', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: r.id, attached: true }),
      });
      state.attachedDocs.add(r.id);
      added++;
    } catch (err) {
      toast('خطا در «' + file.name + '»: ' + err.message);
    }
  }
  await loadDocs();
  renderDocs();
  if (added) toast(added + ' سند به این گفتگو اضافه شد');
}

/* ---------- export ---------- */

async function exportConversation() {
  if (!state.activeId || !state.messages.length) { alert('ابتدا یک گفتگو دارای پیام باز کنید.'); return; }
  try {
    const res = await fetch('/api/conversations/' + state.activeId + '/export');
    if (!res.ok) { let m = 'خطا'; try { m = (await res.json()).error; } catch {} throw new Error(m); }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    let fname = 'conversation.docx';
    const star = /filename\*=UTF-8''([^;]+)/.exec(cd);
    if (star) fname = decodeURIComponent(star[1]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fname;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) { alert('خطا در خروجی Word: ' + err.message); }
}

/* ---------- models ---------- */

async function loadModels() {
  state.models = await api('/api/models');
  if (!state.selectedModel) state.selectedModel = state.models.active;
  renderModels();
  populateConvModelSelects();
  renderConvModelBar();
}

function populateConvModelSelects() {
  const m = state.models;
  if (!m) return;
  const modelSel = $('#conv-model');
  modelSel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = 'پیش‌فرض · ' + prettyModel(m.active);
  modelSel.appendChild(def);
  for (const f of m.files.filter((x) => !x.mmproj)) {
    const opt = document.createElement('option');
    opt.value = f.ref;
    const src = sourceLabel(f);
    opt.textContent = prettyModel(f.name) + (src ? ' — ' + src : '');
    opt.title = f.ref;
    modelSel.appendChild(opt);
  }
}

function currentConv() {
  return state.conversations.find((c) => c.id === state.activeId) || null;
}

/* ---------- agents / skills (per conversation) ---------- */

async function loadAgents() {
  try { state.agents = await api('/api/agents'); } catch { state.agents = []; }
  populateConvAgentSelect();
  renderAgentBadge();
}

function populateConvAgentSelect() {
  const sel = $('#conv-agent');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = '🧭 دستیار عمومی';
  sel.appendChild(def);
  for (const a of state.agents) {
    const opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = `${a.emoji} ${a.name}`;
    opt.title = a.description || a.name;
    sel.appendChild(opt);
  }
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : '';
}

function activeAgentId() {
  const conv = currentConv();
  return conv ? (conv.agent_id || '') : state.pendingAgent;
}

function renderAgentBadge() {
  const badge = $('#agent-badge');
  if (!badge) return;
  const a = state.agents.find((x) => x.id === activeAgentId());
  if (a) {
    badge.hidden = false;
    badge.textContent = `${a.emoji} ${a.name}`;
    badge.title = a.description || a.name;
  } else {
    badge.hidden = true;
  }
}

async function saveConvAgent() {
  const agentId = $('#conv-agent').value;
  if (!state.activeId) {
    state.pendingAgent = agentId;
    const a = state.agents.find((x) => x.id === agentId);
    if (a && a.model) state.pendingModel = a.model;
    $('#conv-model-note').textContent = agentId ? 'نقش و مدل پیشنهادی برای گفتگوی جدید اعمال می‌شود' : '';
    renderConvModelBar();
    return;
  }
  try {
    const r = await api('/api/conversations/' + state.activeId, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agentId || null }),
    });
    const conv = currentConv();
    if (conv) {
      conv.agent_id = agentId || null;
      if (r.model !== undefined) conv.model = r.model;
      if (r.mmproj !== undefined) conv.mmproj = r.mmproj;
    }
    state.lastUsage = null;
    renderTokenMeter(null);
    $('#conv-model-note').textContent = agentId ? 'نقش و مدل پیشنهادی اعمال شد' : '';
    renderConvModelBar();
  } catch (err) {
    toast('خطا: ' + err.message);
    renderConvModelBar();
  }
}

function renderConvModelBar() {
  const conv = currentConv();
  const model = conv ? (conv.model || '') : state.pendingModel;
  const modelSel = $('#conv-model');
  const modelOpt = [...modelSel.options].find((o) => sameModel(o.value, model));
  modelSel.value = modelOpt ? modelOpt.value : '';
  const agentSel = $('#conv-agent');
  const agent = activeAgentId();
  agentSel.value = [...agentSel.options].some((o) => o.value === agent) ? agent : '';
  $('#conv-model-note').textContent = '';
  renderAgentBadge();
  updateVisionUI();
  renderThinkingUI();
}

async function saveConvModel() {
  const model = $('#conv-model').value;
  if (!state.activeId) {
    state.pendingModel = model;
    $('#conv-model-note').textContent = model ? 'برای گفتگوی جدید اعمال می‌شود' : '';
    updateVisionUI();
    renderThinkingUI();
    return;
  }
  try {
    const r = await api('/api/conversations/' + state.activeId, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model || null }),
    });
    const conv = currentConv();
    if (conv) { conv.model = r.model !== undefined ? r.model : (model || null); conv.mmproj = r.mmproj || ''; }
    state.lastUsage = null;
    renderTokenMeter(null);
    $('#conv-model-note').textContent = model ? 'با ارسال بعدی اعمال می‌شود' : '';
    updateVisionUI();
    renderThinkingUI();
  } catch (err) {
    toast('خطا: ' + err.message);
    renderConvModelBar();
  }
}

function modelEntry(ref) {
  if (!state.models || !ref) return null;
  return state.models.files.find((f) => !f.mmproj && sameModel(f.ref, ref)) || null;
}

function currentVisionOn() {
  const conv = currentConv();
  const model = conv ? (conv.model || (state.models && state.models.active)) : (state.pendingModel || (state.models && state.models.active));
  const entry = modelEntry(model);
  if (entry) {
    if (entry.mmprojMode === 'none') return false;
    return Boolean(entry.pairedMmproj || (conv && conv.mmproj));
  }
  if (conv) return Boolean(conv.mmproj);
  return Boolean(state.status.vision);
}

function updateVisionUI() {
  const vision = currentVisionOn();
  $('#attach').hidden = !vision;
  if (!vision && state.pendingImages.length) clearAttachments();
}

function currentModelName() {
  const conv = currentConv();
  const fallback = (state.models && state.models.active) || '';
  return conv ? (conv.model || fallback) : (state.pendingModel || fallback);
}

function modelThinkingCapable(name) {
  if (!name) return false;
  if (state.models) {
    const f = state.models.files.find((x) => !x.mmproj && sameModel(x.ref, name));
    if (f) return Boolean(f.thinking);
  }
  const n = String(name).split(/[\\/]/).pop().toLowerCase();
  return /qwen3|deepseek|reason|thinking|magistral|qwq|(^|[^a-z])r1([^0-9]|$)/.test(n);
}

function renderThinkingToggle() {
  const btn = $('#thinking-view');
  if (!btn) return;
  btn.classList.toggle('active', state.showThinking);
  btn.title = state.showThinking ? 'نمایش تفکر مدل: روشن' : 'نمایش تفکر مدل: خاموش';
}

function renderThinkingUI() {
  const sel = $('#conv-thinking');
  if (!sel) return;
  const capable = modelThinkingCapable(currentModelName());
  sel.hidden = false;
  sel.classList.toggle('thinking-unsupported', !capable);
  sel.title = capable
    ? 'سطح تفکر مدل'
    : 'این مدل احتمالاً تفکر را پشتیبانی نمی‌کند؛ تنظیم برای مدل‌های Qwen3/DeepSeek-R1/Thinking اعمال می‌شود.';
  const conv = currentConv();
  const level = conv ? (conv.thinking || 'off') : state.pendingThinking;
  sel.value = [...sel.options].some((o) => o.value === level) ? level : 'off';
  renderThinkingToggle();
}

let liveThink = null;

function makeThinkingBlock(text, open) {
  const d = document.createElement('details');
  d.className = 'thinking-block';
  d.hidden = !state.showThinking;
  if (open) d.open = true;
  const s = document.createElement('summary');
  s.textContent = 'تفکر مدل';
  const p = document.createElement('div');
  p.className = 'thinking-text';
  p.textContent = text;
  d.append(s, p);
  return d;
}

function toggleThinkingView() {
  state.showThinking = !state.showThinking;
  localStorage.setItem('gapyar-show-thinking', state.showThinking ? '1' : '0');
  renderThinkingToggle();
  for (const el of document.querySelectorAll('.thinking-block')) el.hidden = !state.showThinking;
  if (liveThink) liveThink.applyPref();
}

async function saveConvThinking() {
  const level = $('#conv-thinking').value;
  if (!state.activeId) {
    state.pendingThinking = level;
    $('#conv-model-note').textContent = 'سطح تفکر برای گفتگوی جدید اعمال می‌شود';
    return;
  }
  try {
    await api('/api/conversations/' + state.activeId, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thinking: level }),
    });
    const conv = currentConv();
    if (conv) conv.thinking = level;
    $('#conv-model-note').textContent = 'سطح تفکر با ارسال بعدی اعمال می‌شود';
  } catch (err) {
    toast('خطا: ' + err.message);
    renderThinkingUI();
  }
}

function renderModels() {
  if (!state.models) return;
  const m = state.models;
  const engine = m.activeBackend === 'gpu'
    ? 'GPU ' + (m.gpuBuild === 'cuda' ? 'CUDA' : m.gpuBuild === 'vulkan' ? 'Vulkan' : '')
    : 'CPU';
  const activeEntry = modelEntry(m.active);
  const activeVision = m.activeMmproj || (activeEntry && activeEntry.pairedMmproj);
  $('#model-current').textContent = 'پیش‌فرض گفتگوهای جدید: ' + prettyModel(m.active) + (activeVision ? ' + تصویری' : '') + ' · موتور فعال: ' + engine.trim() + (m.gpuNote ? ' — ' + m.gpuNote : '');
  $('#model-admin-controls').hidden = !m.isAdmin;
  $('#model-steps').hidden = !m.isAdmin;
  const applyBtn = $('#model-apply');
  if (applyBtn) {
    applyBtn.disabled = state.modelBusy;
    applyBtn.textContent = state.modelBusy ? 'در حال بارگذاری…' : 'انتخاب و بارگذاری مدل';
  }
  const list = $('#model-list');
  list.innerHTML = '';
  const models = m.files.filter((x) => !x.mmproj).sort((a, b) => {
    const aa = sameModel(a.ref, m.active);
    const bb = sameModel(b.ref, m.active);
    if (aa !== bb) return aa ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const f of models) {
    const selected = sameModel(f.ref, state.selectedModel);
    const active = sameModel(f.ref, m.active);
    const src = sourceLabel(f);
    const el = document.createElement('div');
    el.className = 'model-item' + (selected ? ' selected' : '');
    const size = (f.size / 1073741824).toFixed(1) + ' GB';
    el.innerHTML =
      (m.isAdmin ? '<input type="radio" name="model"' + (selected ? ' checked' : '') + '>' : '') +
      '<div class="info"><div class="name"></div><div class="meta">' + size + (active ? ' · فعال' : '') + (f.pairedMmproj ? ' · تصویری' : '') + (src ? ' · ' + escapeHtml(src) : '') + '</div></div>' +
      (m.isAdmin && !active ? '<button class="load" title="انتخاب و بارگذاری این مدل"' + (state.modelBusy ? ' disabled' : '') + '>بارگذاری</button>' : '') +
      (m.isAdmin && f.source === 'models' && !active ? '<button class="del" title="حذف فایل">' + ICON_TRASH + '</button>' : '');
    el.querySelector('.name').textContent = prettyModel(f.name);
    el.querySelector('.name').title = f.ref;
    if (m.isAdmin) {
      el.addEventListener('click', () => {
        if (state.modelBusy) return;
        state.selectedModel = f.ref;
        renderModels();
      });
      const load = el.querySelector('.load');
      if (load) load.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (state.modelBusy) return;
        state.selectedModel = f.ref;
        renderModels();
        await applyModel();
      });
      const del = el.querySelector('.del');
      if (del) del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm('فایل مدل «' + f.name + '» حذف شود؟')) return;
        await api('/api/models/' + encodeURIComponent(f.name), { method: 'DELETE' });
        if (sameModel(state.selectedModel, f.ref)) state.selectedModel = m.active;
        await loadModels();
      });
    }
    list.appendChild(el);
  }
  renderMmprojChoice(m);
}

function renderMmprojChoice(m) {
  const sel = $('#mmproj-select');
  if (!sel) return;
  sel.disabled = state.modelBusy;
  const entry = modelEntry(state.selectedModel || m.active);
  const selectedEl = $('#model-selected');
  if (selectedEl) {
    selectedEl.textContent = entry
      ? 'مدل انتخاب‌شده: ' + prettyModel(entry.name) + (sourceLabel(entry) ? ' — ' + sourceLabel(entry) : '')
      : 'برای شروع، یک مدل را از فهرست پایین انتخاب کنید.';
  }
  sel.innerHTML = '';
  const auto = document.createElement('option');
  auto.value = '__auto__';
  auto.textContent = 'خودکار' + (entry && entry.mmprojMode === 'auto' && entry.pairedMmproj ? ' — ' + prettyModel(entry.pairedMmproj) : '');
  sel.appendChild(auto);
  const none = document.createElement('option');
  none.value = '__none__';
  none.textContent = 'بدون تصویر';
  sel.appendChild(none);
  for (const f of m.files.filter((x) => x.mmproj)) {
    const opt = document.createElement('option');
    opt.value = f.ref;
    opt.textContent = f.name + (sourceLabel(f) ? ' — ' + sourceLabel(f) : '');
    sel.appendChild(opt);
  }
  if (entry && entry.mmprojMode === 'none') {
    sel.value = '__none__';
  } else if (entry && entry.mmprojMode === 'explicit' && entry.pairedMmproj) {
    if (![...sel.options].some((o) => o.value === entry.pairedMmproj)) {
      const opt = document.createElement('option');
      opt.value = entry.pairedMmproj;
      opt.textContent = entry.pairedMmproj;
      sel.appendChild(opt);
    }
    sel.value = entry.pairedMmproj;
  } else {
    sel.value = '__auto__';
  }
  const hint = $('#mmproj-hint');
  if (hint) {
    if (!entry) hint.textContent = 'برای دیدن وضعیت تصویری، یک مدل را از فهرست پایین انتخاب کنید.';
    else if (entry.pairedMmproj) hint.textContent = (entry.mmprojMode === 'auto' ? 'جفت‌شدهٔ خودکار: ' : 'انتخاب‌شده: ') + entry.pairedMmproj;
    else hint.textContent = 'برای این مدل پروجکشن تصویری فعال نیست.';
  }
}

async function applyModel() {
  if (state.modelBusy || !state.models) return;
  const model = state.selectedModel || state.models.active;
  if (!model) return;
  const choice = $('#mmproj-select') ? $('#mmproj-select').value : '__auto__';
  state.modelBusy = true;
  renderModels();
  const status = $('#model-load-status');
  const text = $('#model-load-text');
  const started = Date.now();
  if (status) status.hidden = false;
  const tick = () => {
    if (text) text.textContent = `در حال بارگذاری مدل… (${Math.round((Date.now() - started) / 1000)} ثانیه)`;
  };
  tick();
  const timer = setInterval(tick, 1000);
  try {
    const r = await api('/api/models/select', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, mmproj: choice }),
    });
    state.selectedModel = null;
    await loadModels();
    toast('مدل بارگذاری شد' + (r.mmproj ? ' · حالت تصویری فعال' : ''));
  } catch (err) {
    alert('خطا: ' + err.message);
  } finally {
    clearInterval(timer);
    if (status) status.hidden = true;
    state.modelBusy = false;
    renderModels();
    renderTokenMeter(state.lastUsage);
  }
}

async function addModelByPath() {
  const input = $('#model-path');
  const value = input.value.trim();
  if (!value) { input.focus(); return; }
  const btn = $('#model-add-path');
  btn.disabled = true;
  try {
    const r = await api('/api/models/add', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: value }),
    });
    input.value = '';
    await loadModels();
    state.selectedModel = r.ref;
    renderModels();
    toast('مدل اضافه شد: ' + prettyModel(r.name));
  } catch (err) {
    alert('خطا: ' + err.message);
  }
  btn.disabled = false;
}

async function browseModel(kind) {
  const btn = kind === 'folder' ? $('#model-browse-folder') : $('#model-browse-file');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'در انتظار انتخاب…';
  try {
    const r = await api('/api/models/browse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind }),
    });
    if (!r.path) { toast('انتخابی انجام نشد'); return; }
    $('#model-path').value = r.path;
    await addModelByPath();
  } catch (err) {
    alert('خطا: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ---------- image attachments ---------- */

function addImages(files) {
  for (const file of files) {
    if (state.pendingImages.length >= 3) { alert('حداکثر ۳ تصویر'); break; }
    if (file.size > 8 * 1024 * 1024) { alert('حجم «' + file.name + '» بیش از ۸ مگابایت است'); continue; }
    const reader = new FileReader();
    reader.onload = () => { state.pendingImages.push(reader.result); renderAttachments(); };
    reader.readAsDataURL(file);
  }
}

function renderAttachments() {
  const box = $('#attach-previews');
  box.innerHTML = '';
  box.hidden = !state.pendingImages.length;
  state.pendingImages.forEach((url, i) => {
    const t = document.createElement('div');
    t.className = 'thumb';
    t.innerHTML = '<img><button class="remove">×</button>';
    t.querySelector('img').src = url;
    t.querySelector('.remove').addEventListener('click', () => { state.pendingImages.splice(i, 1); renderAttachments(); });
    box.appendChild(t);
  });
}

function clearAttachments() {
  state.pendingImages = [];
  renderAttachments();
}

/* ---------- voice: speech-to-text + read-aloud ---------- */

const rec = { ctx: null, stream: null, proc: null, source: null, chunks: [], active: false };

function micSupported() {
  return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (window.AudioContext || window.webkitAudioContext));
}

function ttsSupported() { return 'speechSynthesis' in window; }

async function toggleRecording() {
  if (state.recording) { stopRecording(true); return; }
  if (!state.status.whisperReady) { toast('موتور صوتی هنوز آماده نیست؛ کمی صبر کنید'); return; }
  if (!micSupported()) { toast('مرورگر شما ضبط صدا را پشتیبانی نمی‌کند'); return; }
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch {
    toast('دسترسی به میکروفون داده نشد');
    return;
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  rec.ctx = new Ctx();
  if (rec.ctx.state === 'suspended') await rec.ctx.resume();
  rec.source = rec.ctx.createMediaStreamSource(rec.stream);
  rec.proc = rec.ctx.createScriptProcessor(4096, 1, 1);
  rec.chunks = [];
  rec.proc.onaudioprocess = (e) => { if (rec.active) rec.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
  rec.source.connect(rec.proc);
  rec.proc.connect(rec.ctx.destination);
  rec.active = true;
  state.recording = true;
  $('#mic').classList.add('recording');
  $('#rec-text').textContent = 'در حال ضبط… برای پایان و ارسال دوباره بزنید';
  $('#rec-banner').hidden = false;
}

function stopRecording(send) {
  if (!state.recording) return;
  rec.active = false;
  state.recording = false;
  $('#mic').classList.remove('recording');
  $('#rec-banner').hidden = true;
  const ctx = rec.ctx;
  const sampleRate = ctx ? ctx.sampleRate : 48000;
  const chunks = rec.chunks;
  try { rec.proc.disconnect(); rec.source.disconnect(); } catch {}
  rec.chunks = [];
  if (rec.stream) rec.stream.getTracks().forEach((t) => t.stop());
  if (ctx) ctx.close().catch(() => {});
  rec.ctx = null; rec.stream = null; rec.proc = null; rec.source = null;
  if (!send) return;
  const total = chunks.reduce((n, c) => n + c.length, 0);
  if (total < sampleRate * 0.3) { toast('صدایی ضبط نشد'); return; }
  const pcm = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { pcm.set(c, off); off += c.length; }
  transcribe(encodeWav16k(pcm, sampleRate));
}

function encodeWav16k(samples, srcRate) {
  const ratio = srcRate / 16000;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = pos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  const buf = new ArrayBuffer(44 + out.length * 2);
  const v = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); v.setUint32(4, 36 + out.length * 2, true); ws(8, 'WAVE');
  ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  ws(36, 'data'); v.setUint32(40, out.length * 2, true);
  let o = 44;
  for (let i = 0; i < out.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, out[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

async function transcribe(wavBuffer) {
  $('#mic').disabled = true;
  $('#rec-text').textContent = 'در حال تبدیل گفتار به متن…';
  $('#rec-banner').hidden = false;
  try {
    const res = await fetch('/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wavBuffer });
    if (!res.ok) { let m = 'خطا'; try { m = (await res.json()).error; } catch {} throw new Error(m); }
    const data = await res.json();
    const text = (data.text || '').trim();
    if (!text) { toast('چیزی تشخیص داده نشد؛ دوباره تلاش کنید'); return; }
    $('#input').value = ($('#input').value ? $('#input').value + ' ' : '') + text;
    $('#input').dispatchEvent(new Event('input'));
    $('#input').focus();
    sendMessage();
  } catch (err) {
    toast('خطای تشخیص گفتار: ' + err.message);
  } finally {
    $('#mic').disabled = false;
    $('#rec-banner').hidden = true;
  }
}

function pickVoice() {
  const voices = window.speechSynthesis.getVoices();
  return voices.find((v) => /^fa/i.test(v.lang)) || voices.find((v) => v.default) || voices[0] || null;
}

function speak(text) {
  if (!ttsSupported()) return;
  const clean = text.replace(/```[\s\S]*?```/g, ' ').replace(/[#*`>|_$\\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(clean);
  const v = pickVoice();
  if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'fa-IR';
  u.rate = 1; u.pitch = 1;
  window.speechSynthesis.speak(u);
}

function toggleVoiceOut() {
  if (!ttsSupported()) { toast('مرورگر شما خواندن صوتی را پشتیبانی نمی‌کند'); return; }
  state.voiceOut = !state.voiceOut;
  $('#voice-out').classList.toggle('active', state.voiceOut);
  if (!state.voiceOut) window.speechSynthesis.cancel();
  toast(state.voiceOut ? 'خواندن پاسخ‌ها با صدا روشن شد' : 'خواندن صوتی خاموش شد');
}

/* ---------- sources panel ---------- */

function showSources(sources, highlight) {
  $('#app').classList.remove('docs-closed');
  updateBackdrop();
  switchTab('sources');
  const list = $('#source-list');
  list.innerHTML = '';
  for (const s of sources) {
    const card = document.createElement('div');
    card.className = 'source-card' + (s.n === highlight ? ' highlight' : '');
    card.innerHTML =
      '<div class="head"><span class="n">' + s.n + '</span><span class="doc"></span>' +
      '<span class="score">' + Math.round(s.score * 100) + '٪</span></div>' +
      '<div class="text"></div>';
    card.querySelector('.doc').textContent = s.docName;
    card.querySelector('.text').textContent = s.content;
    list.appendChild(card);
    if (s.n === highlight) setTimeout(() => card.scrollIntoView({ block: 'nearest' }), 50);
  }
}

function switchTab(tab) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $('#tab-docs').hidden = tab !== 'docs';
  $('#tab-sources').hidden = tab !== 'sources';
  $('#tab-models').hidden = tab !== 'models';
  if (tab === 'models') loadModels();
}

/* ---------- settings ---------- */

async function openSettings(tab = 'general') {
  $('#settings-modal').hidden = false;
  try { state.settings = await api('/api/settings'); } catch (err) { alert(err.message); return; }
  switchStab(tab);
}

function switchStab(tab) {
  document.querySelectorAll('.stab').forEach((t) => t.classList.toggle('active', t.dataset.stab === tab));
  ['general', 'agents', 'account', 'users', 'storage', 'about'].forEach((k) => { $('#stab-' + k).hidden = k !== tab; });
  if (tab === 'general') renderGeneralSettings();
  else if (tab === 'agents') renderAgentsAdmin();
  else if (tab === 'account') renderAccount();
  else if (tab === 'users') loadUsers();
  else if (tab === 'storage') loadStorage();
  else if (tab === 'about') renderAbout();
}

function renderGeneralSettings() {
  const s = state.settings;
  if (!s) return;
  const dis = state.isAdmin ? '' : ' disabled';
  const backendLabels = { auto: 'خودکار', cpu: 'CPU (bin-cpu)', gpu: 'GPU (خودکار)', cuda: 'GPU — CUDA (bin-cuda)', vulkan: 'GPU — Vulkan (bin-vulkan)' };
  const backendOpts = ['auto', 'cpu', 'gpu', 'cuda', 'vulkan']
    .map((v) => `<option value="${v}"${v === s.backend ? ' selected' : ''}>${backendLabels[v]}</option>`).join('');
  const engineState = s.backendActive === 'gpu'
    ? `فعال: ${s.gpuBuild === 'cuda' ? 'CUDA' : s.gpuBuild === 'vulkan' ? 'Vulkan' : 'GPU'}${s.backendDir ? ' (' + escapeHtml(s.backendDir) + ')' : ''}`
    : `فعال: CPU${s.backendDir ? ' (' + escapeHtml(s.backendDir) + ')' : ''}`;
  const engineDetail = [s.gpuName, s.gpuNote].filter(Boolean).map(escapeHtml).join(' · ');
  $('#stab-general').innerHTML = `
    <div class="set-section-title">مدل و موتور</div>
    <div class="set-field"><label>مدل چت فعال</label><input value="${escapeHtml(s.chatModel)}" disabled><div class="hint">برای تغییر مدل به تب «مدل‌ها» در پنل کناری بروید.</div></div>
    <div class="set-field"><label>پوشه‌های مدل خارجی (هر خط یک مسیر کامل)</label><textarea id="set-extraModelDirs" rows="3" placeholder="E:\AI-Models"${dis}>${escapeHtml((s.extraModelDirs || []).join('\n'))}</textarea><div class="hint">مدل‌های GGUF این پوشه‌ها (تا دو سطح زیرپوشه) بدون کپی در لیست مدل‌ها دیده می‌شوند.</div></div>
    <div class="set-row">
      <div class="set-field"><label>موتور اجرا (backend)</label><select id="set-backend"${dis}>${backendOpts}</select><div class="hint">${engineState}${engineDetail ? ' — ' + engineDetail : ''}</div></div>
      <div class="set-field"><label>لایه‌های GPU (ngl)</label><input id="set-gpuLayers" type="number" value="${s.gpuLayers}"${dis}><div class="hint">۹۹ یعنی همهٔ لایه‌ها؛ اگر حافظه کافی نبود کمتر کنید. فایل‌های llama.cpp را در پوشه‌های bin-cpu (CPU)، bin-cuda (NVIDIA) و bin-vulkan (سایر کارت‌ها) قرار دهید.</div></div>
    </div>
    <div class="set-section-title">تولید پاسخ</div>
    <div class="set-row">
      <div class="set-field"><label>دما (temperature)</label><input id="set-temperature" type="number" step="0.1" min="0" max="2" value="${s.temperature}"${dis}></div>
      <div class="set-field"><label>حداکثر توکن پاسخ</label><input id="set-maxTokens" type="number" value="${s.maxTokens}"${dis}></div>
    </div>
    <div class="set-row">
      <div class="set-field"><label>اندازهٔ زمینه (context)</label><input id="set-contextSize" type="number" value="${s.contextSize}"${dis}></div>
      <div class="set-field"><label>رشته‌ها (threads)</label><input id="set-threads" type="number" value="${s.threads}"${dis}></div>
    </div>
    <div class="set-section-title">پردازش اسناد</div>
    <div class="set-row">
      <div class="set-field"><label>حداکثر بخش‌های هر سند</label><input id="set-maxDocChunks" type="number" value="${s.maxDocChunks}"${dis}></div>
      <div class="set-field"><label>حداکثر نویسهٔ استخراج</label><input id="set-maxExtractChars" type="number" value="${s.maxExtractChars}"${dis}></div>
    </div>
    <div class="set-field">
      <label>بازرتبه‌بندی منابع (Rerank)</label>
      <label class="set-check"><input id="set-rerankEnabled" type="checkbox" ${s.rerankEnabled ? 'checked' : ''}${dis}><span>انتخاب دقیق‌تر چانک‌های مرتبط با مدل reranker (مصرف حافظهٔ بیشتر)</span></label>
      <div class="hint">${s.rerankReady ? 'فعال و آماده' : (s.rerankEnabled ? 'در حال بارگذاری یا در دسترس نیست' : 'خاموش')}</div>
    </div>
    <div class="set-section-title">ذخیره‌سازی و خروجی</div>
    <div class="set-row">
      <div class="set-field"><label>نگهداری گفتگوها (روز، ۰=همیشه)</label><input id="set-retentionDays" type="number" value="${s.retentionDays}"${dis}></div>
      <div class="set-field"><label>پوشهٔ خروجی Word</label><input id="set-exportDir" value="${escapeHtml(s.exportDir)}"${dis}></div>
    </div>
    ${state.isAdmin ? `
    <div class="set-section-title">آدرس و پورت برنامه <span class="admin-tag">ویژهٔ مدیر</span></div>
    <div class="set-row">
      <div class="set-field"><label>میزبان (host)</label><input id="set-host" value="${escapeHtml(s.host)}" placeholder="127.0.0.1"><div class="hint">127.0.0.1 فقط همین رایانه؛ 0.0.0.0 دسترسی از شبکهٔ محلی.</div></div>
      <div class="set-field"><label>پورت برنامه</label><input id="set-port" type="number" min="1024" max="65535" value="${s.port}"><div class="hint">با ذخیره، سرور بی‌درنگ به آدرس جدید منتقل می‌شود.</div></div>
    </div>
    <div class="set-section-title">پورت‌های داخلی و امنیت</div>
    <div class="set-row">
      <div class="set-field"><label>پورت مدل چت</label><input id="set-chatPort" type="number" value="${s.chatPort}"></div>
      <div class="set-field"><label>پورت امبدینگ</label><input id="set-embedPort" type="number" value="${s.embedPort}"></div>
      <div class="set-field"><label>پورت Rerank</label><input id="set-rerankPort" type="number" value="${s.rerankPort}"><div class="hint">${s.rerankReady ? 'فعال' : 'غیرفعال یا در حال بارگذاری'}</div></div>
    </div>
    <div class="set-field"><label>کلید API مدل (اختیاری)</label><input id="set-apiKey" type="password" value="${escapeHtml(s.apiKey || '')}"></div>
    ` : ''}
    <div class="set-field"><label>مسیر داده‌ها (dataRoot)</label><input value="${escapeHtml(s.dataRoot)}" disabled></div>
    ${state.isAdmin
      ? '<div class="set-actions"><button id="settings-save" class="btn">ذخیرهٔ تنظیمات</button><span id="settings-note" class="set-note"></span></div><div class="hint">تغییر آدرس/پورت برنامه سرور را بی‌درنگ منتقل کرده و صفحه را به آدرس جدید می‌برد؛ تغییر موتور/زمینه/رشته‌ها/پورت‌های داخلی، موتورهای مربوطه را بازراه‌اندازی می‌کند.</div>'
      : '<p class="muted">فقط مدیر می‌تواند تنظیمات را تغییر دهد.</p>'}
  `;
  if (state.isAdmin) $('#settings-save').addEventListener('click', saveSettings);
}

async function saveSettings() {
  const val = (id) => { const el = $('#set-' + id); return el ? el.value : undefined; };
  const num = (id) => { const v = val(id); return v === undefined ? undefined : Number(v); };
  const patch = {
    backend: val('backend'), gpuLayers: num('gpuLayers'),
    temperature: num('temperature'), maxTokens: num('maxTokens'),
    contextSize: num('contextSize'), threads: num('threads'),
    maxDocChunks: num('maxDocChunks'), maxExtractChars: num('maxExtractChars'),
    retentionDays: num('retentionDays'), exportDir: val('exportDir'),
    host: val('host'), port: num('port'), chatPort: num('chatPort'),
    embedPort: num('embedPort'), rerankPort: num('rerankPort'), apiKey: val('apiKey'),
  };
  const rerankCheckbox = $('#set-rerankEnabled');
  if (rerankCheckbox) patch.rerankEnabled = rerankCheckbox.checked;
  const extraDirsEl = $('#set-extraModelDirs');
  if (extraDirsEl) patch.extraModelDirs = extraDirsEl.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
  const btn = $('#settings-save');
  btn.disabled = true;
  try {
    const r = await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
    state.settings = r.settings;
    if (r.rebind) {
      const h = (r.rebind.host === '0.0.0.0' || r.rebind.host === '::' || r.rebind.host === '') ? location.hostname : r.rebind.host;
      const url = `${location.protocol}//${h}:${r.rebind.port}/`;
      renderGeneralSettings();
      $('#settings-note').textContent = 'ذخیره شد؛ در حال انتقال به آدرس جدید…';
      setTimeout(async () => {
        let ok = false;
        for (let i = 0; i < 4 && !ok; i++) {
          try { await fetch(url + 'api/auth/me', { mode: 'no-cors', cache: 'no-store' }); ok = true; }
          catch { await new Promise((res) => setTimeout(res, 600)); }
        }
        if (ok) location.href = url;
        else {
          const n = $('#settings-note'); if (n) n.textContent = 'ذخیره شد، اما آدرس جدید در دسترس نیست: ' + url;
          const b = $('#settings-save'); if (b) b.disabled = false;
        }
      }, 1200);
      return;
    }
    renderGeneralSettings();
    await loadModels();
    $('#settings-note').textContent = r.bindPending
      ? 'ذخیره شد؛ آدرس/پورت پس از راه‌اندازی مجدد اعمال می‌شود.'
      : (r.restarted ? 'ذخیره شد؛ مدل بازراه‌اندازی شد.' : 'ذخیره شد.');
  } catch (err) {
    alert('خطا: ' + err.message);
    btn.disabled = false;
  }
}

/* ---------- agents / skills admin ---------- */

let editingAgentId = null;
const EMOJI_PICKS = ['✨', '💻', '🌐', '📝', '📚', '🎓', '🧠', '💡', '📊', '🎯', '🔬', '🤖'];

function modelSelectOptions(selected, mm) {
  const files = state.models && Array.isArray(state.models.files)
    ? state.models.files.filter((f) => (mm ? f.mmproj : !f.mmproj))
    : [];
  const options = files.map((f) => {
    const label = (mm ? f.name : prettyModel(f.name)) + (sourceLabel(f) ? ' — ' + sourceLabel(f) : '');
    return `<option value="${escapeHtml(f.ref)}"${sameModel(f.ref, selected) ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');
  const known = files.some((f) => sameModel(f.ref, selected));
  const missing = selected && !known
    ? `<option value="${escapeHtml(selected)}" selected>${escapeHtml(prettyModel(selected))} (یافت نشد)</option>`
    : '';
  const empty = mm ? 'بدون mmproj (متنی)' : 'پیش‌فرض گفتگو';
  return `<option value=""${selected ? '' : ' selected'}>${empty}</option>${missing}${options}`;
}

async function renderAgentsAdmin() {
  const box = $('#stab-agents');
  if (!state.isAdmin) { box.innerHTML = '<p class="muted">مدیریت دستیارها فقط برای مدیر است.</p>'; return; }
  let agents;
  try { agents = await api('/api/agents'); } catch (err) { box.innerHTML = '<p class="muted">' + escapeHtml(err.message) + '</p>'; return; }
  state.agents = agents;
  populateConvAgentSelect();
  renderAgentBadge();
  const editing = agents.find((a) => a.id === editingAgentId) || null;
  if (editingAgentId && !editing) editingAgentId = null;
  box.innerHTML = `
    <div class="set-section-title">دستیارها و مهارت‌ها <span class="admin-tag">ویژهٔ مدیر</span></div>
    <p class="muted agents-intro">هر دستیار یک «نقش» با دستورالعمل ویژه است که رفتار مدل را در گفتگو تغییر می‌دهد؛ مانند برنامه‌نویس، مترجم یا خلاصه‌ساز. مدل پیش‌فرض هر دستیار هنگام انتخاب آن به‌صورت خودکار روی گفتگو اعمال می‌شود و کاربر می‌تواند بعداً آن را تغییر دهد.</p>
    <div class="set-actions agent-profiles">
      <span class="muted small">اعمال مدل پیشنهادی روی دستیارهای پیش‌فرض:</span>
      <button type="button" id="profile-cpu" class="btn ghost small">CPU</button>
      <button type="button" id="profile-gpu8" class="btn ghost small">GPU ۸GB</button>
      <button type="button" id="profile-gpu12" class="btn ghost small">GPU ۱۲GB</button>
    </div>
    <div id="agents-list" class="agents-list"></div>
    <div class="agent-editor" id="agent-editor">
      <div class="agent-editor-head">
        <span id="agent-editor-title">${editing ? 'ویرایش دستیار' : 'افزودن دستیار تازه'}</span>
        <button id="ag-cancel" class="btn ghost small"${editing ? '' : ' hidden'}>انصراف</button>
      </div>
      <div class="set-row">
        <div class="set-field ag-name-field"><label>نام</label><input id="ag-name" maxlength="60" placeholder="مثلاً تحلیل‌گر داده" value="${editing ? escapeHtml(editing.name) : ''}"></div>
        <div class="set-field ag-emoji-field"><label>نماد</label><input id="ag-emoji" maxlength="4" placeholder="✨" value="${editing ? escapeHtml(editing.emoji) : ''}"></div>
      </div>
      <div class="emoji-picks" id="emoji-picks">${EMOJI_PICKS.map((e) => `<button type="button" class="emoji-pick" data-e="${e}">${e}</button>`).join('')}</div>
      <div class="set-field"><label>توضیح کوتاه</label><input id="ag-desc" maxlength="200" placeholder="در یک جمله این دستیار چه می‌کند" value="${editing ? escapeHtml(editing.description) : ''}"></div>
      <div class="set-field"><label>دستورالعمل (System Prompt)</label><textarea id="ag-prompt" rows="7" placeholder="به مدل بگو چگونه رفتار کند…">${editing ? escapeHtml(editing.prompt) : ''}</textarea><div class="hint">این متن به دستورالعمل پایهٔ گپ‌یار افزوده می‌شود و لحن/تخصص پاسخ را تعیین می‌کند.</div></div>
      <div class="set-field ag-temp-field"><label>دما (اختیاری — خالی = پیش‌فرض)</label><input id="ag-temp" type="number" step="0.1" min="0" max="2" placeholder="0.7" value="${editing && editing.temperature != null ? editing.temperature : ''}"></div>
      <div class="set-row">
        <div class="set-field"><label>مدل پیش‌فرض دستیار</label><select id="ag-model">${modelSelectOptions(editing ? editing.model : '', false)}</select><div class="hint">هنگام انتخاب این دستیار، مدل گفتگو خودکار روی این مقدار تنظیم می‌شود.</div></div>
        <div class="set-field"><label>mmproj (حالت تصویری)</label><select id="ag-mmproj">${modelSelectOptions(editing ? editing.mmproj : '', true)}</select></div>
      </div>
      <div class="set-actions"><button id="ag-save" class="btn">${editing ? 'ذخیرهٔ تغییرات' : 'افزودن دستیار'}</button><span id="ag-note" class="set-note"></span></div>
    </div>
  `;
  const list = $('#agents-list');
  for (const a of agents) {
    const card = document.createElement('div');
    card.className = 'agent-card' + (a.id === editingAgentId ? ' editing' : '');
    card.innerHTML =
      '<div class="a-emoji"></div>' +
      '<div class="a-info"><div class="a-name"></div><div class="a-desc"></div></div>' +
      '<div class="a-actions">' +
        '<button class="a-edit" title="ویرایش">' + ICON_EDIT + '</button>' +
        '<button class="a-del" title="حذف">' + ICON_TRASH + '</button>' +
      '</div>';
    card.querySelector('.a-emoji').textContent = a.emoji;
    const nameEl = card.querySelector('.a-name');
    nameEl.textContent = a.name;
    if (a.builtin) { const b = document.createElement('span'); b.className = 'builtin-badge'; b.textContent = 'پیش‌فرض'; nameEl.appendChild(b); }
    if (a.temperature != null) { const t = document.createElement('span'); t.className = 'temp-badge'; t.textContent = 'دما ' + a.temperature; nameEl.appendChild(t); }
    if (a.model) { const mb = document.createElement('span'); mb.className = 'temp-badge'; mb.textContent = 'مدل ' + prettyModel(a.model); mb.title = a.model; nameEl.appendChild(mb); }
    card.querySelector('.a-desc').textContent = a.description || '—';
    card.querySelector('.a-edit').addEventListener('click', () => { editingAgentId = a.id; renderAgentsAdmin(); setTimeout(() => { $('#agent-editor').scrollIntoView({ block: 'nearest' }); $('#ag-name').focus(); }, 30); });
    card.querySelector('.a-del').addEventListener('click', async () => {
      if (!confirm('دستیار «' + a.name + '» حذف شود؟ گفتگوهایی که از آن استفاده می‌کنند به حالت عمومی برمی‌گردند.')) return;
      try {
        await api('/api/agents/' + a.id, { method: 'DELETE' });
        if (editingAgentId === a.id) editingAgentId = null;
        const conv = currentConv(); if (conv && conv.agent_id === a.id) conv.agent_id = null;
        await renderAgentsAdmin();
        toast('دستیار حذف شد');
      } catch (err) { toast('خطا: ' + err.message); }
    });
    list.appendChild(card);
  }
  $('#emoji-picks').querySelectorAll('.emoji-pick').forEach((b) => b.addEventListener('click', () => { $('#ag-emoji').value = b.dataset.e; }));
  $('#ag-cancel').addEventListener('click', () => { editingAgentId = null; renderAgentsAdmin(); });
  $('#ag-save').addEventListener('click', saveAgentForm);
  const applyProfile = async (profile, label) => {
    if (!confirm(`مدل پیش‌فرض دستیارهای پیش‌فرض با پروفایل «${label}» جایگزین شود؟`)) return;
    try {
      const r = await api('/api/agents/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile }) });
      let msg = `پروفایل ${label} روی ${r.updated} دستیار اعمال شد`;
      if (r.missing && r.missing.length) msg += `؛ ${r.missing.length} مدل یافت نشد`;
      toast(msg);
      if (r.missing && r.missing.length) console.warn('مدل‌های یافت‌نشده:', r.missing);
      await renderAgentsAdmin();
      await loadModels();
    } catch (err) { toast('خطا: ' + err.message); }
  };
  $('#profile-cpu').addEventListener('click', () => applyProfile('cpu', 'CPU'));
  $('#profile-gpu8').addEventListener('click', () => applyProfile('gpu8', 'GPU ۸GB'));
  $('#profile-gpu12').addEventListener('click', () => applyProfile('gpu12', 'GPU ۱۲GB'));
}

async function saveAgentForm() {
  const note = (m) => { const n = $('#ag-note'); if (n) { n.textContent = m; n.classList.add('err'); } };
  const name = $('#ag-name').value.trim();
  const prompt = $('#ag-prompt').value.trim();
  if (!name) { note('نام دستیار را وارد کنید.'); return; }
  if (!prompt) { note('دستورالعمل را وارد کنید.'); return; }
  const tempRaw = $('#ag-temp').value.trim();
  const temperature = tempRaw === '' ? null : Number(tempRaw);
  if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) { note('دما باید بین ۰ و ۲ یا خالی باشد.'); return; }
  const body = {
    name, emoji: $('#ag-emoji').value.trim() || '✨', description: $('#ag-desc').value.trim(), prompt, temperature,
    model: $('#ag-model').value || null, mmproj: $('#ag-mmproj').value || '',
  };
  const btn = $('#ag-save');
  btn.disabled = true;
  try {
    if (editingAgentId) await api('/api/agents/' + editingAgentId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    else await api('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    editingAgentId = null;
    await renderAgentsAdmin();
    toast('دستیار ذخیره شد');
  } catch (err) {
    note('خطا: ' + err.message);
    btn.disabled = false;
  }
}

function renderAccount() {
  const u = state.user;
  $('#stab-account').innerHTML = `
    <div class="set-field"><label>نام کاربری</label><input value="${escapeHtml(u.username)}" disabled></div>
    <div class="set-field"><label>نقش</label><input value="${u.role === 'admin' ? 'مدیر' : 'کاربر'}" disabled></div>
    <div class="set-section-title">تغییر گذرواژه</div>
    <div class="set-field"><label>گذرواژهٔ فعلی</label><input id="acc-current" type="password" autocomplete="current-password"></div>
    <div class="set-field"><label>گذرواژهٔ جدید</label><input id="acc-new" type="password" autocomplete="new-password"></div>
    <div class="set-field"><label>تکرار گذرواژهٔ جدید</label><input id="acc-new2" type="password" autocomplete="new-password"></div>
    <div class="set-actions"><button id="acc-save" class="btn">تغییر گذرواژه</button><span id="acc-note" class="set-note"></span></div>
  `;
  $('#acc-save').addEventListener('click', async () => {
    const cur = $('#acc-current').value, nw = $('#acc-new').value, nw2 = $('#acc-new2').value;
    if (nw.length < 6) { alert('گذرواژهٔ جدید باید حداقل ۶ نویسه باشد'); return; }
    if (nw !== nw2) { alert('تکرار گذرواژه مطابقت ندارد'); return; }
    try {
      await api('/api/users/' + state.user.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: cur, password: nw }) });
      $('#acc-note').textContent = 'گذرواژه تغییر کرد.';
      $('#acc-current').value = $('#acc-new').value = $('#acc-new2').value = '';
    } catch (err) { alert('خطا: ' + err.message); }
  });
}

async function renderAbout() {
  const box = $('#stab-about');
  if (!state.about) {
    box.innerHTML = '<p class="muted">در حال بارگذاری…</p>';
    try {
      state.about = await api('/api/about');
    } catch (err) {
      box.innerHTML = '<p class="muted">' + escapeHtml(err.message) + '</p>';
      return;
    }
  }
  const a = state.about;
  const st = state.status || {};
  const engine = st.backend === 'gpu'
    ? `GPU — ${st.backendDir || 'bin-cuda'}`
    : `CPU — ${st.backendDir || 'bin-cpu'}`;
  const credits = (a.credits || []).map((c) => `
    <li><b>${escapeHtml(c.name)}</b> <span class="muted">(${escapeHtml(c.license)})</span> — ${escapeHtml(c.use)}</li>`).join('');
  const tech = [
    ['موتور فعال', engine],
    ['نسخهٔ Node.js', a.node || ''],
    ['سامانه', a.platform || ''],
    ...(state.isAdmin && state.settings ? [
      ['پوشهٔ داده', state.settings.dataRoot],
      ['پوشهٔ برنامه', state.settings.appRoot],
    ] : []),
  ].filter(([, v]) => v).map(([k, v]) => `
    <div><span>${escapeHtml(k)}</span><span dir="ltr" style="unicode-bidi:plaintext">${escapeHtml(String(v))}</span></div>`).join('');
  box.innerHTML = `
    <div class="about-hero">
      <div class="about-logo">
        <svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2C6.48 2 2 6.02 2 11c0 2.5 1.16 4.76 3.05 6.36L4 22l4.9-2.45c.98.26 2.02.45 3.1.45 5.52 0 10-4.02 10-9S17.52 2 12 2z"/></svg>
      </div>
      <div>
        <div class="about-name">${escapeHtml(a.name || 'گپ‌یار')} <span class="about-version">نسخهٔ ${escapeHtml(a.version || '')}</span></div>
        <div class="about-tagline">${escapeHtml(a.tagline || '')} · ${escapeHtml(String(a.nameEn || ''))}</div>
      </div>
    </div>

    <div class="about-card">
      <div class="about-owner">
        <div><div class="label">مالک و توسعه‌دهنده</div><div class="value">${escapeHtml(a.owner || '')}</div></div>
        <div><div class="label">ایمیل پشتیبانی</div><a class="about-mail" href="mailto:${escapeHtml(a.email || '')}">${escapeHtml(a.email || '')}</a></div>
      </div>
      <div class="about-copy">${escapeHtml(a.copyright || '')} — ${escapeHtml(a.rights || '')}</div>
    </div>

    <p class="about-desc">گپ‌یار یک برنامهٔ کاملاً آفلاین است؛ گفتگوها، اسناد و داده‌های شما روی همین رایانه می‌مانند و به اینترنت ارسال نمی‌شوند.</p>

    <div class="set-section-title">اطلاعات فنی</div>
    <div class="about-tech">${tech}</div>

    <div class="set-section-title">اجزای متن‌باز</div>
    <ul class="credits-list">${credits}</ul>

    <div class="about-actions">
      <button id="about-help" class="primary-btn">باز کردن راهنمای کاربر</button>
      <a class="btn about-mail-btn" href="mailto:${escapeHtml(a.email || '')}">تماس با مالک</a>
      <button id="about-refresh" class="ghost-btn">به‌روزرسانی اطلاعات</button>
    </div>`;
  $('#about-help').addEventListener('click', () => { $('#settings-modal').hidden = true; openHelp(); });
  $('#about-refresh').addEventListener('click', () => { state.about = null; renderAbout(); });
}

function openHelp(topic = '') {
  const frame = $('#help-frame');
  $('#help-modal').hidden = false;
  if (!frame.dataset.loaded) {
    frame.dataset.loaded = '1';
    frame.addEventListener('load', () => {
      if (topic && frame.contentWindow) frame.contentWindow.location.hash = topic;
    }, { once: true });
    frame.src = 'help/index.html?embed=1';
  } else if (topic && frame.contentWindow) {
    frame.contentWindow.location.hash = topic;
  }
}

function closeHelp() {
  $('#help-modal').hidden = true;
}

async function loadUsers() {
  let users;
  try { users = await api('/api/users'); } catch (err) { $('#stab-users').innerHTML = '<p class="muted">' + escapeHtml(err.message) + '</p>'; return; }
  $('#stab-users').innerHTML = `
    <div class="set-section-title">افزودن کاربر</div>
    <div class="set-row">
      <div class="set-field"><label>نام کاربری</label><input id="new-username" autocomplete="off"></div>
      <div class="set-field"><label>گذرواژه</label><input id="new-password" type="password" autocomplete="new-password"></div>
    </div>
    <div class="set-row">
      <div class="set-field"><label>نقش</label><select id="new-role"><option value="user">کاربر</option><option value="admin">مدیر</option></select></div>
      <div class="set-field" style="display:flex;align-items:flex-end;"><button id="user-add" class="btn">افزودن کاربر</button></div>
    </div>
    <div class="set-section-title">کاربران (${users.length})</div>
    <div id="users-list"></div>
  `;
  const list = $('#users-list');
  for (const u of users) {
    const row = document.createElement('div');
    row.className = 'user-row';
    row.innerHTML =
      '<div class="u-info"><div class="u-name"></div><div class="u-meta">' + u.conversations + ' گفتگو · ' + u.documents + ' سند</div></div>' +
      '<span class="role-badge">' + (u.role === 'admin' ? 'مدیر' : 'کاربر') + '</span>' +
      (u.id !== state.user.id ? '<button class="del" title="حذف کاربر">' + ICON_TRASH + '</button>' : '');
    row.querySelector('.u-name').textContent = u.username;
    const del = row.querySelector('.del');
    if (del) del.addEventListener('click', async () => {
      if (!confirm('کاربر «' + u.username + '» و همهٔ گفتگوها و اسنادش حذف شود؟')) return;
      try { await api('/api/users/' + u.id, { method: 'DELETE' }); loadUsers(); } catch (err) { alert(err.message); }
    });
    list.appendChild(row);
  }
  $('#user-add').addEventListener('click', async () => {
    try {
      await api('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: $('#new-username').value.trim(), password: $('#new-password').value, role: $('#new-role').value }) });
      loadUsers();
    } catch (err) { alert('خطا: ' + err.message); }
  });
}

function fmtBytes(b) {
  return b > 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
}

async function loadStorage() {
  let s;
  try { s = await api('/api/storage'); } catch (err) { $('#stab-storage').innerHTML = '<p class="muted">' + escapeHtml(err.message) + '</p>'; return; }
  let perUser = '';
  if (s.perUser) {
    perUser = '<div class="set-section-title">به تفکیک کاربر</div>' +
      s.perUser.map((u) => '<div class="storage-stat"><span>' + escapeHtml(u.username) + '</span><span>' + u.conversations + ' گفتگو · ' + u.documents + ' سند · ' + fmtBytes(u.docBytes) + '</span></div>').join('');
  }
  $('#stab-storage').innerHTML = `
    <div class="storage-stat"><span>پایگاه داده (chat.db)</span><b>${fmtBytes(s.db)}</b></div>
    <div class="storage-stat"><span>فایل‌های آپلودی (uploads)</span><b>${fmtBytes(s.uploads)}</b></div>
    <div class="storage-stat"><span>خروجی‌های Word (exports)</span><b>${fmtBytes(s.exports)}</b></div>
    <div class="storage-stat"><span>مدل‌های چت (models — جدا از دادهٔ کاربر)</span><b>${fmtBytes(s.models)}</b></div>
    <div class="storage-stat"><span>مدل‌های داخلی (runtime — حذف نکنید)</span><b>${fmtBytes(s.internalModels || 0)}</b></div>
    <div class="storage-stat total"><span>مجموع دادهٔ کاربر</span><b>${fmtBytes(s.total)}</b></div>
    <div class="storage-path">${escapeHtml(s.dataRoot)}</div>
    ${perUser}
    ${state.isAdmin ? '<div class="set-actions"><button id="storage-clean" class="btn ghost">پاک‌سازی و فشرده‌سازی</button><span id="storage-note" class="set-note"></span></div><div class="hint">فایل‌های تصویریِ یتیم، نشست‌های منقضی و گفتگوهای قدیمی (طبق تنظیم نگهداری) حذف و دیتابیس VACUUM می‌شود.</div>' : ''}
  `;
  if (state.isAdmin) $('#storage-clean').addEventListener('click', async () => {
    const btn = $('#storage-clean');
    btn.disabled = true;
    try {
      const r = await api('/api/storage/cleanup', { method: 'POST' });
      await loadStorage();
      $('#storage-note').textContent = r.removedFiles + ' فایل یتیم و ' + r.prunedConversations + ' گفتگو پاک شد.';
    } catch (err) { alert('خطا: ' + err.message); btn.disabled = false; }
  });
}

/* ---------- panels ---------- */

function updateBackdrop() {
  const docsOpen = innerWidth <= 1100 && !$('#app').classList.contains('docs-closed');
  const convOpen = innerWidth <= 760 && $('#app').classList.contains('conv-open');
  $('#panel-backdrop').hidden = !(docsOpen || convOpen);
}

function toggleConvPanel() {
  if (innerWidth <= 760) { $('#app').classList.toggle('conv-open'); updateBackdrop(); }
  else $('#app').classList.toggle('conv-hidden');
}

function toggleDocsPanel() {
  $('#app').classList.toggle('docs-closed');
  updateBackdrop();
}

/* ---------- status ---------- */

async function pollStatus() {
  if (!state.user) return;
  try {
    const s = await api('/api/status');
    state.status = s;
    renderTokenMeter(state.lastUsage);
    const dot = $('#status-dot');
    const text = $('#status-text');
    if (s.chatReady && s.embedReady) {
      dot.className = 'ok';
      text.textContent = 'آماده · ' + s.documents + ' سند';
    } else {
      dot.className = '';
      text.textContent = 'در حال بارگذاری مدل‌ها… (بار اول کمی طول می‌کشد)';
    }
    $('#send').disabled = !s.chatReady || state.streaming;
    updateVisionUI();
    $('#mic').disabled = !s.whisperReady || state.streaming;
    $('#mic').title = s.whisperReady ? 'گفتگوی صوتی — صحبت کنید' : 'موتور صوتی در حال بارگذاری…';
  } catch {
    if (!state.user) return;
    $('#status-dot').className = 'err';
    $('#status-text').textContent = 'ارتباط با سرور قطع شد';
  }
  setTimeout(pollStatus, state.status.chatReady ? 8000 : 2000);
}

/* ---------- theme ---------- */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('gapyar-theme', theme);
}

/* ---------- events ---------- */

function init() {
  $('#new-chat').addEventListener('click', newConversation);
  $('#conv-search').addEventListener('input', renderConvList);
  $('#theme-toggle').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
  $('#docs-toggle').addEventListener('click', toggleDocsPanel);
  $('#conv-panel-toggle').addEventListener('click', toggleConvPanel);
  $('#conv-close').addEventListener('click', () => { $('#app').classList.remove('conv-open'); updateBackdrop(); });
  $('#docs-close').addEventListener('click', () => { $('#app').classList.add('docs-closed'); updateBackdrop(); });
  $('#panel-backdrop').addEventListener('click', () => {
    $('#app').classList.add('docs-closed');
    $('#app').classList.remove('conv-open');
    updateBackdrop();
  });
  $('#export-btn').addEventListener('click', exportConversation);
  $('#conv-model').addEventListener('change', saveConvModel);
  $('#conv-agent').addEventListener('change', saveConvAgent);
  $('#agent-badge').addEventListener('click', () => { $('#conv-agent').focus(); });
  $('#conv-thinking').addEventListener('change', saveConvThinking);
  $('#thinking-view').addEventListener('click', toggleThinkingView);
  renderThinkingToggle();
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  $('#send').addEventListener('click', sendMessage);
  $('#stop').addEventListener('click', () => state.abort?.abort());
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });
  $('#input').addEventListener('input', () => {
    const el = $('#input');
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  });

  $('#attach').addEventListener('click', () => $('#image-input').click());
  $('#image-input').addEventListener('change', (e) => { addImages(e.target.files); e.target.value = ''; });
  $('#upload-doc').addEventListener('click', () => $('#doc-input').click());
  $('#doc-input').addEventListener('change', (e) => { uploadToChat(e.target.files); e.target.value = ''; });
  $('#mic').addEventListener('click', toggleRecording);
  $('#rec-cancel').addEventListener('click', () => stopRecording(false));
  $('#voice-out').addEventListener('click', toggleVoiceOut);
  $('#voice-out').hidden = !ttsSupported();
  const cbox = $('#composer-box');
  cbox.addEventListener('dragover', (e) => { e.preventDefault(); cbox.classList.add('drag'); });
  cbox.addEventListener('dragleave', () => cbox.classList.remove('drag'));
  cbox.addEventListener('drop', (e) => {
    e.preventDefault(); cbox.classList.remove('drag');
    if (e.dataTransfer.files.length) uploadToChat(e.dataTransfer.files);
  });
  $('#model-apply').addEventListener('click', applyModel);
  $('#model-add-path').addEventListener('click', addModelByPath);
  $('#model-path').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addModelByPath(); }
  });
  $('#model-browse-file').addEventListener('click', () => browseModel('file'));
  $('#model-browse-folder').addEventListener('click', () => browseModel('folder'));

  const dz = $('#dropzone');
  const fi = $('#file-input');
  dz.addEventListener('click', () => fi.click());
  fi.addEventListener('change', () => { uploadFiles(fi.files); fi.value = ''; });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('drag');
    uploadFiles(e.dataTransfer.files);
  });

  $('#shutdown').addEventListener('click', async () => {
    if (!confirm('برنامه خاموش شود؟')) return;
    try { await api('/api/shutdown', { method: 'POST' }); } catch {}
    $('#shutdown-overlay').hidden = false;
  });

  $('#settings-btn').addEventListener('click', () => openSettings('general'));
  $('#settings-close').addEventListener('click', () => { $('#settings-modal').hidden = true; });
  $('#settings-modal').addEventListener('click', (e) => { if (e.target.id === 'settings-modal') $('#settings-modal').hidden = true; });
  document.querySelectorAll('.stab').forEach((t) => t.addEventListener('click', () => switchStab(t.dataset.stab)));

  $('#help-btn').addEventListener('click', () => openHelp());
  $('#help-close').addEventListener('click', closeHelp);
  $('#help-modal').addEventListener('click', (e) => { if (e.target.id === 'help-modal') closeHelp(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'F1') { e.preventDefault(); openHelp(); }
    else if (e.key === 'Escape' && !$('#help-modal').hidden) closeHelp();
  });
  window.addEventListener('message', (e) => {
    if (e.origin === location.origin && e.data && e.data.type === 'gapyar-help-close') closeHelp();
  });

  $('#user-btn').addEventListener('click', (e) => { e.stopPropagation(); $('#user-menu').hidden = !$('#user-menu').hidden; });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#user-menu') && !e.target.closest('#user-btn')) $('#user-menu').hidden = true;
  });
  $('#menu-account').addEventListener('click', () => { $('#user-menu').hidden = true; openSettings('account'); });
  $('#menu-about').addEventListener('click', () => { $('#user-menu').hidden = true; openSettings('about'); });
  $('#menu-logout').addEventListener('click', logout);

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#login-error').textContent = '';
    try {
      const r = await api('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: $('#login-username').value.trim(), password: $('#login-password').value }) });
      $('#login-password').value = '';
      enterApp(r.user);
    } catch (err) { $('#login-error').textContent = err.message; }
  });
  $('#setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#setup-error').textContent = '';
    const p = $('#setup-password').value, p2 = $('#setup-password2').value;
    if (p !== p2) { $('#setup-error').textContent = 'تکرار گذرواژه مطابقت ندارد'; return; }
    try {
      const r = await api('/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: $('#setup-username').value.trim(), password: p }) });
      enterApp(r.user);
    } catch (err) { $('#setup-error').textContent = err.message; }
  });

  addEventListener('resize', updateBackdrop);
  bootstrap();
}

init();