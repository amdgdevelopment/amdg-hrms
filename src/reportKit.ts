// Generic table report -> Excel / PDF / CSV renderer.
// A report is { title, subtitle, columns:[{header,width,align?}], rows:[[...]], landscape?, totals?:[...] }
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import T from './time';
import type { Response } from 'express';
import { ROOT } from './paths';

export type Value = string | number | null | undefined;
export interface Column { header: string; width?: number; align?: 'left' | 'center' | 'right' }
export interface Report {
  kind?: 'attendance' | 'leave'; title: string; subtitle?: string | null; columns: Column[]; rows: Value[][];
  file?: string; landscape?: boolean; totals?: Value[];
}

const NAVY = '17324D';
import path from 'path';
const LOGO = path.join(ROOT, 'public', 'img', 'logo-emblem.png');

async function sendExcel(res: Response, rep: Report, filename: string, orgName: string) {
  const wb = new ExcelJS.Workbook();
  wb.creator = orgName;
  wb.created = new Date();
  // A tab name holds 31 characters: a longer title loses its date or period rather than being cut inside it.
  const tab = rep.title.length > 31 ? rep.title.split(/ – | (?=\d)/)[0]! : rep.title;
  const ws = wb.addWorksheet(tab.replace(/[/\\?*[\]:]/g, ' ').slice(0, 31), { views: [{ state: 'frozen', ySplit: 4 }] });
  const n = rep.columns.length;
  ws.mergeCells(1, 1, 1, Math.max(n, 2));
  ws.getCell(1, 1).value = `${orgName} – ${rep.title}`;
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: 'FF' + NAVY } };
  ws.mergeCells(2, 1, 2, Math.max(n, 2));
  ws.getCell(2, 1).value = `${rep.subtitle || ''}   (generated ${T.fmtStamp(T.stamp())})`;
  ws.getCell(2, 1).font = { italic: true, color: { argb: 'FF666666' } };
  const head = ws.getRow(4);
  rep.columns.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.header;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + NAVY } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    ws.getColumn(i + 1).width = Math.max(c.width || 12, 4);
  });
  head.height = 22;
  rep.rows.forEach((r, ri) => {
    const row = ws.addRow(r.map((v) => (v === null || v === undefined ? '' : v)));
    row.eachCell((cell, ci) => {
      const col: Partial<Column> = rep.columns[ci - 1] || {};
      cell.alignment = { horizontal: col.align || 'left', vertical: 'middle' };
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFCCCCCC' } } };
      if (ri % 2) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF4F7FA' } };
    });
  });
  if (rep.totals) {
    const row = ws.addRow(rep.totals);
    row.font = { bold: true };
  }
  ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: n } };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}

function sendPdf(res: Response, rep: Report, filename: string, orgName: string) {
  const landscape = rep.landscape !== false && rep.columns.length > 6;
  const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 28, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
  doc.pipe(res);

  const pageW = doc.page.width - 56;
  const totalW = rep.columns.reduce((s, c) => s + (c.width || 12), 0);
  const widths = rep.columns.map((c) => ((c.width || 12) / totalW) * pageW);
  const fs = rep.columns.length > 24 ? 5.5 : rep.columns.length > 14 ? 6.5 : rep.columns.length > 8 ? 7.5 : 9;
  const rowH = fs + 9;

  const header = () => {
    try { doc.image(LOGO, 28, 22, { fit: [30, 30] }); } catch { /* logo file missing */ }
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#' + NAVY).text(`${orgName} – ${rep.title}`, 64, 28);
    doc.font('Helvetica').fontSize(8.5).fillColor('#666666').text(`${rep.subtitle || ''}   Generated ${T.fmtStamp(T.stamp())}`, 64);
    doc.moveDown(0.8);
    let x = 28; const y = Math.max(doc.y, 62);
    doc.rect(28, y, pageW, rowH + 2).fill('#' + NAVY);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(fs);
    rep.columns.forEach((c, i) => { doc.text(String(c.header), x + 2, y + 4, { width: widths[i]! - 4, align: c.align || 'left', lineBreak: false, ellipsis: true }); x += widths[i]!; });
    doc.y = y + rowH + 4;
  };
  header();
  const drawRow = (r: Value[], bold: boolean, shade: boolean) => {
    if (doc.y + rowH > doc.page.height - 40) { doc.addPage(); header(); }
    const y = doc.y;
    if (shade) doc.rect(28, y - 1, pageW, rowH).fill('#F1F5F9');
    doc.fillColor('#222222').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs);
    let x = 28;
    r.forEach((v, i) => { doc.text(v === null || v === undefined ? '' : String(v), x + 2, y + 3, { width: widths[i]! - 4, align: rep.columns[i]!.align || 'left', lineBreak: false, ellipsis: true }); x += widths[i]!; });
    doc.y = y + rowH;
  };
  rep.rows.forEach((r, i) => drawRow(r, false, !!(i % 2)));
  if (rep.totals) drawRow(rep.totals, true, false);
  if (!rep.rows.length) { doc.fillColor('#666').font('Helvetica-Oblique').fontSize(10).text('No records for the selected period.', 28, doc.y + 8); }

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.page.margins.bottom = 0; // text below the bottom margin would start a new, blank page
    doc.font('Helvetica').fontSize(7.5).fillColor('#888888')
      .text(`Page ${i + 1} of ${range.count}`, 28, doc.page.height - 22, { width: pageW, align: 'right', lineBreak: false });
  }
  doc.end();
}

// A spreadsheet program runs a cell that starts like a formula, so such text gets a quote in front.
// Real numbers and a lone "-" are left as they are.
function csvCell(v: Value) {
  let s = v === null || v === undefined ? '' : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && s !== '-' && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// UTF-8 with a byte order mark, so that Excel reads names in any language.
function sendCsv(res: Response, rep: Pick<Report, 'columns' | 'rows' | 'totals'>, filename: string) {
  const lines = [rep.columns.map((c) => c.header), ...rep.rows, ...(rep.totals ? [rep.totals] : [])];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
  res.end('\ufeff' + lines.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n');
}

export { sendExcel, sendPdf, sendCsv };
