// Run by tenancy.ts when testing on a real database: a second app process on the same database. It stops when the
// test does (its standard input closes).
import type { AddressInfo } from 'net';
import app from '../src/app';

const server = app.listen(0, () => console.log('PORT ' + (server.address() as AddressInfo).port));
server.keepAliveTimeout = 120000;
process.stdin.on('end', () => process.exit(0)).resume();
