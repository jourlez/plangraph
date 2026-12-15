// Preload for the Windows test job (`node --test --import ./test/helpers/win-rm.ts`). git leaves read-only object files and Windows will not delete a read-only file,
// so a test's `fs.rmSync(dir, { recursive: true })` of a repository fails with EPERM. It also fails while a test still holds an index handle open. This clears the read-only attribute, runs the garbage collector (the job passes --expose-gc, which closes a leaked handle) and tries once more.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (process.platform === 'win32') {
  const real = fs.rmSync.bind(fs);
  const writable = (p: string): void => {
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) return;
      fs.chmodSync(p, 0o666);
      if (st.isDirectory()) for (const n of fs.readdirSync(p)) writable(path.join(p, n));
    } catch { /* gone, or not ours to change: the second attempt reports it */ }
  };
  (fs as { rmSync: typeof fs.rmSync }).rmSync = ((p: fs.PathLike, o?: fs.RmOptions): void => {
    try { real(p, o); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw e;
      writable(String(p));
      (globalThis as { gc?: () => void }).gc?.(); // a test that left an index handle to the collector: the collection closes it
      real(p, o);
    }
  }) as typeof fs.rmSync;
  syncBuiltinESMExports();
}
