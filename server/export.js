import {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  HeadingLevel, AlignmentType, WidthType, BorderStyle, ImportedXmlComponent,
} from 'docx';
import temml from 'temml';
import { mml2omml } from 'mathml2omml';

const FONT = 'Segoe UI';
const MONO = 'Consolas';

function latexToOmml(latex, displayMode) {
  try {
    const mathml = temml.renderToString(latex, { displayMode, throwOnError: true });
    const omml = mml2omml(mathml);
    return omml.replace(/<\?xml[\s\S]*?\?>/, '').trim();
  } catch { return null; }
}

function mathRun(latex, displayMode) {
  const omml = latexToOmml(latex, displayMode);
  if (omml) {
    try { return ImportedXmlComponent.fromXmlString(omml); } catch {}
  }
  return new TextRun({ text: latex, font: MONO, size: 20, color: '1D4ED8' });
}

function inlineRuns(text, base = {}) {
  const runs = [];
  const re = /(\*\*([^*]+)\*\*|\*([^*\n]+)\*|`([^`]+)`|\$([^$]+)\$)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) runs.push(new TextRun({ text: text.slice(last, m.index), font: FONT, rightToLeft: true, ...base }));
    if (m[2] !== undefined) runs.push(new TextRun({ text: m[2], bold: true, font: FONT, rightToLeft: true, ...base }));
    else if (m[3] !== undefined) runs.push(new TextRun({ text: m[3], italics: true, font: FONT, rightToLeft: true, ...base }));
    else if (m[4] !== undefined) runs.push(new TextRun({ text: m[4], font: MONO, size: 20, ...base }));
    else if (m[5] !== undefined) runs.push(mathRun(m[5], false));
    last = re.lastIndex;
  }
  if (last < text.length) runs.push(new TextRun({ text: text.slice(last), font: FONT, rightToLeft: true, ...base }));
  if (!runs.length) runs.push(new TextRun({ text: '', font: FONT, ...base }));
  return runs;
}

function para(children, opts = {}) {
  return new Paragraph({
    children, bidirectional: true, alignment: AlignmentType.RIGHT,
    spacing: { after: 120 }, ...opts,
  });
}

function codeBlock(code) {
  return new Paragraph({
    children: [new TextRun({ text: code, font: MONO, size: 19 })],
    alignment: AlignmentType.LEFT,
    shading: { fill: 'F0F2F7' },
    spacing: { after: 160, before: 80 },
    border: { top: { style: BorderStyle.SINGLE, size: 4, color: 'E2E5EA' }, bottom: { style: BorderStyle.SINGLE, size: 4, color: 'E2E5EA' }, left: { style: BorderStyle.SINGLE, size: 4, color: 'E2E5EA' }, right: { style: BorderStyle.SINGLE, size: 4, color: 'E2E5EA' } },
  });
}

function makeTable(rows) {
  const colCount = Math.max(...rows.map((r) => r.length));
  const tableRows = rows.map((cells, ri) => new TableRow({
    children: Array.from({ length: colCount }, (_, ci) => new TableCell({
      children: [para(inlineRuns(cells[ci] || '', ri === 0 ? { bold: true } : {}), { spacing: { after: 40 } })],
      shading: ri === 0 ? { fill: 'E8EDFE' } : undefined,
      margins: { top: 60, bottom: 60, left: 80, right: 80 },
    })),
  }));
  return new Table({
    rows: tableRows, width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: 'C7CDD8' }, bottom: { style: BorderStyle.SINGLE, size: 4, color: 'C7CDD8' },
      left: { style: BorderStyle.SINGLE, size: 4, color: 'C7CDD8' }, right: { style: BorderStyle.SINGLE, size: 4, color: 'C7CDD8' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: 'C7CDD8' }, insideVertical: { style: BorderStyle.SINGLE, size: 4, color: 'C7CDD8' },
    },
  });
}

function markdownToElements(src, nextNumberingInstance) {
  const els = [];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  let numberingInstance;
  while (i < lines.length) {
    const line = lines[i];
    if (!/^\s*\d+[.)]\s+/.test(line)) numberingInstance = undefined;
    if (!line.trim()) { i++; continue; }
    if (line.trim().startsWith('```')) {
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) { buf.push(lines[i]); i++; }
      i++;
      els.push(codeBlock(buf.join('\n')));
      continue;
    }
    if (line.trim().startsWith('$$')) {
      const trimmed = line.trim();
      const single = trimmed.match(/^\$\$([\s\S]+?)\$\$$/);
      if (single) {
        els.push(para([mathRun(single[1].trim(), true)], { alignment: AlignmentType.CENTER }));
        i++;
        continue;
      }
      const buf = [trimmed.slice(2)];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('$$')) { buf.push(lines[i]); i++; }
      if (i < lines.length) { buf.push(lines[i].trim().replace(/\$\$$/, '')); i++; }
      els.push(para([mathRun(buf.join('\n').trim(), true)], { alignment: AlignmentType.CENTER }));
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const rows = [];
      const parseRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      rows.push(parseRow(line));
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(parseRow(lines[i])); i++; }
      els.push(makeTable(rows));
      els.push(para([new TextRun({ text: '', font: FONT })], { spacing: { after: 40 } }));
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4][heading[1].length - 1];
      els.push(new Paragraph({ children: inlineRuns(heading[2], { bold: true }), heading: level, bidirectional: true, alignment: AlignmentType.RIGHT, spacing: { before: 200, after: 100 } }));
      i++;
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      if (numbered && numberingInstance === undefined) numberingInstance = nextNumberingInstance();
      els.push(para(inlineRuns((bullet ? bullet[1] : numbered[1])), { bullet: bullet ? { level: 0 } : undefined, numbering: numbered ? { reference: 'num', level: 0, instance: numberingInstance } : undefined }));
      i++;
      continue;
    }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !/^\s*(```|\$\$|#{1,4}\s|[-*]\s|\d+[.)]\s|\|)/.test(lines[i])) { buf.push(lines[i]); i++; }
    els.push(para(inlineRuns(buf.join(' '))));
  }
  return els;
}

export async function conversationToDocx(title, messages) {
  let numberingInstance = 0;
  const children = [
    new Paragraph({ children: [new TextRun({ text: title, bold: true, size: 36, font: FONT, rightToLeft: true })], bidirectional: true, alignment: AlignmentType.RIGHT, spacing: { after: 200 } }),
    new Paragraph({ children: [new TextRun({ text: 'گپ‌یار — خروجی گفتگو · ' + new Date().toLocaleDateString('fa-IR'), size: 18, color: '6B7280', font: FONT, rightToLeft: true })], bidirectional: true, alignment: AlignmentType.RIGHT, spacing: { after: 300 } }),
  ];
  for (const m of messages) {
    const who = m.role === 'user' ? 'شما' : 'گپ‌یار';
    children.push(new Paragraph({
      children: [new TextRun({ text: who, bold: true, size: 22, color: m.role === 'user' ? '4F6EF7' : '16A34A', font: FONT, rightToLeft: true })],
      bidirectional: true, alignment: AlignmentType.RIGHT, spacing: { before: 200, after: 80 },
    }));
    if (m.role === 'user') {
      children.push(para([new TextRun({ text: m.content, font: FONT, rightToLeft: true })]));
    } else {
      children.push(...markdownToElements(m.content, () => ++numberingInstance));
    }
  }
  const doc = new Document({
    numbering: { config: [{ reference: 'num', levels: [{ level: 0, format: 'decimal', text: '%1.', alignment: AlignmentType.RIGHT }] }] },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}