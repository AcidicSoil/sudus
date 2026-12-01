import { appendFile, readFile } from 'node:fs/promises';
import { gitPath } from '../gitx.mjs';
import { sha256 } from '../canon.mjs';


const MANAGED_LEDGER = 'sudus-managed';

// Fix round 1 item 2: the local record of exactly what an assigned command wrote, so
// kernelManagedValid can tell that exact mutation apart from a hand edit that merely looks
// canonical and schema-valid. One line per write: "<path><TAB><sha256 of the bytes>".
// Fix round 2 item 3: keyed with a tab, not a space -- a space-separated line misreads a path
// that itself contains a space (indexOf(' ') would split inside the path, not after it).
export async function recordManagedWrite(cwd, path, bytes) {
  await appendFile(await gitPath(cwd, MANAGED_LEDGER), `${path}\t${sha256(bytes)}\n`);
}
export async function managedWriteDigest(cwd, path) {
  let text;
  try { text = await readFile(await gitPath(cwd, MANAGED_LEDGER), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let latest = null;
  for (const line of text.split('\n')) {
    const sp = line.indexOf('\t');
    if (sp > 0 && line.slice(0, sp) === path) latest = line.slice(sp + 1);
  }
  return latest;
}
