require('dotenv').config();
const app = require('./src/app');
const sheets = require('./src/sheets');
const qr = require('./src/qr');
const mailer = require('./src/mailer');
const saas = require('./src/saas');
const { PLATFORM_NAME } = require('./src/db');

const PORT = Number(process.env.PORT) || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT === undefined ? 3443 : Number(process.env.HTTPS_PORT);
app.locals.httpsPort = HTTPS_PORT || 0;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n${PLATFORM_NAME} is running`);
  console.log(`  This PC : http://localhost:${PORT}`);
  for (const ip of qr.lanAddresses()) console.log(`  Phones  : http://${ip}:${PORT}   (same Wi-Fi / LAN)`);
  console.log(`  Main admin: http://localhost:${PORT}/platform`);
  if (!mailer.configured()) console.log('  Email is off: set SMTP_USER and SMTP_PASS in .env to send notifications.');
  sheets.start();
  mailer.start();
  saas.start();
});

// Secure address, needed for the live in-app camera scanner.
if (HTTPS_PORT) {
  require('./src/tls').load().then((creds) => {
    require('https').createServer(creds, app).listen(HTTPS_PORT, '0.0.0.0', () => {
      for (const ip of qr.lanAddresses()) console.log(`  Secure  : https://${ip}:${HTTPS_PORT}   (live camera scanner; accept the certificate warning once)`);
      console.log('');
    });
  }).catch((e) => console.error('HTTPS disabled:', e.message));
}
