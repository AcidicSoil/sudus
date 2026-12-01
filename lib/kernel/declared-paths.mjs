import { sha256, canonicalize } from '../canon.mjs';


export function declaredPaths(mechanisms, lease) {
  const out = new Set();
  for (const m of Object.values(mechanisms)) for (const p of [...m.definition.inputs, ...(m.definition.documents || [])]) out.add(p);
  for (const p of lease?.touch || []) out.add(p);
  return out;
}

// A trailing slash on a declared input (src/, in a definition written by hand or before declare
// validated inputs) names the same directory: without this, src/ covered nothing (review of 3.5.0).
export function isDeclared(path, declared) {
  for (const input of declared) {
    const d = input.replace(/\/+$/, '');
    if (path === d || path.startsWith(d + '/')) return true;
  }
  return false;
}

// Issue #39: `open` is the open commitment, {slug, requirements}. A lease on its slug (resolve SLUG,
// for a finding) covers the inputs of every mechanism its requirements name: no mechanism declares
// a slug, so that lease covered nothing and every file a fix changed was named commit.
export function leaseCovers(lease, mechanisms, path, open = null) {
  if (!lease) return false;
  if ((lease.touch || []).includes(path)) return true;
  const targets = open && lease.target === open.slug ? open.requirements : [lease.target];
  const owning = Object.fromEntries(Object.entries(mechanisms).filter(([, m]) => m.definition.requirements.some((r) => targets.includes(r))));
  return isDeclared(path, declaredPaths(owning, null));
}

export function declarationSetDigest(mechanisms) {
  const set = Object.fromEntries(Object.keys(mechanisms).sort().map((n) => [n, mechanisms[n].definitionDigest]));
  return sha256(canonicalize(set));
}
