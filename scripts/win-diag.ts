// TEMPORARY: prints what Node reports for one file by path and by handle on this host, so the Windows file-identity rule rests on data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-')), f = path.join(d, 'a.txt');
fs.writeFileSync(f, 'x');
const pick = (s: fs.Stats) => JSON.stringify({ dev: s.dev, ino: s.ino, size: s.size, ctimeMs: s.ctimeMs, birthtimeMs: s.birthtimeMs, nlink: s.nlink });
const l = fs.lstatSync(f), fd = fs.openSync(f, 'r'), s = fs.fstatSync(fd);
console.log('DIAG lstat ' + pick(l)); console.log('DIAG fstat ' + pick(s)); fs.closeSync(fd);
try { fs.symlinkSync(f, path.join(d, 'l')); console.log('DIAG symlink ok'); } catch (e) { console.log('DIAG symlink ' + (e as Error).message); }
