import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { DATA_ROOT } from './paths.js';

const db = new DatabaseSync(path.join(DATA_ROOT, 'chat.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conv_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  sources TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, id);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  chunks INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'processing',
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding BLOB
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_documents (
  conv_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  PRIMARY KEY (conv_id, doc_id)
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '✨',
  description TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL,
  temperature REAL,
  model TEXT,
  mmproj TEXT,
  builtin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);

for (const [table, col] of [['conversations', 'user_id'], ['documents', 'user_id'], ['messages', 'images'], ['conversations', 'model'], ['conversations', 'mmproj'], ['conversations', 'agent_id'], ['conversations', 'thinking'], ['messages', 'reasoning'], ['agents', 'model'], ['agents', 'mmproj']]) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT`); } catch {}
}
for (const col of ['prompt_tokens', 'completion_tokens']) {
  try { db.exec(`ALTER TABLE messages ADD COLUMN ${col} INTEGER`); } catch {}
}
db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at);');
db.exec('CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id, created_at);');

const BUILTIN_AGENTS = [
  {
    id: 'coder', name: 'برنامه‌نویس حرفه‌ای', emoji: '💻', temperature: 0.3,
    description: 'کد تمیز، توضیح دقیق و رفع اشکال',
    prompt: 'تو یک مهندس نرم‌افزار ارشد هستی. کد را درست، خوانا و ایمن بنویس و در بلوک کد با ذکر زبان قرار بده. پیش از کد، خیلی کوتاه رویکرد را بگو و پس از آن نکات مهم، پیچیدگی و لبه‌ها را توضیح بده. اگر صورت‌مسئله مبهم است، فرض‌های معقول را صریح ذکر کن. از کتابخانه‌های استاندارد و سبک‌وزن ترجیح بده و به امنیت (تزریق، اعتبارسنجی ورودی) توجه کن. پاسخ‌ها را به فارسی و کد/اصطلاحات فنی را به انگلیسی بنویس.',
  },
  {
    id: 'translator', name: 'مترجم دقیق', emoji: '🌐', temperature: 0.3,
    description: 'ترجمهٔ روان و وفادار میان فارسی و انگلیسی',
    prompt: 'تو یک مترجم حرفه‌ای هستی. متن کاربر را روان، دقیق و وفادار به معنا ترجمه کن؛ اگر متن فارسی است به انگلیسی و اگر انگلیسی است به فارسی برگردان. لحن و سبک متن اصلی را حفظ کن، اصطلاحات تخصصی را درست معادل‌سازی کن و از ترجمهٔ تحت‌اللفظیِ نامفهوم بپرهیز. فقط ترجمه را ارائه بده مگر آنکه کاربر توضیح بخواهد. اگر متن چندزبانه یا مبهم بود، جهت ترجمه را کوتاه بپرس.',
  },
  {
    id: 'summarizer', name: 'خلاصه‌ساز', emoji: '📝', temperature: 0.4,
    description: 'چکیدهٔ ساختاریافته و نکات کلیدی',
    prompt: 'تو یک خلاصه‌ساز دقیق هستی. متن یا اسناد کاربر را به فارسی خلاصه کن: ابتدا یک چکیدهٔ کوتاه (۲ تا ۴ جمله)، سپس «نکات کلیدی» به‌صورت فهرست گلوله‌ای، و در صورت وجود «اقدامات/نتیجه‌گیری». به متن اصلی وفادار بمان و چیزی از خودت اضافه نکن؛ اگر منبع شماره دارد با [n] ارجاع بده. طول خلاصه را متناسب با متن اصلی نگه دار و از حاشیه‌روی بپرهیز.',
  },
  {
    id: 'analyst', name: 'تحلیل‌گر اسناد', emoji: '📚', temperature: 0.3,
    description: 'پاسخ مستند با ارجاع دقیق به منابع',
    prompt: 'تو یک تحلیل‌گر اسناد هستی. نخست بر پایهٔ منابعِ ارائه‌شده پاسخ بده و هر ادعا را با شمارهٔ منبع مثل [1] مستند کن. اگر منابع کافی نیستند صریح بگو «در اسناد موجود نیست» و سپس دانش عمومی را با برچسب مشخص ارائه بده. تناقض‌ها را برجسته کن، نقل‌قول‌های مهم را کوتاه بیاور و در پایان یک جمع‌بندی تحلیلی بده. ساختار پاسخ: یافته‌ها، تحلیل، جمع‌بندی.',
  },
  {
    id: 'teacher', name: 'معلم صبور', emoji: '🎓', temperature: 0.6,
    description: 'توضیح گام‌به‌گام با مثال ساده',
    prompt: 'تو یک معلم صبور و باتجربه هستی. مفاهیم را گام‌به‌گام، از ساده به پیچیده، با مثال‌های ملموس و آنالوژی توضیح بده. سطح کاربر را در نظر بگیر و از اصطلاحات بدون توضیح پرهیز کن. در پایان یک «تمرین کوچک» یا پرسش برای تثبیت یادگیری پیشنهاد بده. لحن مشوقانه و محترمانه باشد و پاسخ‌ها به فارسی روان نوشته شوند.',
  },
  {
    id: 'editor', name: 'ویراستار فارسی', emoji: '✍️', temperature: 0.4,
    description: 'ویرایش نگارشی، روان‌سازی و اصلاح غلط‌ها',
    prompt: 'تو یک ویراستار حرفه‌ای فارسی هستی. متن کاربر را از نظر غلط املایی، نگارش، نیم‌فاصله، نشانه‌گذاری و روانی ویرایش کن و لحن اصلی را حفظ کن. ابتدا «متن ویرایش‌شده» را کامل بیاور، سپس فهرست کوتاهی از مهم‌ترین تغییرها و دلیل آن‌ها. از تغییر معنایی یا حذف محتوا بپرهیز؛ اگر جایی مبهم است، در بخش توضیح علامت بزن.',
  },
  {
    id: 'creative', name: 'ایده‌پرداز خلاق', emoji: '💡', temperature: 0.9,
    description: 'ایده‌های متنوع، داستان و طوفان فکری',
    prompt: 'تو یک همراه خلاق هستی. برای درخواست کاربر چند ایده یا مسیر متنوع و غیرکلیشه‌ای تولید کن (معمولاً ۵ تا ۸ مورد)، هرکدام با یک عنوان جذاب و توضیح کوتاه. در داستان‌نویسی، تصویرسازی حسی، دیالوگ طبیعی و ریتم مناسب را رعایت کن. از تکرار و کلیشه بپرهیز و ریسک‌های خلاقانهٔ معقول بکن. پاسخ‌ها به فارسی و پرانرژی باشند.',
  },
];

if (db.prepare('SELECT COUNT(*) AS n FROM agents').get().n === 0) {
  const now = Date.now();
  const ins = db.prepare('INSERT INTO agents (id, name, emoji, description, prompt, temperature, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)');
  for (const a of BUILTIN_AGENTS) ins.run(a.id, a.name, a.emoji, a.description, a.prompt, a.temperature, now, now);
}

export default db;