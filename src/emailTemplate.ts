// The HTML form of every email, made from its subject and plain text when it is sent. The plain text still goes with
// it. Tables and inline styles only (mail programs ignore style sheets); colours and fonts follow public/css/app.css.
// The only image is the logo, carried inside the message, so nothing is fetched when the mail is opened.
import fs from 'fs';
import path from 'path';
import { ROOT } from './paths';

const NAVY = '#17324d', AMBER = '#faa41a', BG = '#f2f5f9', INK = '#1d2733', MUTE = '#5a687c', LINE = '#dde4ec', INFO = '#1f5fa8', INFOBG = '#e6f0fb';
const FONT = "font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
const WRAP = 'word-break:break-word;overflow-wrap:anywhere';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const LOGO_CID = 'logo@hr-portal';
const LOGO_FILE = path.join(ROOT, 'public', 'img', 'logo-emblem.png');
const hasLogo = fs.existsSync(LOGO_FILE);
const attachments = () => (hasLogo ? [{ filename: 'logo.png', path: LOGO_FILE, cid: LOGO_CID, contentDisposition: 'inline' as const }] : []);

const DETAIL = /^(Login|Temporary password|Company code): (.+)$/;
const CODE = /^(Your sign-in code is) (\d{6})$/;
const LINK = /^(?:Sign in: )?(https?:\/\/[^\s"'<>\\]+)$/;

const paragraph = (lines: string[]) => `<p style="margin:0 0 16px;${WRAP}">${lines.map(esc).join('<br>')}</p>`;
const details = (rows: RegExpExecArray[]) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;background:${INFOBG};border-left:4px solid ${NAVY};border-radius:8px"><tr><td style="padding:12px 16px">${rows
  .map(([, label, value]) => `<div style="margin:4px 0;${WRAP}"><span style="display:block;font-size:13px;color:${MUTE}">${esc(label!)}</span><b style="font-size:16px">${esc(value!)}</b></div>`).join('')}</td></tr></table>`;
const bigCode = (label: string, code: string) => `${paragraph([label])}<div style="margin:0 0 16px;padding:16px 8px;background:${INFOBG};border-radius:10px;text-align:center;font-size:34px;font-weight:700;letter-spacing:8px;color:${NAVY}">${code}</div>`;

function buttonLabel(url: string) {
  if (/\/reset\?/.test(url)) return 'Choose a new password';
  if (/\/verify-email\?/.test(url)) return 'Verify email address';
  if (/\/confirm-email\?/.test(url)) return 'Confirm new address';
  if (/\/login(\?|$)/.test(url)) return 'Sign in';
  return 'Open the portal';
}
const button = (url: string) => `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 10px"><tr><td style="background:${NAVY};border-radius:8px"><a href="${esc(url)}" style="display:inline-block;padding:13px 24px;${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">${buttonLabel(url)}</a></td></tr></table>
<p style="margin:0 0 16px;font-size:13px;color:${MUTE};word-break:break-all">Or open this address:<br><a href="${esc(url)}" style="color:${INFO}">${esc(url)}</a></p>`;

// Only a line that is nothing but an address of this portal becomes a link: names and messages typed by people
// must never turn into links elsewhere.
function body(text: string, appUrl: string) {
  return String(text).replace(/\r\n?/g, '\n').split(/\n{2,}/).map((block) => {
    let html = '', plain: string[] = [], rows: RegExpExecArray[] = [];
    const flushPlain = () => { if (plain.length) html += paragraph(plain); plain = []; };
    const flushRows = () => { if (rows.length) html += details(rows); rows = []; };
    for (const line of block.split('\n')) {
      if (!line.trim()) continue;
      const detail = DETAIL.exec(line), code = CODE.exec(line), link = LINK.exec(line.trim());
      const own = link && appUrl && link[1]!.startsWith(`${appUrl}/`) ? link[1]! : null;
      if (detail) { flushPlain(); rows.push(detail); continue; }
      flushRows();
      if (code) { flushPlain(); html += bigCode(code[1]!, code[2]!); } else if (own) { flushPlain(); html += button(own); } else plain.push(line);
    }
    flushPlain(); flushRows();
    return html;
  }).join('');
}

// "brand" is the company's name, or the platform's. "appUrl" is the portal's public address ('' if not set).
function render({ subject, text, brand, appUrl }: { subject: string; text: string; brand: string; appUrl: string }) {
  const logo = hasLogo ? `<td width="52" style="padding-right:12px"><img src="cid:${LOGO_CID}" width="40" height="40" alt="" style="display:block;border:0;background:#ffffff;border-radius:8px;padding:2px"></td>` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${BG}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BG}"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid ${LINE};border-radius:10px;overflow:hidden;${FONT};color:${INK};text-align:left">
<tr><td style="background:${NAVY};border-bottom:4px solid ${AMBER};padding:16px 22px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>${logo}<td style="${FONT};font-size:18px;font-weight:700;color:#ffffff;${WRAP}">${esc(brand)}</td></tr></table></td></tr>
<tr><td style="padding:24px 22px 8px;${FONT};font-size:15px;line-height:1.55;color:${INK}">
<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:${NAVY};${WRAP}">${esc(subject)}</h1>
${body(text, appUrl)}
</td></tr>
<tr><td style="padding:16px 22px;border-top:1px solid ${LINE};${FONT};font-size:12px;line-height:1.6;color:${MUTE};text-align:center">Developed &amp; Managed By <b style="color:${NAVY}">AMDG Media &amp; Technologies</b><br><a href="tel:+916282268453" style="color:${INFO};text-decoration:none">+91 62822 68453</a></td></tr>
</table>
</td></tr></table>
</body>
</html>
`;
}

export { render, attachments };
