import { sha256, canonicalize } from '../canon.mjs';
import { range, carriedInto, appendRecord } from '../records.mjs';


export class DraftError extends Error {}
export const FIELDS = ['question', 'recommendation', 'because', 'if_wrong', 'instead'];
export const DRAFT_KEYS = ['commitment', 'concerns', ...FIELDS, 'options', 'named_paths', 'cited_decisions'];
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA = /^[0-9a-f]{40}$/;
const REQ = /^[A-Z][A-Z0-9]*-[0-9]{3,}$/;
// Deviation from the plan text: the plan's BAD_CHARS (/[\x00-\x1f\x7f]/) blocks every C0 control
// character, including a horizontal tab (0x09). Task 8's own test puts a literal tab inside the
// `because` field and asserts it survives to the terminal byte for byte, so a tab must validate.
// Narrowed to exclude 0x09 while still refusing newline, carriage return and other controls --
// a tab is a character within one line, not a line separator, so "one non-empty line" still holds.
// Fix round 1 finding 8: \x7f-\x9f (DEL plus the whole C1 control block, which includes U+0085
// NEL) and U+2028/U+2029 (LINE SEPARATOR, PARAGRAPH SEPARATOR) added -- without them a "one
// non-empty line" field could carry a Unicode line terminator the terminal renders as a line
// break, which the C0-only check never caught. An ordinary Unicode character that is not a line
// terminator, such as U+00A0 (non-breaking space), is unaffected.
const BAD_CHARS = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/;

function oneLine(name, v) {
  if (typeof v !== 'string' || v.trim() === '' || BAD_CHARS.test(v)) throw new DraftError(`sudus: draft field ${name} must be one non-empty line`);
  return v;
}

export function parseConcern(token) {
  if (typeof token !== 'string' || token === '' || /\s/.test(token)) throw new DraftError(`sudus: concern token ${JSON.stringify(token)} is malformed`);
  if (token === 'cycle') return { kind: 'cycle', ref: null, n: null };
  if (REQ.test(token)) return { kind: 'requirement', ref: token, n: null };
  const m = /^(finding|item|breach|transaction|contract|decision|retire|wait):(.+?)(?:#([1-9][0-9]*))?$/.exec(token);
  if (!m) throw new DraftError(`sudus: concern token ${token} is malformed`);
  const [, kind, ref, n] = m;
  if (kind === 'decision' && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(ref)) throw new DraftError(`sudus: concern token ${token} needs a decision id`);
  if (kind !== 'contract' && kind !== 'decision' && !SHA.test(ref)) throw new DraftError(`sudus: concern token ${token} needs a log SHA`);
  if ((kind === 'finding') !== (n !== undefined)) throw new DraftError(`sudus: concern token ${token}: only finding takes #n`);
  return { kind, ref, n: n === undefined ? null : Number(n) };
}

export function validateDraft(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new DraftError('sudus: draft must be an object');
  for (const k of Object.keys(d)) if (!DRAFT_KEYS.includes(k) && k !== 'evaluation') throw new DraftError(`sudus: draft has unknown field ${k}`);
  for (const k of DRAFT_KEYS) if (!(k in d)) throw new DraftError(`sudus: draft is missing ${k}`);
  if (typeof d.commitment !== 'string' || !SLUG.test(d.commitment)) throw new DraftError('sudus: draft commitment must be a slug');
  for (const f of FIELDS) oneLine(f, d[f]);
  if (!Array.isArray(d.concerns) || d.concerns.length === 0) throw new DraftError('sudus: draft needs at least one concern');
  d.concerns.forEach(parseConcern);
  // Review of revision 15: a token named twice listed its item twice on wake's "ok closes:" line,
  // as if the ok covered two items. No kind of concern has a use for a repeat.
  const repeated = d.concerns.find((t, i) => d.concerns.indexOf(t) !== i);
  if (repeated !== undefined) throw new DraftError(`sudus: concern token ${repeated} is repeated`);
  for (const k of ['options', 'named_paths', 'cited_decisions']) {
    if (!Array.isArray(d[k]) || !d[k].every((s) => typeof s === 'string')) throw new DraftError(`sudus: draft ${k} must be a list of strings`);
  }
  if ('evaluation' in d && d.evaluation !== null && !SHA.test(d.evaluation)) throw new DraftError('sudus: draft evaluation must be a log SHA');
  return d;
}

export function draftDigest(d) {
  const { evaluation, ...ten } = validateDraft(d);
  return sha256(canonicalize(ten));
}

const FINDING_KINDS = new Set(['review', 'report', 'acceptance']);
const RECORD_KIND = { item: 'item', breach: 'scope-breach', transaction: 'command-intent', retire: 'item', wait: 'item' };

export function escalationsFor(log, slug) { return log.filter((r) => r.kind === 'escalation' && r.payload.slug === slug); }

export function openRange(log, slug) {
  const r = range(log);
  if (!r.start || r.closed || r.start.payload.slug !== slug) throw new DraftError(`sudus: no open commitment ${slug}`);
  return r;
}

// `adr`: the decision lines (lib/adr.mjs readAdr). Review of 3.8.2: a `decision:` token was
// checked for its shape only, so an escalation could name a decision that never existed.
export function checkConcerns(d, log, r, adr) {
  for (const token of d.concerns) {
    const c = parseConcern(token);
    if (c.kind === 'decision' && !adr.some((l) => l.kind === 'decision' && l.id === c.ref)) throw new DraftError(`sudus: no decision ${c.ref} in docs/decisions.jsonl`);
    if (c.kind === 'requirement' && !r.start.payload.requirements.some((q) => q.requirement === c.ref)) throw new DraftError(`sudus: ${c.ref} is not in the frozen set`);
    if (c.kind === 'finding') {
      // Issue #22: a finding a supersession carried in sits before the range. Wake names its
      // resolution "or an escalation disputes it", so an escalation may concern it too. Only the
      // supersession that opened this commitment counts (issue #32).
      const carried = carriedInto(log, r.start).has(c.ref);
      const src = r.records.find((x) => x.sha === c.ref) ?? (carried ? log.find((x) => x.sha === c.ref) : undefined);
      if (!src) throw new DraftError(`sudus: no record ${c.ref} in the open range or carried into it`);
      if (!FINDING_KINDS.has(src.kind) || !src.payload.findings.some((f) => f.n === c.n)) throw new DraftError(`sudus: ${c.ref} has no finding ${c.n}`);
    }
    if (RECORD_KIND[c.kind] && !log.some((x) => x.sha === c.ref && x.kind === RECORD_KIND[c.kind])) throw new DraftError(`sudus: no ${RECORD_KIND[c.kind]} record ${c.ref}`);
    if (c.kind === 'retire') {
      const it = log.find((x) => x.sha === c.ref);
      if (it.payload.kind !== 'backlog') throw new DraftError(`sudus: item ${it.payload.slug} is a ${it.payload.kind} item; only a backlog item is retired by escalation; when the developer drops it, record their words with sudus retire ${it.payload.slug} --quote "<their words>"`);
      if (log.some((x) => x.kind === 'promotion' && x.payload.item === c.ref)) throw new DraftError(`sudus: item ${it.payload.slug} was promoted; it is not retired`);
      const by = retiredBy(log, c.ref);
      if (by) throw new DraftError(`sudus: item ${it.payload.slug} was retired by ${retiredHow(log, by)}`);
    }
    // Issue #29 (spec revision 15): `wait:<item>` asks the developer to let the next feature go
    // ahead of a waiting backlog item; the same item checks as retire, plus one wait at a time.
    if (c.kind === 'wait') {
      const it = log.find((x) => x.sha === c.ref);
      if (it.payload.kind !== 'backlog') throw new DraftError(`sudus: item ${it.payload.slug} is a ${it.payload.kind} item; only a backlog item waits`);
      // The wait ends at the next done record, so one asked under an open commitment would end
      // at that commitment's own Done and change nothing: it is asked after Done.
      if (r.start && !r.closed) throw new DraftError(`sudus: item ${it.payload.slug} waits after Done; ${r.start.payload.slug} is open`);
      if (log.some((x) => x.kind === 'promotion' && x.payload.item === c.ref)) throw new DraftError(`sudus: item ${it.payload.slug} was promoted; it does not wait`);
      const by = retiredBy(log, c.ref);
      if (by) throw new DraftError(`sudus: item ${it.payload.slug} was retired by ${retiredHow(log, by)}`);
      const w = waitedBy(log, c.ref);
      if (w) throw new DraftError(`sudus: item ${it.payload.slug} already waits until the next Done by the developer's ok on escalation ${w}`);
    }
  }
}

// Issue #29: the developer's ok on an escalation naming `wait:<item>` lets wake say Done while the
// backlog item waits, so the next feature goes ahead of it. The wait lasts until the next done
// record after the ok: after that Done, wake names the item's promotion again, and another ok is
// needed for it to wait again. An instead answer, or no answer, leaves the item first in line.
export function waitedBy(log, itemSha) { return itemHolds(log).waited(itemSha); }

// Issue #24: a backlog item another commitment already delivered could leave the backlog only by
// promotion, a full commitment and review that changes nothing. An escalation whose concerns name
// `retire:<item>` retires it on the developer's ok, and wake stops naming its promotion. The token
// is its own, not `item:`: an ok on a capture escalation (`item:`) says the item is outside the
// commitment, not that it is dropped. A retirement may be asked for after Done, with the finished
// commitment's slug, since no other commitment is open then. Issue #34 (spec revision 17): a
// retirement record, the developer's words recorded by `sudus retire`, retires the items it names
// too, and is the only way a next-feature item is retired.
export function retiredBy(log, itemSha) { return itemHolds(log).retired(itemSha); }

// retiredBy and waitedBy for every backlog item, from one reading of the log. Issue #57: asked
// item by item, each answer scanned the whole log, so wake's backlog checks grew with the items
// times the log; 4.2.9 fixed waitedBy finding its ok once per record, and the per-item scans
// stayed. A caller asking about many items builds this once and asks it for each.
export function itemHolds(log) {
  const states = escalationStates(log), byToken = concernIndex(log);
  const ok = (e) => states.get(e.sha).ok;
  const at = new Map(), retirements = new Map();
  let lastDone = -1;
  log.forEach((r, i) => {
    if (!at.has(r.sha)) at.set(r.sha, i);
    const kind = r.kind;
    if (kind === 'done') lastDone = i;
    else if (kind === 'retirement') for (const it of r.payload.items) if (!retirements.has(it)) retirements.set(it, r.sha);
  });
  return {
    // The first escalation naming retire:<item> that the developer answered ok, else the first
    // retirement record naming the item.
    retired: (item) => (byToken.get(`retire:${item}`) ?? []).find(ok)?.sha ?? retirements.get(item) ?? null,
    // The last escalation naming wait:<item> that the developer answered ok, while no done record
    // follows that ok.
    waited: (item) => {
      const e = (byToken.get(`wait:${item}`) ?? []).findLast(ok);
      return e && !(lastDone > at.get(states.get(e.sha).final.sha)) ? e.sha : null;
    },
  };
}

// How retiredBy's record retired the item, for a refusal to name.
export function retiredHow(log, sha) {
  return log.find((x) => x.sha === sha)?.kind === 'retirement' ? `the developer's words in retirement ${sha}` : `the developer's ok on escalation ${sha}`;
}

export function rangeFor(log, d) {
  if (!d.concerns.every((t) => t.startsWith('retire:') || t.startsWith('wait:'))) return openRange(log, d.commitment);
  const r = range(log);
  if (!r.start || r.start.payload.slug !== d.commitment) throw new DraftError(`sudus: ${d.commitment} is not the latest commitment`);
  return r;
}

// The escalation record's payload shape, in one place: escalate() (validated, concern-checked)
// and lib/cycle.mjs's writeCycleEscalation (a cycle escalation, which targets no open commitment
// when none is open and carries no concern token to check) both write through this, so neither
// duplicates the field list or the 'escalation' kind name.
export function writeEscalation(cwd, target, fields) {
  const payload = { slug: target, concerns: Array.isArray(fields.concerns) ? fields.concerns.join(' ') : fields.concerns, evaluation: fields.evaluation ?? null };
  for (const f of FIELDS) payload[f] = fields[f];
  return appendRecord(cwd, 'escalation', target, payload);
}

// Issue #71 (spec revision 21): rests_on also names the requirements among the draft's concerns,
// so a decision a supersession carries holds the commitment that names one of them.
export function decisionFields(d) {
  return { title: d.question, rests_on: [d.because, ...d.concerns.filter((t) => REQ.test(t))], wrong_if: d.if_wrong, body: `${d.recommendation} Instead: ${d.instead}`, named_paths: d.named_paths };
}

// An escalation's state from its acts: the answers and replies naming it, in log order.
function stateOf(acts) {
  const answers = acts.filter((r) => r.kind === 'answer');
  const final = answers.find((a) => a.payload.kind !== 'ask') ?? null;
  if (final) return { status: 'answered', answers, final, lastAsk: null };
  const last = acts.at(-1) ?? null;
  const lastAsk = last && last.kind === 'answer' ? last : null;
  return { status: lastAsk ? 'asked' : 'open', answers, final: null, lastAsk };
}
export function escalationState(log, escalationSha) {
  const i = log.findIndex((r) => r.sha === escalationSha);
  return stateOf(log.slice(i + 1).filter((r) => (r.kind === 'answer' || r.kind === 'reply') && r.payload.escalation === escalationSha));
}
// Issue #57: escalationState for every escalation, in one pass that files each answer and reply
// under the escalation it names. Asked escalation by escalation, each one scanned the whole log,
// so wake's escalation and finding checks grew with the escalations times the log. Each entry
// also carries its acts, and ok: answered with an ok.
export function escalationStates(log) {
  const acts = new Map();
  for (const r of log) {
    const kind = r.kind;
    if (kind === 'escalation') { if (!acts.has(r.sha)) acts.set(r.sha, []); }
    else if (kind === 'answer' || kind === 'reply') acts.get(r.payload.escalation)?.push(r);
  }
  const out = new Map();
  for (const [sha, a] of acts) {
    const st = stateOf(a);
    out.set(sha, { ...st, acts: a, ok: st.status === 'answered' && st.final.payload.kind === 'ok' });
  }
  return out;
}

export function unanswered(log) {
  const states = escalationStates(log);
  return log.filter((r) => r.kind === 'escalation').flatMap((e) => {
    const st = states.get(e.sha);
    return st.status === 'answered' ? [] : [{ sha: e.sha, target: e.target, payload: e.payload, awaiting: st.status === 'asked' ? 'reply' : 'answer' }];
  });
}

// Fix round 1 finding 5 (plan 09 review, ruling): settled only by the developer's ok answer, not
// by any non-ask final answer. An `instead` answer directs different work; it does not settle
// the dispute. Any caller of this function (plan 10's ledger among them) gets the correction for
// free without re-parsing the log itself.
//
// Issue #23: a dispute is "an escalation naming the finding" (section 2), so an escalation whose
// concerns name several findings disputes each of them, and one ok closes them all.
export function disputes(log, record, n) {
  const e = concerns(log, `finding:${record}#${n}`).find((x) => {
    const st = escalationState(log, x.sha);
    return st.status === 'answered' && st.final.payload.kind === 'ok';
  });
  return e ? e.sha : null;
}

export function concerns(log, token) {
  return log.filter((e) => e.kind === 'escalation' && e.payload.concerns.split(' ').includes(token));
}
// Issue #57: concerns() for every token at once, in one pass: token -> the escalations naming it,
// in log order, each once however often its concerns repeat the token.
export function concernIndex(log) {
  const by = new Map();
  for (const e of log) {
    if (e.kind !== 'escalation') continue;
    for (const t of new Set(e.payload.concerns.split(' '))) {
      if (!by.has(t)) by.set(t, []);
      by.get(t).push(e);
    }
  }
  return by;
}
export function escalatedRequirement(log, req) { return concerns(log, req).length > 0; }
