// Vercel only finds functions in committed files, so this one line loads the compiled entry (src/vercel.ts).
module.exports = require('../dist/src/vercel');
