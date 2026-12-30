// Reads an uploaded CSV or XLSX table, and makes the empty templates for it.
import ExcelJS from 'exceljs';
import path from 'path';
import * as kit from './reportKit';
import type { Response } from 'express';

export type Cell = string | number | Date | null;
export interface Record_ { line: number; cells: Record<string, Cell> }
type Line = { line: number; values: Cell[] };

// Quoted fields may hold commas, quotes and line breaks. Nothing is converted: every value stays text.
function parseCsv(text: string): Line[] {
  const out: Line[] = [];
  let row: string[] = [], field = '', quoted = false, line = 1, start = 1;
  const endRow = () => { row.push(field); out.push({ line: start, values: row }); row = []; field = ''; start = line; };
  const s = text.replace(/^\ufeff/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\n') line++;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false;
    } else if (ch === '"' && !field) quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') endRow();
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) endRow();
  return out;
}

function plain(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'number' || v instanceof Date) return v;
  const o = v as { richText?: { text: string }[]; result?: unknown; text?: unknown; error?: string };
  if (o.richText) return o.richText.map((t) => t.text).join('');
  if ('result' in o) return plain(o.result);
  if ('text' in o) return plain(o.text);
  return String(o.error ?? v);
}

async function parseXlsx(buffer: Buffer): Promise<Line[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0]);
  const out: Line[] = [];
  wb.worksheets[0]?.eachRow((row, line) => out.push({ line, values: Array.from({ length: Math.min(row.cellCount, 50) }, (_, i) => plain(row.getCell(i + 1).value)) }));
  return out;
}

const text = (v: Cell | undefined) => (v === null || v === undefined ? '' : String(v).trim());
// "Date (YYYY-MM-DD)" and "date" are the same heading.
const heading = (s: string) => s.replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const key = heading;

// The rows below the heading line, keyed by column (lower case, without the hint in brackets).
async function readTable(file: Express.Multer.File, columns: string[], required: string[], maxRows: number): Promise<{ error: string } | { records: Record_[] }> {
  let lines: Line[];
  try {
    lines = path.extname(file.originalname).toLowerCase() === '.xlsx' ? await parseXlsx(file.buffer) : parseCsv(file.buffer.toString('utf8'));
  } catch { return { error: 'The file could not be read. Use the template, saved as CSV or Excel (.xlsx).' }; }
  lines = lines.filter((l) => l.values.some((v) => text(v) !== ''));
  if (!lines.length) return { error: 'The file is empty.' };
  const head = lines[0]!.values.map((v) => heading(text(v)));
  const at = new Map(columns.map((c) => [key(c), head.indexOf(key(c))]));
  const missing = required.filter((c) => at.get(key(c))! < 0);
  if (missing.length) return { error: `Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Use the template.` };
  if (lines.length === 1) return { error: 'The file has no rows below the headings.' };
  if (lines.length - 1 > maxRows) return { error: `A file can hold at most ${maxRows} rows.` };
  return {
    records: lines.slice(1).map((l) => ({ line: l.line, cells: Object.fromEntries(columns.map((c) => [key(c), at.get(key(c))! < 0 ? null : l.values[at.get(key(c))!] ?? null])) })),
  };
}

const EXCEL_DAY0 = Date.UTC(1899, 11, 30);
// 'YYYY-MM-DD', or null when it is not a real date. Excel date cells are read as they show.
function dateText(v: Cell | undefined): string | null {
  let s: string;
  if (v instanceof Date) s = Number.isNaN(v.getTime()) ? '' : new Date(v.getTime() + 500).toISOString().slice(0, 10);
  else if (typeof v === 'number') s = Number.isInteger(v) && v > 20000 && v < 80000 ? new Date(EXCEL_DAY0 + v * 86400000).toISOString().slice(0, 10) : '';
  else s = text(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}
// 'HH:MM:00', '' when empty, null when it is not a time.
function timeText(v: Cell | undefined): string | null {
  let mins: number;
  if (v instanceof Date) mins = Math.round(v.getTime() / 60000) % 1440;
  else if (typeof v === 'number') mins = v >= 0 && v < 1 ? Math.round(v * 1440) : -1;
  else {
    const s = text(v);
    if (!s) return '';
    const m = /^(\d{1,2}):([0-5]\d)(:[0-5]\d)?$/.exec(s);
    mins = m && Number(m[1]) < 24 ? Number(m[1]) * 60 + Number(m[2]) : -1;
  }
  if (mins < 0) mins += v instanceof Date ? 1440 : 0;
  if (!(mins >= 0 && mins < 1440)) return null;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}:00`;
}

// Headings only. In the Excel form the cells are text, so typed dates and times stay as typed.
async function sendTemplate(res: Response, format: string, filename: string, columns: string[]) {
  if (format !== 'xlsx') return kit.sendCsv(res, { columns: columns.map((header) => ({ header })), rows: [] }, filename);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Import', { views: [{ state: 'frozen', ySplit: 1 }] });
  columns.forEach((c, i) => { const col = ws.getColumn(i + 1); col.header = c; col.width = Math.max(c.length + 2, 14); col.numFmt = '@'; });
  ws.getRow(1).font = { bold: true };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}

export { parseCsv, readTable, dateText, timeText, text, sendTemplate };
