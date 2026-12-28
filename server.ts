import 'dotenv/config';
import https from 'https';
import app from './src/app';
import * as sheets from './src/sheets';
import * as qr from './src/qr';
import * as mailer from './src/mailer';
import * as saas from './src/saas';
import * as reminders from './src/reminders';
import * as tls from './src/tls';
import { PLATFORM_NAME } from './src/db';

const PORT = Number(process.env.PORT) || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT === undefined ? 3443 : Number(process.env.HTTPS_PORT);
app.locals.httpsPort = HTTPS_PORT || 0;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n${PLATFORM_NAME} is running`);
  console.log(`  This PC : http://localhost:${PORT}`);
  for (const ip of qr.lanAddresses()) console.log(`  Phones  : http://${ip}:${PORT}   (same Wi-Fi / LAN)`);
  console.log(`  Main admin: http://localhost:${PORT}/platform`);
  if (!mailer.configured()) console.log('  Email is off: set SMTP_USER and SMTP_PASS in .env to send notifications.');
  else if (!mailer.linksEnabled()) console.log('  APP_URL is empty: password reset and email verification links are off.');
  sheets.start();
  mailer.start();
  saas.start();
  reminders.start();
});

// Secure address, needed for the live in-app camera scanner.
if (HTTPS_PORT) {
  tls.load().then((creds) => {
    https.createServer(creds, app).listen(HTTPS_PORT, '0.0.0.0', () => {
      for (const ip of qr.lanAddresses()) console.log(`  Secure  : https://${ip}:${HTTPS_PORT}   (live camera scanner; accept the certificate warning once)`);
      console.log('');
    });
  }).catch((e: Error) => console.error('HTTPS disabled:', e.message));
}
