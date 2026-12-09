import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export const APP_INFO = {
  name: 'گپ‌یار',
  nameEn: 'GapYar',
  version: pkg.version,
  tagline: 'چت آفلاین با اسناد',
  owner: 'Morteza Nemati',
  email: 'nemati2008@gmail.com',
  copyright: '© 2026 Morteza Nemati',
  rights: 'تمامی حقوق نرم‌افزار و راهنمای کاربری برای مالک محفوظ است.',
};

export const CREDITS = [
  { name: 'llama.cpp', license: 'MIT', use: 'اجرای مدل‌های زبانی' },
  { name: 'whisper.cpp', license: 'MIT', use: 'تبدیل گفتار به متن' },
  { name: 'Node.js', license: 'MIT', use: 'زیرساخت اجرای برنامه' },
  { name: 'KaTeX / Temml', license: 'MIT', use: 'نمایش فرمول‌های ریاضی' },
  { name: 'Tesseract.js', license: 'Apache-2.0', use: 'تشخیص متن در تصویر (OCR)' },
  { name: 'mammoth / pdf-parse', license: 'BSD / MIT', use: 'استخراج متن Word و PDF' },
  { name: 'docx', license: 'MIT', use: 'خروجی Word گفتگو' },
];
