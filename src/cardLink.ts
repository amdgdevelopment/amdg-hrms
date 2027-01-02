// The link in the QR on an ID card: <company code>.<employee id>.<signature>. The signature is 128 bits of an HMAC
// over company and employee ids, so a link cannot be guessed or changed into another person's. It only shows card
// details (routes/cardScan.ts) and can never mark attendance, which needs a live token under /a/.
import crypto from 'crypto';
import type { Request } from 'express';
import * as saas from './saas';
import secret from './secret';
import * as mailer from './mailer';
import * as qr from './qr';
import * as tenant from './tenant';
import type { Company } from './types/rows';

const sign = (companyId: number, employeeId: number) => crypto.createHmac('sha256', secret())
  .update(`card|${companyId}|${employeeId}`).digest().subarray(0, 16).toString('base64url');

// For a person of the current company. The configured address (APP_URL, else PUBLIC_BASE_URL) is used when there is
// one, so that a printed card never depends on the Host header of whoever printed it.
function cardUrl(req: Request, employeeId: number) {
  const company = tenant.current()!;
  const base = mailer.appUrl() || qr.baseUrl(req, false);
  return `${base}/id/${company.slug}.${employeeId}.${sign(company.id, employeeId)}`;
}

// The company and employee a link is for, or null if it is not one of ours. No company data is read here.
function readCardToken(token: string): { company: Company; employeeId: number } | null {
  const m = /^([a-z0-9-]{3,30})\.([1-9]\d{0,8})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (!m) return null;
  const company = saas.companyBySlug(m[1]);
  if (!company) return null;
  const employeeId = Number(m[2]);
  // Both are 22 characters. Compared as text, so that only the exact signature passes.
  return crypto.timingSafeEqual(Buffer.from(m[3]!), Buffer.from(sign(company.id, employeeId))) ? { company, employeeId } : null;
}

export { cardUrl, readCardToken };
