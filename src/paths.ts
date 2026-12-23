// The project root, where views/, public/, data/ and uploads/ live. Compiled files run from dist/src,
// while a compiler that leaves them in place (src/) needs one level less.
import path from 'path';

const up = path.resolve(__dirname, '..');
export const ROOT = path.basename(up) === 'dist' ? path.dirname(up) : up;
