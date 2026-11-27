#!/usr/bin/env node
// ccfind - BM25 full-text search over local Claude Code transcripts.
// Subcommands: index, search, show, open, pick, stats, bench, install, uninstall
// No network calls. Reads ~/.claude/projects/*/*.jsonl, writes ~/.claude/ccfind/.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
// Where Claude Code keeps its state. `CLAUDE_CONFIG_DIR` is Claude Code's own
// override, so honouring it is the difference between finding a user's history
// and reporting that they have none; `CCFIND_CONFIG_DIR` points ccfind at a
// different corpus than the CLI is using, which is how the demo is recorded
// against a synthetic history instead of somebody's real one.
const CONFIG = process.env.CCFIND_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR
             || path.join(HOME, '.claude');
const PROJECTS = path.join(CONFIG, 'projects');
const STORE = path.join(CONFIG, 'ccfind');
const DOCS = path.join(STORE, 'docs.jsonl');
const INDEX = path.join(STORE, 'index.bin');
const OLD_INDEX = path.join(STORE, 'index.json.gz');   // before index.bin
const STATE = path.join(STORE, 'state.json');
// Held for the length of one rebuild. SKILL.md has every session run `index`
// before it searches, so two sessions starting together is the ordinary case,
// not a corner one.
const LOCK = path.join(STORE, 'index.lock');

// Field weights: a hit in what the user actually asked outranks a hit in
// scrollback from a grep that happened to print the word.
const FIELD_WEIGHT = { title: 3.5, prompt: 3.0, answer: 1.5, thinking: 0.7, tool: 1.0, output: 0.5, summary: 0.4 };
const FIELDS = ['title', 'prompt', 'answer', 'thinking', 'tool', 'output', 'summary'];
const IDXV = 7;
const CHUNK = 1000;           // chars per indexed chunk
const MAX_TOOL_INPUT = 2000;  // truncate tool args
const MAX_TOOL_OUTPUT = 16000;// truncate tool results
const K1 = 1.2, B = 0.75;
const MAX_DF_RATIO = 0.4;     // ignore terms present in >40% of chunks
const SUBTOKEN_QUERY_WEIGHT = 0.35; // "kube-vip" must beat every stray "kube"
const STEM_QUERY_WEIGHT = 0.35;     // "алертах" finds "алерты", below an exact hit

// Claude Code marks its own process environment per session, and every one of
// those marks is wrong for a window we are about to open on a *different*
// session. `CLAUDE_CODE_CHILD_SESSION` is the one that costs data: inherited by
// the resumed run, it turns transcript saving off, so that conversation is never
// written to disk and ccfind can never find it again. The rest are this session's
// identity and its IPC channel, equally wrong to hand to another run. Settings
// the user actually chose - `CLAUDE_CONFIG_DIR` above all - are deliberately
// absent from this list and pass through untouched.
const SESSION_MARKERS = [
  'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID',
];
const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of SESSION_MARKERS) delete env[k];
  return env;
};

// ---------------------------------------------------------------- tokenizer

const SPLIT = /[^\p{L}\p{N}_.-]+/u;
const CAMEL = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;

// Russian inflects a noun into a dozen forms and BM25 compares strings, so a
// question about "алертах" missed every session that said "алерты". The index
// keeps words as written; a Cyrillic word in a query also matches, at a lower
// weight, every indexed form sharing its Snowball stem (see stemPostings).
// Latin words, identifiers and mixed tokens are matched exactly as typed.
// https://snowballstem.org/algorithms/russian/stemmer.html
const RU_WORD = /^[а-яё]+$/;
const RU_VOWEL = new Set('аеиоуыэюя');
const byLength = (...lists) => lists.flat().sort((a, b) => b.length - a.length);
const RU_GERUND1 = new Set(['в', 'вши', 'вшись']);
const RU_PARTICIPLE1 = new Set(['ем', 'нн', 'вш', 'ющ', 'щ']);
const RU_VERB1 = new Set(['ла', 'на', 'ете', 'йте', 'ли', 'й', 'л', 'ем', 'н', 'ло', 'но', 'ет', 'ют',
  'ны', 'ть', 'ешь', 'нно']);
const RU = {
  gerund: byLength([...RU_GERUND1], ['ив', 'ивши', 'ившись', 'ыв', 'ывши', 'ывшись']),
  reflexive: byLength(['ся', 'сь']),
  adjective: byLength(['ее', 'ие', 'ые', 'ое', 'ими', 'ыми', 'ей', 'ий', 'ый', 'ой', 'ем', 'им', 'ым',
    'ом', 'его', 'ого', 'ему', 'ому', 'их', 'ых', 'ую', 'юю', 'ая', 'яя', 'ою', 'ею']),
  participle: byLength([...RU_PARTICIPLE1], ['ивш', 'ывш', 'ующ']),
  verb: byLength([...RU_VERB1], ['ила', 'ыла', 'ена', 'ейте', 'уйте', 'ите', 'или', 'ыли', 'ей', 'уй',
    'ил', 'ыл', 'им', 'ым', 'ен', 'ило', 'ыло', 'ено', 'ят', 'ует', 'уют', 'ит', 'ыт', 'ены', 'ить',
    'ыть', 'ишь', 'ую', 'ю']),
  noun: byLength(['а', 'ев', 'ов', 'ие', 'ье', 'е', 'иями', 'ями', 'ами', 'еи', 'ии', 'и', 'ией', 'ей',
    'ой', 'ий', 'й', 'иям', 'ям', 'ием', 'ем', 'ам', 'ом', 'о', 'у', 'ах', 'иях', 'ях', 'ы', 'ь', 'ию',
    'ью', 'ю', 'ия', 'ья', 'я']),
  derivational: byLength(['ост', 'ость']),
  tidy: byLength(['ейш', 'ейше', 'н', 'ь']),
};

// Where the longest ending from `list` starts, if it lies at or after `lim`.
// As in Snowball, a match whose condition fails is not retried shorter: an
// ending from `afterAYa` counts only right after а or я.
function ending(w, lim, list, afterAYa) {
  for (const e of list) {
    const at = w.length - e.length;
    if (at < lim || !w.endsWith(e)) continue;
    if (afterAYa?.has(e) && !(at - 1 >= lim && (w[at - 1] === 'а' || w[at - 1] === 'я'))) return null;
    return at;
  }
  return null;
}

function snowballRu(word) {
  let w = word.replace(/ё/g, 'е');
  // RV starts after the first vowel, R2 after vowel, consonant, vowel, consonant.
  const n = w.length;
  let i = 0, rv = n, r2 = n;
  while (i < n && !RU_VOWEL.has(w[i])) i++;
  if (i < n) {
    rv = ++i;
    while (i < n && RU_VOWEL.has(w[i])) i++;
    if (i < n) {
      i++;
      while (i < n && !RU_VOWEL.has(w[i])) i++;
      if (i < n) {
        i++;
        while (i < n && RU_VOWEL.has(w[i])) i++;
        if (i < n) r2 = i + 1;
      }
    }
  }
  let at = ending(w, rv, RU.gerund, RU_GERUND1);
  if (at !== null) w = w.slice(0, at);
  else {
    at = ending(w, rv, RU.reflexive);
    if (at !== null) w = w.slice(0, at);
    at = ending(w, rv, RU.adjective);
    if (at !== null) {
      w = w.slice(0, at);
      at = ending(w, rv, RU.participle, RU_PARTICIPLE1);
      if (at !== null) w = w.slice(0, at);
    } else {
      at = ending(w, rv, RU.verb, RU_VERB1);
      if (at === null) at = ending(w, rv, RU.noun);
      if (at !== null) w = w.slice(0, at);
    }
  }
  if (w.length > rv && w.endsWith('и')) w = w.slice(0, -1);
  at = ending(w, Math.max(rv, r2), RU.derivational);
  if (at !== null) w = w.slice(0, at);
  at = ending(w, rv, RU.tidy);
  if (at !== null) {
    const e = w.slice(at);
    if (e === 'ь') w = w.slice(0, at);
    else if (e === 'н') { if (at - 1 >= rv && w[at - 1] === 'н') w = w.slice(0, at); }
    else {
      w = w.slice(0, at);
      if (w.length - 2 >= rv && w.endsWith('нн')) w = w.slice(0, -1);
    }
  }
  return w;
}

// The same few thousand words make up most of a history; stem each once.
const stemCache = new Map();
function stem(word) {
  if (!RU_WORD.test(word)) return word;
  let s = stemCache.get(word);
  if (s === undefined) {
    s = snowballRu(word);
    if (stemCache.size < 200000) stemCache.set(word, s);
  }
  return s;
}

function variants(raw) {
  // Returns [full, ...subtokens] for one whitespace-delimited word.
  const t = raw.replace(/^[.\-]+|[.\-]+$/g, '');
  if (!t || t.length > 64) return [];
  const out = [t.toLowerCase()];
  if (/[._-]/.test(t)) {
    for (const p of t.split(/[._-]+/)) if (p.length > 1) out.push(p.toLowerCase());
  }
  if (CAMEL.test(t)) {
    for (const p of t.split(CAMEL)) if (p.length > 1) out.push(p.toLowerCase());
  }
  return [...new Set(out)];
}

export function tokenize(text) {
  const out = [];
  for (const raw of String(text).split(SPLIT)) {
    if (raw) out.push(...variants(raw));
  }
  return out;
}

// Query tokens carry weights: the compound the user typed counts full, the
// pieces it decomposes into count little. Without this, "kube-vip" ranks every
// exchange that ever said "kube" alongside the ones about the VIP itself.
function queryTerms(q) {
  const w = new Map();
  const full = new Set();
  for (const raw of String(q).split(SPLIT)) {
    if (!raw) continue;
    const vs = variants(raw);
    if (!vs.length) continue;
    full.add(vs[0]);
    w.set(vs[0], Math.max(w.get(vs[0]) || 0, 1.0));
    for (const sub of vs.slice(1)) {
      if (full.has(sub)) continue;
      w.set(sub, Math.max(w.get(sub) || 0, SUBTOKEN_QUERY_WEIGHT));
    }
  }
  for (const f of full) w.set(f, 1.0);
  return { weights: w, full: [...full] };
}

// ---------------------------------------------------------------- extraction

const B64ISH = /^[A-Za-z0-9+/=\s]{400,}$/;

// Injected context is not something the user typed. Indexing it as a prompt
// (weight 3.0) would rank hook boilerplate above real questions, and showing it
// as the "ask" line makes a correct hit look wrong.
const INJECTED = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g,
  /<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g,
  /<command-name>[\s\S]*?<\/command-name>/g,
  /<command-message>[\s\S]*?<\/command-message>/g,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g,
  // `/ccfind which session had the coredns fix` - the words inside the tag are
  // the user's actual question. Dropping the whole element threw away the prompt of
  // every slash-command turn; only the wrapper is boilerplate.
  /<\/?command-args>/g,
  /<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/g,
  /^[ \t]*(?:UserPromptSubmit|SessionStart)[^\n]*hook[^\n]*$/gm,
  /\[Image #\d+\]/g,
];

function cleanPrompt(text) {
  let t = String(text);
  for (const re of INJECTED) t = t.replace(re, ' ');
  return t.trim();
}

function textOfToolResult(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && b.type === 'text' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function* fieldsOf(entry) {
  const msg = entry.message;
  if (!msg || typeof msg !== 'object') return;
  const role = msg.role;
  const content = msg.content;
  // A compaction summary is written by Claude, not asked by the user, and it
  // repeats every topic of the session it replaces. Indexed as a prompt it would
  // let a continuation outrank the session that did the work, and it would
  // supply the "ask" line. Own field, lowest weight: still findable, never wins.
  const userField = entry.isCompactSummary ? 'summary' : 'prompt';
  // A meta turn is injected, not typed: the body of a skill the model loaded, the
  // "messages below were generated by the user" caveat, an image-cache path,
  // "Continue from where you left off." 145 of 969 user turns in the test corpus.
  // Indexed as prompts they rank a skill's own README above the question it
  // answered - which is exactly what happened to this tool's own transcript.
  if (entry.isMeta && role === 'user') return;

  if (typeof content === 'string') {
    if (role === 'user') {
      const c = cleanPrompt(content);
      if (c) yield { field: userField, text: c };
    }
    return;
  }
  if (!Array.isArray(content)) return;

  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    switch (b.type) {
      case 'text': {
        if (role === 'user') {
          const c = cleanPrompt(b.text || '');
          if (c) yield { field: userField, text: c };
        } else if (b.text) {
          yield { field: 'answer', text: b.text };
        }
        break;
      }
      case 'thinking':
        if (b.thinking) yield { field: 'thinking', text: b.thinking };
        break;
      case 'tool_use': {
        let args = '';
        try { args = JSON.stringify(b.input ?? {}); } catch { args = ''; }
        yield { field: 'tool', text: `${b.name || ''} ${args.slice(0, MAX_TOOL_INPUT)}` };
        break;
      }
      case 'tool_result': {
        const t = textOfToolResult(b.content).slice(0, MAX_TOOL_OUTPUT);
        if (t && !B64ISH.test(t)) yield { field: 'output', text: t };
        break;
      }
      default:
        break; // image, server_tool_use, advisor_tool_result (encrypted): nothing to index
    }
  }
}

function chunks(text) {
  const s = text.replace(/\s+/g, ' ').trim();
  if (!s) return [];
  if (s.length <= CHUNK) return [s];
  const out = [];
  let i = 0;
  while (i < s.length) {
    let end = Math.min(i + CHUNK, s.length);
    if (end < s.length) {
      const sp = s.lastIndexOf(' ', end);
      if (sp > i + CHUNK * 0.6) end = sp;
    }
    out.push(s.slice(i, end));
    i = end;
  }
  return out;
}

// ---------------------------------------------------------------- index build

// Transcripts only ever grow, so an update reads only what was added since the
// last build. The index keeps, per file, how far it has read, what the parser
// knew at that point, and a fingerprint of the bytes just before it. A file
// that shrank or whose earlier bytes changed is read again from the start, and
// a file that is gone takes its documents with it. Whichever way it gets
// there, an update writes the index a full rebuild of the same files would.
const READ_CHUNK = 8 << 20;
const PRINT_BYTES = 1024;

function listTranscripts() {
  const files = [];
  for (const dir of safeReaddir(PROJECTS)) {
    const dp = path.join(PROJECTS, dir);
    if (!safeStat(dp)?.isDirectory()) continue;
    for (const f of safeReaddir(dp)) {
      if (f.endsWith('.jsonl')) files.push(path.join(dir, f));
    }
  }
  // readdir order is whatever the file system keeps. Sorted, a session lands in
  // the same place whether the index was updated or rebuilt.
  return files.sort();
}

// A hash of the bytes just before `done`. A file that only grew still has
// them; one replaced wholesale, as a sync tool does, almost never does, and
// size alone cannot tell the two apart.
function printOf(abs, done) {
  const n = Math.min(done, PRINT_BYTES);
  if (!n) return '';
  let fd = null;
  try {
    fd = fs.openSync(abs, 'r');
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, done - n);
    return crypto.createHash('sha1').update(buf.subarray(0, got)).digest('base64');
  } catch {
    return null;
  } finally { if (fd !== null) fs.closeSync(fd); }
}

// Calls onLine for every line in [start, end) and returns the offset just past
// the last one it took. Offsets come from Buffers, since a string's length is
// not its size in bytes once Cyrillic is involved, and readline cannot report
// where it is in the file. Splitting on newline bytes alone also keeps a line
// whole when its text holds U+2028 or U+2029, which readline breaks lines on.
// A last line without a newline is taken only if it parses: then the file just
// lacks a trailing newline. Anything else is a write still in progress, and the
// next update reads it from the returned offset.
function readLines(abs, start, end, onLine) {
  let done = start;
  if (end <= start) return done;
  const fd = fs.openSync(abs, 'r');
  try {
    let buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - start));
    let base = start, len = 0;
    while (base + len < end) {
      if (len === buf.length) {
        const bigger = Buffer.allocUnsafe(buf.length * 2);
        buf.copy(bigger, 0, 0, len);
        buf = bigger;
      }
      const got = fs.readSync(fd, buf, len, Math.min(buf.length - len, end - base - len), base + len);
      if (!got) break;
      len += got;
      const view = buf.subarray(0, len);
      let from = 0, nl;
      while ((nl = view.indexOf(10, from)) !== -1) {
        if (nl > from) onLine(buf.toString('utf8', from, nl));
        from = nl + 1;
      }
      if (from) {
        done = base + from;
        buf.copy(buf, 0, from, len);
        base += from;
        len -= from;
      }
    }
    if (len) {
      const last = buf.toString('utf8', 0, len);
      let whole = true;
      try { JSON.parse(last); } catch { whole = false; }
      if (whole) { onLine(last); done = base + len; }
    }
  } finally { fs.closeSync(fd); }
  return done;
}

// The index as it is on disk, past the in-process cache. A builder that waited
// for the lock has to work from what the last builder wrote.
function loadIndex() {
  let idx = null;
  try { idx = parseIndex(fs.readFileSync(INDEX)); } catch { return null; }
  // An update merges by term order and a lookup bisects on it, so a builder
  // checks it before trusting the file; one string compare per term.
  if (idx.v === IDXV) {
    let prev = idx.T ? termAt(idx, 0) : '';
    for (let i = 1; i < idx.T; i++) {
      const t = termAt(idx, i);
      if (byTerm(prev, t) >= 0) return null;
      prev = t;
    }
  }
  return idx;
}

// An index an update can start from: this layout, with the document file it
// was written with.
function usable(idx) {
  return !!idx && idx.v === IDXV && Array.isArray(idx.src) && safeStat(DOCS)?.size === idx.docsBytes;
}

// True when the stored index covers exactly these transcripts as they are now.
function upToDate(idx, files) {
  if (!usable(idx) || idx.src.length !== files.length) return false;
  for (let i = 0; i < files.length; i++) {
    const s = idx.src[i];
    const st = safeStat(path.join(PROJECTS, files[i]));
    if (!st || s.rel !== files[i] || s.size !== st.size || s.mtimeMs !== st.mtimeMs) return false;
  }
  return true;
}

const sameFile = (a, b) => !!a && !!b && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

// One update at a time. Two builders writing the same files interleave, and
// whichever wins the last rename leaves a document list that belongs to the
// other's index. A lock left behind by a process that died is broken as soon as
// its pid is gone, and after a few minutes regardless, so a crash costs a wait
// and not a store that never updates again.
const LOCK_STALE_MS = 5 * 60 * 1000;
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
async function lockStore() {
  const t0 = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(LOCK, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(LOCK); } catch { /* already gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const st = safeStat(LOCK);
    const pid = +(readText(LOCK) || '');
    if (!st || (Number.isInteger(pid) && pid > 0 && !alive(pid)) || Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      try { fs.unlinkSync(LOCK); } catch { /* the holder let go first */ }
      continue;
    }
    if (Date.now() - t0 > LOCK_STALE_MS) {
      throw new Error(`another ccfind has been rebuilding the index for over five minutes - if none is running, remove ${LOCK}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function buildIndex({ full = false, quiet = false } = {}) {
  const t0 = Date.now();
  fs.mkdirSync(STORE, { recursive: true });
  const files = listTranscripts();

  let seen = null, cur = null;
  if (!full) {
    seen = safeStat(INDEX);
    cur = loadIndex();
    if (upToDate(cur, files)) {
      if (!quiet) console.error(`ccfind: index up to date (${files.length} transcripts)`);
      return (_index = cur);
    }
  }

  const unlock = await lockStore();
  // Everything is staged under names no other process uses and renamed into
  // place only once complete, so a reader never sees a file that is half
  // written, and a build that dies leaves the previous index untouched.
  const tmp = { docs: `${DOCS}.${process.pid}.tmp`, index: `${INDEX}.${process.pid}.tmp` };
  try {
    // The wait may have been for another process doing this very update. Its
    // result, not the copy read before the wait, is what to build on; the copy
    // is reused only when the file is provably the same one.
    let prev = null;
    if (!full) {
      if (sameFile(seen, safeStat(INDEX))) prev = cur;
      else { cur = null; prev = loadIndex(); }
      if (upToDate(prev, files)) {
        if (!quiet) console.error(`ccfind: index up to date (${files.length} transcripts, rebuilt by another ccfind)`);
        return (_index = prev);
      }
    }
    // An index of another layout is no use to build on, and holding it through a
    // full build would add its whole size to the peak.
    const base = usable(prev) ? prev : null;
    cur = prev = null;
    return await update(files, base, tmp, t0, quiet);
  } finally {
    for (const p of Object.values(tmp)) { try { fs.unlinkSync(p); } catch { /* renamed or never written */ } }
    unlock();
  }
}

// ---------------------------------------------------------------- index file

// One binary file: "ccfi", the header's length and a JSON header (sessions,
// exchanges, resume state, where each array sits), the arrays at 8-byte
// offsets, then "ccfi-end" and the file's own length. Read back, the arrays are
// views on the file's bytes, so loading is one read and a JSON parse of a few
// hundred kilobytes, where gzipped JSON took 0.3 s and 380 MB. Postings hold
// counts; the field weight comes from the chunk at query time, the same product
// the JSON format stored, so every score is the same double.
const MAGIC = 'ccfi';
const MAGIC_END = 'ccfi-end';
const ARRAYS = { Float64Array, Uint32Array, Uint16Array, Uint8Array };
const FIELD_W = Float64Array.from(FIELDS, (f) => FIELD_WEIGHT[f] ?? 1.0);
const align8 = (n) => Math.ceil(n / 8) * 8;
// One order for terms everywhere: a build sorts by it, an update merges by it,
// a lookup searches by it.
const byTerm = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function writeAll(fd, bytes, pos) {
  for (let off = 0; off < bytes.length;) off += fs.writeSync(fd, bytes, off, bytes.length - off, pos + off);
}

function writeIndexFile(file, meta, arrays) {
  const sections = {};
  let pos = 0;
  for (const [k, a] of Object.entries(arrays)) {
    pos = align8(pos);
    sections[k] = [pos, a.length, a.constructor.name];
    pos += a.byteLength;
  }
  const head = Buffer.from(JSON.stringify({ ...meta, sections }));
  const base = align8(8 + head.length);
  const size = base + align8(pos) + 16;
  const pre = Buffer.alloc(base);
  pre.write(MAGIC, 0, 'latin1');
  pre.writeUInt32LE(head.length, 4);
  head.copy(pre, 8);
  const tail = Buffer.alloc(16);
  tail.write(MAGIC_END, 0, 'latin1');
  tail.writeUInt32LE(size % 2 ** 32, 8);
  tail.writeUInt32LE(Math.floor(size / 2 ** 32), 12);
  const fd = fs.openSync(file, 'w');
  try {
    writeAll(fd, pre, 0);
    for (const [k, a] of Object.entries(arrays)) {
      writeAll(fd, new Uint8Array(a.buffer, a.byteOffset, a.byteLength), base + sections[k][0]);
    }
    writeAll(fd, tail, size - 16);
  } finally { fs.closeSync(fd); }
}

// The index in a file's bytes. Anything off - magic, trailer, a length, an
// array reaching past the end, postings out of order, a zero count - makes it
// unreadable, as gzip's checksum used to, instead of a source of wrong hits.
// An index of another layout comes back as just its version.
function parseIndex(raw) {
  const bad = () => { throw new Error('the index is unreadable - run: ccfind.mjs index'); };
  // Views need 8-aligned memory, and a small file can come back inside Node's
  // shared buffer pool at any offset.
  let buf = raw;
  if (buf.byteOffset % 8) { buf = Buffer.from(new ArrayBuffer(raw.length)); raw.copy(buf); }
  const n = buf.length;
  if (n < 24 || buf.toString('latin1', 0, 4) !== MAGIC) bad();
  if (buf.toString('latin1', n - 16, n - 8) !== MAGIC_END) bad();
  if (buf.readUInt32LE(n - 8) + buf.readUInt32LE(n - 4) * 2 ** 32 !== n) bad();
  const hl = buf.readUInt32LE(4);
  if (8 + hl > n - 16) bad();
  let idx = null;
  try { idx = JSON.parse(buf.toString('utf8', 8, 8 + hl)); } catch { bad(); }
  if (!idx || typeof idx !== 'object') bad();
  if (idx.v !== IDXV) return { v: idx.v };
  const base = align8(8 + hl);
  for (const [k, sec] of Object.entries(idx.sections || {})) {
    const [p, len, type] = Array.isArray(sec) ? sec : [];
    const T = ARRAYS[type];
    if (!T || !Number.isInteger(p) || !Number.isInteger(len) || p < 0 || len < 0 || p % 8) bad();
    if (base + p + len * T.BYTES_PER_ELEMENT > n - 16) bad();
    idx[k] = new T(buf.buffer, buf.byteOffset + base + p, len);
  }
  if (!(idx.tblob instanceof Uint8Array)) bad();
  idx.tblob = Buffer.from(idx.tblob.buffer, idx.tblob.byteOffset, idx.tblob.length);
  if (!sound(idx)) bad();
  return idx;
}

function sound(idx) {
  const { N, T, P } = idx;
  if (![N, T, P, idx.docsBytes].every((x) => Number.isInteger(x) && x >= 0)) return false;
  if (!Array.isArray(idx.sessions) || !Array.isArray(idx.exchanges) || !Array.isArray(idx.src)) return false;
  if (idx.dl?.length !== N || idx.offsets?.length !== 2 * N || idx.dx?.length !== N || idx.dfld?.length !== N) return false;
  if (idx.pstart?.length !== T + 1 || idx.toff?.length !== T + 1 || idx.ids?.length !== P || idx.cnt?.length !== P) return false;
  if (idx.pstart[0] !== 0 || idx.pstart[T] !== P || idx.toff[0] !== 0 || idx.toff[T] !== idx.tblob.length) return false;
  const nx = idx.exchanges.length;
  for (let d = 0; d < N; d++) {
    if (!(idx.dl[d] > 0) || idx.dx[d] >= nx || idx.dfld[d] >= FIELDS.length) return false;
    if (!(idx.offsets[2 * d] + idx.offsets[2 * d + 1] <= idx.docsBytes)) return false;
  }
  for (let i = 0; i < T; i++) {
    const a = idx.pstart[i], b = idx.pstart[i + 1];
    if (b <= a || idx.toff[i + 1] <= idx.toff[i]) return false;
    let prev = -1;
    for (let k = a; k < b; k++) {
      const id = idx.ids[k];
      if (id <= prev || id >= N || !idx.cnt[k]) return false;
      prev = id;
    }
  }
  return true;
}

const termAt = (idx, i) => idx.tblob.toString('utf8', idx.toff[i], idx.toff[i + 1]);

// The first term not ordered before `t`.
function lowerBound(idx, t) {
  let lo = 0, hi = idx.T;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (byTerm(termAt(idx, m), t) < 0) lo = m + 1; else hi = m;
  }
  return lo;
}

function findTerm(idx, t) {
  const i = lowerBound(idx, t);
  return i < idx.T && termAt(idx, i) === t ? i : -1;
}

// One pass over the sorted transcripts. A file the old index holds as it is now
// keeps its documents; one that only grew keeps them and is read on from where
// the last build stopped; anything else is read whole. With no old index every
// file is read whole, which is the full rebuild. Documents are restaged into a
// file of this process's own, so the one on disk stays whole for readers, and
// for a builder that outlived its lock.
async function update(files, old, tmp, t0, quiet) {
  const out = { sessions: [], src: [], exchanges: [], dx: [], dfld: [], dl: [], offsets: [] };
  const fresh = new Map();   // term -> [new doc id, count, ...] for documents read in this pass
  const remap = old ? new Int32Array(old.N).fill(-1) : null;   // old doc id -> new
  const where = new Map();   // rel -> where the file's session sits in the old index
  if (old) {
    let d0 = 0, x0 = 0;
    old.src.forEach((s, i) => { where.set(s.rel, { i, d0, x0 }); d0 += s.nd; x0 += s.nx; });
  }

  const docsFd = fs.openSync(tmp.docs, 'w');
  const oldFd = old ? fs.openSync(DOCS, 'r') : null;
  const copyBuf = old ? Buffer.allocUnsafe(READ_CHUNK) : null;
  let written = 0;   // bytes in tmp.docs
  let wpos = 0;      // where the next document lands: written plus the pending run
  let pend = null;   // kept documents next to each other in the old file, not copied yet
  const flush = () => {
    if (!pend) return;
    let at = pend.from, left = pend.len;
    while (left > 0) {
      const n = fs.readSync(oldFd, copyBuf, 0, Math.min(left, copyBuf.length), at);
      if (!n) throw new Error('the index and its documents do not match - run: ccfind.mjs index --full');
      fs.writeSync(docsFd, copyBuf, 0, n, written);
      written += n; at += n; left -= n;
    }
    pend = null;
  };

  const pushDoc = (xi, field, text, ts, sc) => {
    const toks = tokenize(text);
    if (!toks.length) return false;
    const id = out.dl.length;
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    const w = FIELD_WEIGHT[field] ?? 1.0;
    for (const [t, n] of tf) {
      let arr = fresh.get(t);
      if (!arr) { arr = []; fresh.set(t, arr); }
      arr.push(id, n);
    }
    const buf = Buffer.from(JSON.stringify({ t: text, ts, sc: sc ? 1 : 0 }) + '\n', 'utf8');
    flush();
    fs.writeSync(docsFd, buf, 0, buf.length, written);
    out.offsets.push(wpos, buf.length);
    written += buf.length;
    wpos += buf.length;
    out.dl.push(toks.length * w);
    out.dx.push(xi);
    out.dfld.push(FIELDS.indexOf(field));
    out.exchanges[xi].n++;
    return true;
  };

  // Carries one session over from the old index. With `reopen` the title
  // document, and the exchange made only to hold it, stay behind: a build puts
  // them after everything else the file says, and the file is about to say more.
  const carry = (w, reopen) => {
    const src = old.src[w.i];
    const si = out.sessions.length;
    const s = { ...old.sessions[w.i] };
    out.sessions.push(s);
    let nd = src.nd, nx = src.nx, titleAt = -1;
    if (reopen && src.titleDoc) { nd--; titleAt = old.dx[w.d0 + nd]; }
    if (reopen && src.titleX) nx--;
    const x0 = out.exchanges.length;
    for (let k = 0; k < nx; k++) {
      const x = old.exchanges[w.x0 + k];
      out.exchanges.push({ si, t: x.t, ts: x.ts, n: w.x0 + k === titleAt ? x.n - 1 : x.n });
    }
    for (let k = 0; k < nd; k++) {
      const d = w.d0 + k;
      const off = old.offsets[2 * d], len = old.offsets[2 * d + 1];
      if (pend && pend.from + pend.len === off) pend.len += len;
      else { flush(); pend = { from: off, len }; }
      remap[d] = out.dl.length;
      out.offsets.push(wpos, len);
      wpos += len;
      out.dl.push(old.dl[d]);
      out.dx.push(x0 + old.dx[d] - w.x0);
      out.dfld.push(old.dfld[d]);
    }
    return s;
  };

  let bytesRead = 0, bytesParsed = 0;
  try {
    for (const rel of files) {
      const abs = path.join(PROJECTS, rel);
      const st = safeStat(abs);
      if (!st) continue;
      bytesRead += st.size;
      const w = where.get(rel);
      const prev = w ? old.src[w.i] : null;
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
        carry(w, false);
        out.src.push(prev);
        continue;
      }

      let grows = false;
      if (prev && st.size >= prev.done) {
        const p = printOf(abs, prev.done);
        grows = p !== null && p === prev.print;
      }
      const si = out.sessions.length;
      const x0 = out.exchanges.length, d0 = out.dl.length;
      let s, xi = -1, sawPrompt = false, from = 0;
      if (grows) {
        s = carry(w, true);
        xi = prev.xi === -1 ? -1 : x0 + prev.xi;
        sawPrompt = prev.sawPrompt;
        from = prev.done;
      } else {
        s = { id: path.basename(rel, '.jsonl'), title: null, project: path.dirname(rel),
              cwd: null, branch: null, first: null, last: null, n: 0 };
        out.sessions.push(s);
      }

      const done = readLines(abs, from, st.size, (line) => {
        let e;
        try { e = JSON.parse(line); } catch { return; }
        if (!e || typeof e !== 'object') return;

        // Session titles: /rename wins over the model-written one.
        if (e.type === 'custom-title' && e.customTitle) s.title = e.customTitle;
        else if (e.type === 'ai-title' && e.aiTitle && !s.title) s.title = e.aiTitle;
        if (e.type !== 'user' && e.type !== 'assistant') return;

        if (e.cwd && !s.cwd) s.cwd = e.cwd;
        if (e.gitBranch && !s.branch) s.branch = e.gitBranch;
        if (e.timestamp) { if (!s.first) s.first = e.timestamp; s.last = e.timestamp; }

        for (const { field, text } of fieldsOf(e)) {
          if (!text) continue;
          // A user prompt opens a new exchange; the tool calls and answers that
          // follow hang off it, which is how people remember conversations.
          if (field === 'prompt') {
            if (sawPrompt || xi === -1) {
              out.exchanges.push({ si, t: text.replace(/\s+/g, ' ').trim().slice(0, 220), ts: e.timestamp || null, n: 0 });
              xi = out.exchanges.length - 1;
            }
            sawPrompt = true;
          } else if (xi === -1) {
            out.exchanges.push({ si, t: '(session start)', ts: e.timestamp || null, n: 0 });
            xi = out.exchanges.length - 1;
            sawPrompt = false;
          }
          for (const chunk of chunks(text)) pushDoc(xi, field, chunk, e.timestamp || null, e.isSidechain);
        }
      });
      bytesParsed += st.size - from;

      // Index the title against the session's first exchange so a search for the
      // topic finds the session even when the wording only exists in the title.
      let titleDoc = false, titleX = false;
      if (s.title) {
        let xt = out.exchanges.length > x0 ? x0 : -1;
        if (xt === -1) {
          out.exchanges.push({ si, t: s.title, ts: s.first, n: 0 });
          xt = out.exchanges.length - 1;
          titleX = true;
        }
        titleDoc = pushDoc(xt, 'title', s.title, s.first, false);
      }
      s.n = out.exchanges.length - x0;
      out.src.push({ rel, size: st.size, mtimeMs: st.mtimeMs, done, print: printOf(abs, done),
                     xi: xi === -1 ? -1 : xi - x0, sawPrompt, nd: out.dl.length - d0, nx: s.n,
                     titleDoc, titleX });
    }
    flush();
  } finally {
    fs.closeSync(docsFd);
    if (oldFd !== null) fs.closeSync(oldFd);
  }

  const N = out.dl.length;
  const avgdl = N ? out.dl.reduce((a, b) => a + b, 0) / N : 0;
  // Words too common to rank by stay in the index and are skipped at query
  // time (see scoreDocs): the cut depends on N, and a list thrown away here
  // could not come back when an update moves it.
  const maxDf = Math.max(4, Math.floor(N * MAX_DF_RATIO));

  // Old and new postings in one pass in term order. An old list is renumbered
  // through `remap`, loses the chunks that left and takes the new ones in by
  // id; both ascend, so each list comes out as a full build writes it.
  const added = [...fresh.keys()].sort(byTerm);
  let room = old ? old.P : 0;
  for (const a of fresh.values()) room += a.length / 2;
  const ids = new Uint32Array(room), cnt = new Uint32Array(room);
  const terms = [], starts = [];
  let k = 0, common = 0;
  const emit = (t, a, b, add) => {
    const s = k;
    let x = 0;
    for (let q = a; q < b; q++) {
      const id = remap[old.ids[q]];
      if (id < 0) continue;
      if (add) while (x < add.length && add[x] < id) { ids[k] = add[x]; cnt[k++] = add[x + 1]; x += 2; }
      ids[k] = id;
      cnt[k++] = old.cnt[q];
    }
    if (add) while (x < add.length) { ids[k] = add[x]; cnt[k++] = add[x + 1]; x += 2; }
    if (k === s) return;
    terms.push(t);
    starts.push(s);
    if (k - s > maxDf) common++;
  };
  const oldT = old ? old.T : 0;
  let i = 0, j = 0, ot = oldT ? termAt(old, 0) : null;
  while (ot !== null || j < added.length) {
    const nt = j < added.length ? added[j] : null;
    const c = ot === null ? 1 : nt === null ? -1 : byTerm(ot, nt);
    if (c <= 0) {
      emit(ot, old.pstart[i], old.pstart[i + 1], c === 0 ? fresh.get(nt) : null);
      i++;
      ot = i < oldT ? termAt(old, i) : null;
    }
    if (c >= 0) {
      if (c > 0) emit(nt, 0, 0, fresh.get(nt));
      fresh.delete(nt);   // copied; let the array go before the next one
      j++;
    }
  }

  const T = terms.length, P = k;
  const pstart = new Uint32Array(T + 1);
  pstart.set(starts);
  pstart[T] = P;
  const toff = new Uint32Array(T + 1);
  let bytes = 0;
  for (let q = 0; q < T; q++) { toff[q] = bytes; bytes += Buffer.byteLength(terms[q]); }
  toff[T] = bytes;
  const tblob = Buffer.alloc(bytes);
  for (let q = 0; q < T; q++) tblob.write(terms[q], toff[q], 'utf8');
  let top = 0;
  for (let q = 0; q < P; q++) if (cnt[q] > top) top = cnt[q];
  // Counts fit 16 bits unless one chunk repeats one word 65,536 times.
  const counts = top <= 0xffff ? Uint16Array.from(cnt.subarray(0, P)) : cnt.slice(0, P);

  const meta = { v: IDXV, N, avgdl, T, P, exchanges: out.exchanges, sessions: out.sessions, src: out.src,
                 built: new Date().toISOString(), bytesRead, files: out.src.length, docsBytes: written };
  writeIndexFile(tmp.index, meta, {
    dl: Float64Array.from(out.dl), offsets: Float64Array.from(out.offsets),
    dx: Uint32Array.from(out.dx), dfld: Uint8Array.from(out.dfld),
    pstart, toff, tblob: new Uint8Array(tblob.buffer, tblob.byteOffset, tblob.length),
    ids: ids.subarray(0, P), cnt: counts,
  });
  // Documents first, then the index that points into them. The resume state
  // lives inside the index, so the rename that publishes the index is the one
  // that makes its "already read up to here" true; a crash before it leaves the
  // previous index and its documents to work from.
  fs.renameSync(tmp.docs, DOCS);
  fs.renameSync(tmp.index, INDEX);
  for (const p of [STATE, OLD_INDEX]) { try { fs.unlinkSync(p); } catch { /* only older versions wrote it */ } }
  _index = null;

  if (!quiet) {
    const part = old ? `, ${(bytesParsed / 1048576).toFixed(1)} MB of it read` : '';
    console.error(
      `ccfind: indexed ${out.src.length} sessions, ` +
      `${(bytesRead / 1048576).toFixed(1)} MB of transcripts${part}, in ${Date.now() - t0} ms` +
      (common ? ` (${common} words too common to be useful)` : '')
    );
  }
  return meta;
}

// ---------------------------------------------------------------- search

let _index = null;
function readIndex() {
  if (_index) return _index;
  if (!fs.existsSync(INDEX)) {
    if (fs.existsSync(OLD_INDEX)) throw new Error('the index was built by an older ccfind - run: ccfind.mjs index');
    return null;
  }
  let idx = null;
  try { idx = parseIndex(fs.readFileSync(INDEX)); } catch { /* said below */ }
  if (!idx || idx.v !== IDXV) throw new Error('the index is unreadable - run: ccfind.mjs index');
  return (_index = idx);
}

function readDoc(idx, id) {
  const off = idx.offsets[id * 2], len = idx.offsets[id * 2 + 1];
  let fd = null;
  try {
    fd = fs.openSync(DOCS, 'r');
    const buf = Buffer.alloc(len);
    const got = fs.readSync(fd, buf, 0, len, off);
    return JSON.parse(buf.toString('utf8', 0, got));
  } catch {
    // Offsets that do not land on a document mean the two files were not
    // written together.
    throw new Error('the index and its documents do not match - run: ccfind.mjs index');
  } finally { if (fd !== null) fs.closeSync(fd); }
}

// For the commands that need an index and nothing else: a missing or broken
// one is a usage problem to say in a sentence, not a stack trace.
function requireIndex() {
  let idx = null;
  try { idx = readIndex(); } catch (e) { console.error(`ccfind: ${e.message}`); process.exit(1); }
  if (!idx) { console.error('ccfind: no index - run: ccfind.mjs index'); process.exit(1); }
  return idx;
}

function scoreDocs(idx, query) {
  const { weights, full } = queryTerms(query);
  // A word in more than MAX_DF_RATIO of all chunks says nothing about any one
  // of them. The index keeps such lists, because the ratio moves as the corpus
  // grows, so the cut is made here.
  const maxDf = Math.max(4, Math.floor(idx.N * MAX_DF_RATIO));
  const scores = new Map();
  const hitFull = new Map(); // doc -> Set(full term) : coverage counts only what was typed
  const idfOf = new Map();
  const idfAll = new Map(); // every query term that scored, sub-tokens too
  for (const [t, qw] of weights) {
    const ti = findTerm(idx, t);
    if (ti < 0) continue;
    const from = idx.pstart[ti], to = idx.pstart[ti + 1];
    const df = to - from;
    if (df > maxDf) continue;
    const idf = Math.log(1 + (idx.N - df + 0.5) / (df + 0.5));
    idfAll.set(t, idf);
    const isFull = qw === 1.0;
    if (isFull) idfOf.set(t, idf);
    for (let k = from; k < to; k++) {
      const id = idx.ids[k], tf = idx.cnt[k] * FIELD_W[idx.dfld[id]];
      const norm = (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (idx.dl[id] / idx.avgdl)));
      scores.set(id, (scores.get(id) || 0) + qw * idf * norm);
      if (isFull) {
        let s = hitFull.get(id);
        if (!s) { s = new Set(); hitFull.set(id, s); }
        s.add(t);
      }
    }
  }
  // Each Cyrillic word also scores through its stem: one term whose postings
  // are those of every indexed form with that stem, tf summed per chunk. An
  // exact form scores twice, through itself and through the stem, so it stays
  // ahead of a form that merely shares the stem. A stem hit covers the word it
  // came from, but a word the corpus never spells exactly that way stays out
  // of coverage as before: the stem can add to a chunk's coverage, never take
  // any away.
  const byStem = new Map();
  for (const w of full) {
    if (!RU_WORD.test(w)) continue;
    const s = stem(w);
    if (!byStem.has(s)) byStem.set(s, []);
    byStem.get(s).push(w);
  }
  const tfsOf = stemPostings(idx, [...byStem.keys()]);
  const stemIdf = new Map();
  for (const [s, words] of byStem) {
    const tfs = tfsOf.get(s);
    const df = tfs.size;
    if (!df || df > maxDf) continue;
    const idf = Math.log(1 + (idx.N - df + 0.5) / (df + 0.5));
    stemIdf.set(s, idf);
    for (const [id, tf] of tfs) {
      const norm = (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (idx.dl[id] / idx.avgdl)));
      scores.set(id, (scores.get(id) || 0) + STEM_QUERY_WEIGHT * idf * norm);
      let h = hitFull.get(id);
      if (!h) { h = new Set(); hitFull.set(id, h); }
      for (const w of words) h.add(w);
    }
  }
  return { scores, hitFull, full, weights, idfOf, idfAll, stemIdf, stems: [...byStem.keys()] };
}

// For each stem, chunk id -> summed tf over every indexed form with that stem.
// A form starts with its stem (Snowball only cuts endings, and reads ё as е),
// so a prefix test leaves a handful of the Cyrillic vocabulary to stem.
function stemPostings(idx, stems) {
  const out = new Map(stems.map((s) => [s, new Map()]));
  if (!stems.length) return out;
  // Words that start with а..ё sit together in term order.
  for (let i = lowerBound(idx, 'а'), end = lowerBound(idx, '\u0452'); i < end; i++) {
    const t = termAt(idx, i);
    if (!RU_WORD.test(t)) continue;
    const plain = t.includes('ё') ? t.replace(/ё/g, 'е') : t;
    if (!stems.some((s) => plain.startsWith(s))) continue;
    const tfs = out.get(stem(t));
    if (!tfs) continue;
    for (let k = idx.pstart[i]; k < idx.pstart[i + 1]; k++) {
      const id = idx.ids[k];
      tfs.set(id, (tfs.get(id) || 0) + idx.cnt[k] * FIELD_W[idx.dfld[id]]);
    }
  }
  return out;
}

// Roll chunk scores up one level: the best chunk dominates, corroborating
// chunks add a capped bonus so a long noisy session cannot out-sum a precise
// short one. Coverage of the typed terms multiplies - it is the strongest
// signal that a conversation is about the thing asked for.
// Coverage is weighted by idf squared, not by term count. A query like
// "image-gc-high threshold on the node" is answered by the one session holding
// that identifier, even when it never spells out the other three words - which
// is the usual shape when the identifier is English and the sentence around it
// is not. Plain idf is not enough: three ordinary words still out-sum one rare
// identifier. Squaring makes the rarest term of a query
// dominate its own coverage, which is what a person means when they type it.
function rollup(entries, idfOf, restCap = 1.5, restWeight = 0.25) {
  let total = 0;
  for (const v of idfOf.values()) total += v * v;
  const out = [];
  for (const g of entries) {
    const rest = Math.min(g.rest, g.best.sc * restCap);
    let got = 0;
    for (const t of g.terms) { const v = idfOf.get(t) || 0; got += v * v; }
    const cov = total > 0 ? got / total : 1;
    g.score = (g.best.sc + restWeight * rest) * (0.35 + 0.65 * cov);
    g.cov = cov;
    out.push(g);
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function search(query, opts = {}) {
  const idx = readIndex();
  if (!idx) throw new Error('no index yet; run: ccfind.mjs index');
  const limit = opts.limit ?? 10;
  const group = opts.group === 'exchange' ? 'exchange' : 'session';
  const { scores, hitFull, full, weights, idfOf, idfAll, stemIdf, stems } = scoreDocs(idx, query);
  // What a match weighs, as in the score: query weight times idf. The snippet
  // is placed by it and the table's fragment starts at the rarest word.
  const weightOf = new Map();
  for (const [t, qw] of weights) if (idfAll.has(t)) weightOf.set(t, qw * idfAll.get(t));
  for (const [s, idf] of stemIdf) weightOf.set(s, Math.max(weightOf.get(s) || 0, STEM_QUERY_WEIGHT * idf));
  const snipTerms = [...weightOf.keys()];
  const snipWeights = snipTerms.map((t) => weightOf.get(t));
  // What the snippet and the table look for in a chunk: the words as typed, and
  // the stems that let other forms of them match, rarest first. `words` stays
  // the words as typed, for anything that counts them or says them back to the
  // user.
  const look = [...new Set([...full, ...stems])]
    .sort((a, b) => (weightOf.get(b) || 0) - (weightOf.get(a) || 0));
  const empty = { terms: look, words: full, group, hits: [], relevant: 0, weak: 0, total: 0,
                  docsScored: 0, exchangesScored: 0, sessionsScored: 0 };
  if (!scores.size) return empty;

  // --field restricts the search to that field rather than only requiring the
  // winning chunk to sit in it. A low-weight field never wins a roll-up, so the
  // post-filter made `--field summary` and `--field thinking` unsearchable.
  if (opts.field) {
    const fi = FIELDS.indexOf(opts.field);
    if (fi < 0) throw new Error(`unknown field: ${opts.field} (have ${FIELDS.join('|')})`);
    for (const id of [...scores.keys()]) if (idx.dfld[id] !== fi) scores.delete(id);
    if (!scores.size) return empty;
  }

  const byX = new Map();
  for (const [id, sc] of scores) {
    const xi = idx.dx[id];
    let g = byX.get(xi);
    if (!g) { g = { xi, best: { id, sc }, rest: 0, terms: new Set(), docs: 0 }; byX.set(xi, g); }
    if (sc > g.best.sc) { g.rest += g.best.sc; g.best = { id, sc }; } else g.rest += sc;
    g.docs++;
    for (const t of hitFull.get(id) || []) g.terms.add(t);
  }
  const xRanked = rollup([...byX.values()], idfOf);

  let groups;
  if (group === 'exchange') {
    groups = xRanked.map((g) => ({ ...g, si: idx.exchanges[g.xi].si }));
  } else {
    const byS = new Map();
    for (const g of xRanked) {
      const si = idx.exchanges[g.xi].si;
      let s = byS.get(si);
      if (!s) { s = { si, best: { id: g.best.id, sc: g.score, xi: g.xi }, rest: 0, terms: new Set(), docs: 0 }; byS.set(si, s); }
      else if (g.score > s.best.sc) { s.rest += s.best.sc; s.best = { id: g.best.id, sc: g.score, xi: g.xi }; }
      else s.rest += g.score;
      s.docs += g.docs;
      for (const t of g.terms) s.terms.add(t);
    }
    groups = rollup([...byS.values()], idfOf, 1.0, 0.15);
    for (const g of groups) g.xi = g.best.xi;
  }

  // filters
  const sessOf = (g) => idx.sessions[g.si ?? idx.exchanges[g.xi].si];
  if (opts.project) {
    const q = opts.project.toLowerCase();
    groups = groups.filter((g) => {
      const s = sessOf(g);
      return (s.project || '').toLowerCase().includes(q) || (s.cwd || '').toLowerCase().includes(q);
    });
  }
  if (opts.session) groups = groups.filter((g) => sessOf(g).id.startsWith(opts.session));
  if (opts.exclude) {
    const ex = Array.isArray(opts.exclude) ? opts.exclude : [opts.exclude];
    groups = groups.filter((g) => !ex.some((e) => e && sessOf(g).id.startsWith(e)));
  }
  if (opts.days) {
    const cut = Date.now() - opts.days * 86400000;
    groups = groups.filter((g) => {
      const ts = idx.exchanges[g.xi].ts || sessOf(g).last;
      return ts ? Date.parse(ts) >= cut : false;
    });
  }

  // The turn a session opened with is the cheapest honest description of it:
  // exchanges are pushed in file order, so the first one per session is it.
  const firstOf = new Map();
  for (let i = 0; i < idx.exchanges.length; i++) {
    const si = idx.exchanges[i].si;
    if (!firstOf.has(si)) firstOf.set(si, idx.exchanges[i]);
  }

  // BM25 has no notion of "not relevant": every session holding one query word
  // gets a score, so a 25-row list is one answer plus 24 sessions that happen to
  // share the word "restart". The gate keeps the hits scoring within a fraction
  // of the top one and hands back the rest as a count, so the caller states a
  // measured number instead of eyeballing the table.
  //
  // 0.25 is where the sweep over 12 ground-truth queries settles: it drops 169
  // of 173 irrelevant hits for 0.03 of P@3, where 0.3 buys two more of those
  // 173 at 0.06. What it costs is always the same shape - a session that
  // mentions the identifier once in passing, which grep-based ground truth
  // scores as relevant and a reader does not. The top hit is exempt by
  // construction: a search that matched something always answers with something.
  const WEAK_BAR = 0.25;
  let relevant = groups.length;
  if (!opts.all && groups.length) {
    const bar = groups[0].score * WEAK_BAR;
    relevant = 1;
    while (relevant < groups.length && groups[relevant].score >= bar) relevant++;
  }

  const hits = groups.slice(0, Math.min(limit, relevant)).map((g) => {
    const x = idx.exchanges[g.xi];
    const s = sessOf(g);
    const open = firstOf.get(g.si ?? idx.exchanges[g.xi].si);
    const doc = readDoc(idx, g.best.id);
    return {
      score: +g.score.toFixed(2),
      coverage: +g.cov.toFixed(2),
      chunks: g.docs,
      title: s.title,
      session: s.id,
      project: s.project,
      cwd: s.cwd,
      branch: s.branch,
      when: x.ts || s.last,
      prompt: x.t,
      field: FIELDS[idx.dfld[g.best.id]],
      sidechain: !!doc.sc,
      snippet: snippet(doc.t, snipTerms, snipWeights),
      opening: open && open.t !== x.t ? open.t : null,
      turns: s.n || null,
      // Two different things, and the difference is the whole point: `/resume`
      // is a built-in slash command (argumentHint "[conversation id or search
      // term]") that switches this window to that session, while
      // `claude --resume` starts a separate run in a terminal.
      open: `/resume ${s.id}`,
      resume: `claude --resume ${s.id}`,
    };
  });
  // `total` stays what it always was - everything that matched after the
  // filters - so a caller can still say how wide the field was. `relevant` is
  // what survived the gate, `weak` what it cut.
  return { terms: look, words: full, group, hits, relevant, weak: groups.length - relevant,
           total: groups.length, docsScored: scores.size,
           exchangesScored: byX.size, sessionsScored: new Set(xRanked.map((g) => idx.exchanges[g.xi].si)).size };
}

// ё is read as е on both sides: a stem never holds ё, and a word typed with it
// still has to find itself in the text.
const foldYo = (s) => s.replace(/ё/g, 'е');

// The stretch of a chunk to show: the `width` characters holding the most of
// the query by weight, so it lands on "grafana" rather than wherever "в" and
// "не" are thickest. A term counts only where the window holds it whole, and
// the window printed is the window scored, widened to whole words at both ends,
// so a match is never cut off at the edge.
function snippet(text, terms, weights = terms.map(() => 1), width = 260) {
  if (text.length <= width) return text;
  const low = foldYo(text.toLowerCase());
  const at = [];   // [start, end, weight] of every occurrence of every term
  terms.forEach((t, k) => {
    const f = foldYo(t);
    if (!f || !(weights[k] > 0)) return;
    for (let i = low.indexOf(f); i !== -1; i = low.indexOf(f, i + 1)) at.push([i, i + f.length, k]);
  });
  let best = 0, bestScore = 0;
  for (let i = 0; i < Math.max(1, low.length - width / 2); i += 20) {
    const seen = new Set();
    let s = 0;
    for (const [a, b, k] of at) {
      if (a < i || b > i + width || seen.has(k)) continue;
      seen.add(k);
      s += weights[k];
    }
    if (s > bestScore) { bestScore = s; best = i; }
  }
  // The first best window has its matches against the right edge. Centre the
  // stretch they cover instead, keeping all of it inside, and the snippet shows
  // what follows a match as well as what leads up to it.
  if (bestScore > 0) {
    const seen = new Set();
    let lo = Infinity, hi = -1;
    for (const [a, b, k] of at) {
      if (a < best || b > best + width || seen.has(k)) continue;
      seen.add(k);
      lo = Math.min(lo, a);
      hi = Math.max(hi, b);
    }
    best = Math.min(Math.max(Math.round((lo + hi) / 2 - width / 2), hi - width), lo);
    best = Math.max(0, Math.min(best, text.length - width));
  }
  let from = best, to = Math.min(text.length, best + width);
  const before = from > 0 ? text.lastIndexOf(' ', from) : -1;
  if (from > 0) from = before >= 0 && from - before <= 20 ? before + 1 : from;
  const after = to < text.length ? text.indexOf(' ', to) : -1;
  if (to < text.length) to = after >= 0 && after - to <= 20 ? after : to;
  let out = text.slice(from, to);
  if (from > 0) out = '...' + out;
  if (to < text.length) out += '...';
  return out;
}

// ---------------------------------------------------------------- cli

function safeReaddir(p) { try { return fs.readdirSync(p); } catch { return []; } }
function safeStat(p) { try { return fs.statSync(p); } catch { return null; } }
function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { o[k] = next; i++; } else o[k] = true;
    } else o._.push(a);
  }
  return o;
}

// A count flag that fails to parse falls back to the default instead of
// poisoning a slice with NaN ("--limit abc" silently showing zero hits).
// A bare flag (parseArgs leaves it as true) is not a count of one either.
function posInt(v, dflt) {
  if (v === true) return dflt;
  const n = Math.floor(+v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

// Same idea for a window of days, except fractions are meaningful: --days 0.5
// is the last twelve hours. Not posInt, which would floor that to 0 and quietly
// drop the filter the user asked for. Unlike posInt, a bare --days is kept as
// one day: "what did I do today" is the question it is short for.
function posNum(v, dflt) {
  const n = +v;
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

// Plain-text output is what a first-time reader sees, so it spells things out:
// where the session lived, the words the user themselves used, and which part of
// the conversation the match landed in. --json carries the raw numbers.
const FIELD_LABEL = {
  title: 'the session name',
  prompt: 'your own question',
  answer: 'the answer',
  thinking: 'the reasoning',
  tool: 'a command that ran',
  output: 'command output',
  summary: 'the session summary',
};

function wrap(text, width, indent) {
  const out = [];
  let line = '';
  for (const w of String(text).split(/\s+/)) {
    if (line && line.length + 1 + w.length > width) { out.push(line); line = w; }
    else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out.map((l) => indent + l).join('\n');
}

function shortPath(p) {
  if (!p) return null;
  return p === HOME ? '~' : p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p;
}

// Which model is driving the session that called us, read out of the transcript
// Claude Code is writing as it goes. The assistant message carrying the tool
// call that started this process is already on disk by the time the process
// runs, so this answers on the very first search of a fresh session - which is
// the case that matters, since that is where the answer goes missing.
function currentModel() {
  const id = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) return null;
  let file = null;
  try {
    for (const proj of fs.readdirSync(PROJECTS)) {
      const p = path.join(PROJECTS, proj, `${id}.jsonl`);
      if (fs.existsSync(p)) { file = p; break; }
    }
  } catch { return null; }
  if (!file) return null;
  // Transcripts reach hundreds of megabytes; the model is in the last handful of
  // lines, so read the tail and scan it backwards.
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - 262144);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i] || !lines[i].includes('"model"')) continue;
      let d;
      try { d = JSON.parse(lines[i]); } catch { continue; }
      if (d && d.message && typeof d.message.model === 'string') return d.message.model;
    }
  } catch { return null; }
  return null;
}

// Some models emit no message text at all in a turn that also calls a tool.
// This skill's whole answer is text - a table - so on those the user gets a bare
// picker and no results. Wording does not move them: 0.16.4 through 0.17.3 each
// tried a different phrasing, up to "print the table and skip the picker", and
// the transcripts show zero text blocks every time. What they do honour is the
// content of the tool call itself, so there the hits have to ride inside the
// picker's own question string. Matched loosely, because the id carries a
// version suffix that changes without notice.
const TEXT_WITH_TOOL_CALL_UNRELIABLE = [/(^|[-_])fable/i];

function clientAdvice() {
  const model = currentModel();
  // Nothing to read yet: this is the first tool call of a fresh session, which
  // happens when `index` and `search` were chained into one. Say so rather than
  // guessing a layout - the caller can fix it by splitting them, and the second
  // call answers.
  if (!model && (process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID)) {
    return {
      model: null,
      layout: 'unknown',
      note: 'Could not tell which model is asking - this is the first tool call of '
        + 'the session, so the transcript has nothing in it yet. Run `search` as '
        + 'its own tool call, not chained onto `index` with &&, and this will '
        + 'answer.',
    };
  }
  if (!model) return null;
  const inQuestion = TEXT_WITH_TOOL_CALL_UNRELIABLE.some((re) => re.test(model));
  return {
    model,
    layout: inQuestion ? 'in-question' : 'table',
    note: inQuestion
      ? 'This model does not write message text in a turn that also calls a tool, '
        + 'so a block above the picker would be lost. Put `renderedCompact` '
        + 'verbatim at the top of the AskUserQuestion question string, the one-line '
        + 'ask after it, and give the full /resume line again in the message after '
        + 'the pick.'
      : 'Paste `rendered` verbatim inside a ```text fence as the first thing in '
        + 'the message, then call AskUserQuestion with a one-line question.',
  };
}

function human(res) {
  // The words as typed: `terms` also carries the stems the search added.
  const typed = res.words ?? res.terms;
  if (!res.hits.length) {
    console.log(`nothing matched: ${typed.join(' ')}`);
    return;
  }
  const width = Math.min(Math.max(process.stdout.columns || 88, 60), 100);
  // res.total is the count after filters, so it never promises a session the
  // caller cannot actually reach (the current session is excluded by default).
  const total = res.total ?? (res.group === 'session' ? res.sessionsScored : res.exchangesScored);
  const unit = res.group === 'session' ? 'session' : 'turn';
  // The gate already dropped the long tail, so the header counts what it kept:
  // saying "best 4 of 61" when 57 of those 61 were one shared common word reads
  // as a search that found plenty and showed little.
  const rel = res.relevant ?? total;
  console.log(res.hits.length < rel
    ? `best ${res.hits.length} of ${rel} relevant ${unit}s:\n`
    : `${rel} relevant ${unit}${rel === 1 ? '' : 's'}:\n`);
  let n = 0;
  for (const h of res.hits) {
    n++;
    const when = h.when ? h.when.slice(0, 16).replace('T', ' ') : 'date unknown';
    const meta = [when, shortPath(h.cwd) || h.project];
    if (h.branch) meta.push(h.branch);
    if (h.sidechain) meta.push('subagent');
    const words = typed.length;
    const found = Math.round(h.coverage * words);
    const cov = found >= words
      ? `all ${words} word${words === 1 ? '' : 's'} present`
      : `${found} of ${words} words present`;
    console.log(`${n}. ${h.title || h.project}`);
    console.log(`   ${meta.join('  ')}`);
    console.log(`   score ${h.score}, ${cov}`);
    if (h.prompt) console.log(wrap(`you asked: "${h.prompt}"`, width - 3, '   '));
    if (h.opening) console.log(wrap(`session began: "${h.opening}"`, width - 3, '   '));
    console.log(`   matched in ${FIELD_LABEL[h.field] || h.field}:`);
    console.log(wrap(h.snippet, width - 5, '     '));
    console.log(`   open it:   ${h.open}${process.env.CLAUDECODE ? '' : `   (in a terminal: ${h.resume})`}\n`);
  }
  // Two different numbers, so two lines: relevant hits that --limit cut off are
  // worth re-running for, weak ones are worth knowing about but not printing.
  const more = (res.relevant ?? res.total ?? res.hits.length) - res.hits.length;
  if (more > 0) console.log(`${more} more relevant - re-run with --limit ${res.relevant}`);
  if (res.weak > 0) console.log(`${res.weak} weak match${res.weak === 1 ? '' : 'es'} scored far below the top hit and were hidden - --all shows them`);
}

// The finished answer, built here rather than by the model. When the model wrote
// the table itself, every model wrote a different one: one dropped it under a
// terse house style, another wrote no text next to a tool call at all. Text the
// model only has to paste comes out the same whichever model is asking, so the
// skill pastes this verbatim inside a code fence - which terse styles also leave
// alone.
const LABELS = {
  en: {
    head: ['#', 'Session', 'Date', 'Project', 'id', 'Requests', 'Matched'],
    none: (q) => `nothing matched: ${q}`,
    counts: (rel, total, weak, shown) => `${rel} relevant of ${total} matched; ${weak} were weak`
      + (shown !== rel ? `; showing ${shown}` : ''),
    open: 'Open',
  },
  ru: {
    head: ['#', 'Сессия', 'Дата', 'Проект', 'id', 'Запросы', 'Фрагмент'],
    none: (q) => `ничего не найдено: ${q}`,
    counts: (rel, total, weak, shown) => `релевантных: ${rel} из ${total}, слабых: ${weak}`
      + (shown !== rel ? `, показано: ${shown}` : ''),
    open: 'Открыть',
  },
};

function detectLang(text) {
  return /[Ѐ-ӿ]/.test(text) ? 'ru' : 'en';
}

// Terminal cells, not string length: CJK and emoji take two, combining marks none.
function cells(s) {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 0x300 && c <= 0x36f) || c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f)) continue;
    n += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
      || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60)
      || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1;
  }
  return n;
}

function fit(s, width) {
  if (cells(s) <= width) return s;
  let out = '';
  for (const ch of s) {
    if (cells(out + ch) > width - 1) break;
    out += ch;
  }
  return out + '…';
}

// Every cell is one line of plain text: control characters (ANSI escapes from
// tool output) would break the alignment, and a run of three backticks would
// close the code fence the skill pastes this into.
const clean = (s) => String(s || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+/g, ' ')
  .replace(/[\x00-\x1f\x7f]/g, '')
  .replace(/`{3,}/g, '``').trim();

const pad = (s, width) => s + ' '.repeat(Math.max(0, width - cells(s)));

// A fragment of the snippet that starts just before the first query word, so the
// cut keeps the part that matched. Verbatim apart from collapsed whitespace.
function fragment(text, terms, width) {
  const raw = String(text || '');
  const cut = raw.endsWith('...');
  const flat = clean(raw.replace(/^\.\.\./, '').replace(/\.\.\.$/, ''));
  const low = foldYo(flat.toLowerCase());
  // Start at the rarest term the snippet holds - `terms` come rarest first.
  let at = -1;
  for (const t of terms) {
    const i = low.indexOf(foldYo(t));
    if (i >= 0) { at = i; break; }
  }
  // A few words of lead-in, starting on a word boundary.
  let from = Math.max(0, at - 24);
  if (from > 0) {
    const sp = flat.indexOf(' ', from);
    from = sp >= 0 && sp < at ? sp + 1 : at;
  }
  const body = (from > 0 ? '…' : '') + flat.slice(from);
  return cells(body) <= width && cut ? fit(body + '…', width) : fit(body, width);
}

const projectOf = (h) => clean((h.cwd && path.basename(h.cwd)) || h.project);
// No title yet: the turn the session began from says more than the project
// name, which every session in the same directory shares.
const nameOf = (h) => clean(h.title || h.opening || h.prompt) || projectOf(h);

// `compact` is the same answer with no column alignment, for the picker's
// question string, which is not guaranteed to keep runs of spaces.
function render(res, q, lang, { compact = false } = {}) {
  const L = LABELS[lang] || LABELS.en;
  if (!res.hits.length) return L.none(q);
  const year = String(new Date().getFullYear());
  const rows = res.hits.map((h, i) => {
    const when = !h.when ? '?' : h.when.startsWith(year) ? h.when.slice(5, 10) : h.when.slice(2, 10);
    return [String(i + 1), fit(nameOf(h), 18), when, fit(projectOf(h), 14),
            h.session.slice(0, 8), String(h.turns ?? '')];
  });
  const total = res.total ?? res.hits.length;
  const rel = res.relevant ?? total;
  const tail = ['', L.counts(rel, total, res.weak ?? 0, res.hits.length),
                '', `${L.open}: ${nameOf(res.hits[0])}`, res.hits[0].open];
  if (compact) {
    const [, ...head] = L.head;
    return res.hits.map((h, i) => {
      const [n, ...cells_] = rows[i];
      const parts = cells_.map((c, k) => (k === 4 ? `${head[k]}: ${c}` : c));
      return `${n}. ${parts.join(' · ')} · "${fragment(h.snippet, res.terms, 60)}"`;
    }).concat(tail).join('\n');
  }
  const widths = L.head.slice(0, 6).map((head, c) => Math.max(cells(head), ...rows.map((r) => cells(r[c]))));
  const gap = '  ';
  // Capped at 110 cells so the block does not wrap in an ordinary terminal.
  const rest = Math.max(20, 110 - widths.reduce((a, b) => a + b, 0) - gap.length * 6);
  const line = (r) => r.map((cell, c) => (c < 6 ? pad(cell, widths[c]) : cell)).join(gap).trimEnd();
  const out = [line(L.head), line(widths.map((w) => '-'.repeat(w)).concat('-'.repeat(Math.min(rest, 20))))];
  res.hits.forEach((h, i) => out.push(line([...rows[i], `"${fragment(h.snippet, res.terms, rest - 2)}"`])));
  return out.concat(tail).join('\n');
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || 'search';

if (cmd === 'index') {
  try {
    await buildIndex({ full: !!args.full });
  } catch (e) {
    console.error(`ccfind: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'stats') {
  const idx = requireIndex();
  console.log(JSON.stringify({
    built: idx.built, transcripts: idx.files, sessions: idx.sessions.length,
    exchanges: idx.exchanges.length, chunks: idx.N,
    terms: (() => {
      const maxDf = Math.max(4, Math.floor(idx.N * MAX_DF_RATIO));
      let n = 0;
      for (let i = 0; i < idx.T; i++) if (idx.pstart[i + 1] - idx.pstart[i] <= maxDf) n++;
      return n;
    })(),
    avgdl: +idx.avgdl.toFixed(1),
    mbRead: +(idx.bytesRead / 1048576).toFixed(1),
    indexMb: +((safeStat(INDEX)?.size ?? 0) / 1048576).toFixed(2),
    docsMb: +((safeStat(DOCS)?.size ?? 0) / 1048576).toFixed(2),
    titled: idx.sessions.filter((s) => s.title).length,
  }, null, 2));
} else if (cmd === 'show') {
  // Reading one session's shape without opening the transcript: what it started
  // from, every turn in order, so a picked search hit can be understood in place.
  const want = args._[1];
  if (!want) { console.error('usage: ccfind.mjs show <session-id> [--turns N] [--json]'); process.exit(1); }
  const idx = requireIndex();
  const si = idx.sessions.findIndex((x) => x.id.startsWith(want));
  if (si === -1) { console.error(`ccfind: no session starting with ${want}`); process.exit(1); }
  const ses = idx.sessions[si];
  const turns = idx.exchanges
    .map((x, i) => ({ ...x, i }))
    .filter((x) => x.si === si && x.t && x.t !== '(session start)');
  const cap = posInt(args.turns, 40);
  const shown = turns.slice(0, cap);
  if (args.json) {
    console.log(JSON.stringify({
      session: ses.id, title: ses.title, project: ses.project, cwd: ses.cwd,
      branch: ses.branch, first: ses.first, last: ses.last, turns: turns.length,
      shown: shown.map((x) => ({ when: x.ts, prompt: x.t })),
      open: `/resume ${ses.id}`,
      resume: `claude --resume ${ses.id}`,
    }, null, 2));
  } else {
    const width = Math.min(Math.max(process.stdout.columns || 88, 60), 100);
    const day = (t) => (t ? t.slice(0, 16).replace('T', ' ') : '?');
    console.log(`${ses.title || ses.project}`);
    console.log(`${day(ses.first)} to ${day(ses.last)}  ${shortPath(ses.cwd) || ses.project}` +
                `${ses.branch ? '  ' + ses.branch : ''}  ${turns.length} turn${turns.length === 1 ? '' : 's'}`);
    console.log(`open it: /resume ${ses.id}   (in a terminal: claude --resume ${ses.id})\n`);
    console.log('what you asked, in order:');
    let n = 0;
    for (const x of shown) {
      n++;
      console.log(wrap(`${String(n).padStart(2)}. ${day(x.ts).slice(11) || '  '}  ${x.t}`, width - 4, '  '));
    }
    if (turns.length > shown.length) {
      console.log(`\n${turns.length - shown.length} more turns - re-run with --turns ${turns.length}`);
    }
  }
} else if (cmd === 'install' || cmd === 'uninstall') {
  // `ccfind` on PATH without the user hand-writing an alias.
  //
  // Not a symlink: Claude Code installs a plugin into
  // ~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/, and that
  // <version> segment changes on every `claude plugin update`, so a symlink
  // into it dies at the next update. What gets written is a tiny launcher that
  // re-reads installed_plugins.json at run time and imports whatever version is
  // installed now - in the same process, so it costs no extra node startup.
  const self = fileURLToPath(import.meta.url);
  const onPath = (process.env.PATH || '').split(path.delimiter);
  const candidates = [path.join(HOME, '.local', 'bin'), path.join(HOME, 'bin'), '/usr/local/bin'];
  const writable = (d) => { try { fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; } };
  // An explicit CCFIND_BIN_DIR wins outright - it is the user naming the dir,
  // and picking a different one because theirs is not on PATH yet is not help.
  let dir = process.env.CCFIND_BIN_DIR
         || candidates.find((d) => onPath.includes(d) && fs.existsSync(d) && writable(d))
         || candidates.find((d) => fs.existsSync(d) && writable(d))
         || path.join(HOME, '.local', 'bin');
  const link = path.join(dir, 'ccfind');
  const MARK = 'ccfind launcher (generated by `ccfind install`)';
  const launcher = (fallback) => `#!/usr/bin/env node
// ${MARK} - do not edit.
// Resolves the installed plugin version at run time so a plugin update needs
// no reinstall. Delete it with \`ccfind uninstall\`.
//
// CommonJS on purpose. The file has no .mjs extension, and Node only infers
// ESM from the syntax itself since 20.19 - on Node 18, which ccfind supports,
// an import statement here is a SyntaxError and the launcher never runs.
// require plus a dynamic import() works on every supported version.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const FALLBACK = ${JSON.stringify(fallback)};
// Claude Code keeps its registry under CLAUDE_CONFIG_DIR when that is set, and
// the shell running this launcher is the same one that set it.
const CONFIG = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const REG = path.join(CONFIG, 'plugins', 'installed_plugins.json');
const script = (p) => path.join(p, 'skills', 'ccfind', 'scripts', 'ccfind.mjs');

let target = FALLBACK;
try {
  const reg = JSON.parse(fs.readFileSync(REG, 'utf8'));
  const rows = Object.entries(reg.plugins || {})
    .filter(([k]) => k === 'ccfind' || k.startsWith('ccfind@'))
    .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
    .filter((r) => r && r.installPath)
    .sort((a, b) => String(a.lastUpdated || '').localeCompare(String(b.lastUpdated || '')));
  for (const r of rows) if (fs.existsSync(script(r.installPath))) target = script(r.installPath);
} catch { /* no registry - fall back to the path this launcher was installed from */ }

if (!fs.existsSync(target)) {
  console.error('ccfind: plugin files not found at ' + target);
  console.error('reinstall the plugin, then run: ccfind install');
  process.exit(1);
}
// A dynamic import resolves an ES module from CommonJS; top-level await does not
// exist here, so failures are reported through the rejection instead.
import(pathToFileURL(target).href).catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

  if (cmd === 'uninstall') {
    let st = null;
    try { st = fs.lstatSync(link); } catch { console.log(`nothing at ${link}`); process.exit(0); }
    const ours = st.isSymbolicLink()
      ? fs.readlinkSync(link).endsWith('ccfind.mjs')            // 0.6.0 and earlier
      : (() => { try { return fs.readFileSync(link, 'utf8').includes(MARK); } catch { return false; } })();
    if (!ours) {
      console.error(`ccfind: ${link} was not written by ccfind - leaving it alone`);
      process.exit(1);
    }
    fs.unlinkSync(link);
    console.log(`removed ${link}`);
  } else {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
      console.error(`ccfind: cannot create ${dir}: ${e.message}`);
      process.exit(1);
    }
    let st = null;
    try { st = fs.lstatSync(link); } catch { /* free */ }
    if (st && !st.isSymbolicLink()) {
      let mine = false;
      try { mine = fs.readFileSync(link, 'utf8').includes(MARK); } catch { /* binary or unreadable */ }
      if (!mine) {
        console.error(`ccfind: ${link} already exists and was not written by ccfind - not touching it`);
        process.exit(1);
      }
    }
    try {
      if (st) fs.unlinkSync(link);
      fs.writeFileSync(link, launcher(self), { mode: 0o755 });
    } catch (e) {
      console.error(`ccfind: cannot write ${link}: ${e.message}`);
      process.exit(1);
    }
    console.log(`installed: ${link}`);
    console.log(`  resolves to the installed plugin, currently ${shortPath(self)}`);
    if (!onPath.includes(dir)) {
      // The startup file to append to is the one the user's own shell reads.
      // Naming ~/.zshrc to someone running bash sends them to edit a file that
      // is never sourced, and the command then still does not exist - which
      // looks like the launcher failed rather than like the wrong advice it is.
      const sh = path.basename(process.env.SHELL || '');
      const line = `export PATH="${dir}:$PATH"`;
      console.log(`\n${dir} is not on your PATH. Add it:`);
      if (sh === 'fish') {
        console.log(`  fish_add_path ${dir}`);
      } else if (sh === 'bash') {
        // macOS terminals start login shells, which read ~/.bash_profile and
        // ignore ~/.bashrc; Linux ones are interactive non-login and do the
        // opposite.
        const rc = process.platform === 'darwin' ? '~/.bash_profile' : '~/.bashrc';
        console.log(`  echo '${line}' >> ${rc} && exec bash`);
      } else if (sh === 'zsh' || !sh) {
        console.log(`  echo '${line}' >> ~/.zshrc && exec zsh`);
      } else {
        console.log(`  ${line}`);
        console.log(`  put that line in ${sh}'s startup file to make it stick`);
      }
    } else {
      console.log('run it as: ccfind pick "<query>"');
    }
  }
} else if (cmd === 'open') {
  // "Open it" for real. `/resume <id>` switches the window it is typed in, but
  // nothing a plugin can call switches the active session, so the only honest
  // way to open a session from inside one is a new terminal window running
  // `claude --resume`. Working directory is the session's own cwd, so relative
  // paths in it still mean what they meant.
  const want = args._[1];
  if (!want) { console.error('usage: ccfind.mjs open <session-id>'); process.exit(1); }
  const idx = requireIndex();
  const ses = idx.sessions.find((x) => x.id.startsWith(want));
  if (!ses) { console.error(`ccfind: no session starting with ${want}`); process.exit(1); }
  // The id lands unquoted in a shell command below. It is a transcript's file
  // name, so a stray file with metacharacters in its name must stop here rather
  // than run inside the new window.
  if (!/^[A-Za-z0-9._-]+$/.test(ses.id)) { console.error(`ccfind: refusing to launch: session id ${JSON.stringify(ses.id)} is not a plain file name`); process.exit(1); }
  const cwd = ses.cwd && fs.existsSync(ses.cwd) ? ses.cwd : HOME;
  // Single quotes are the quoting a POSIX shell reads literally: a `$`, a
  // backtick or a double quote in a directory name stays a character. JSON
  // quoting only looks the same, and `$HOME` inside it would expand.
  const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  const inner = `cd ${shq(cwd)} && claude --resume ${ses.id}`;
  // The same command wrapped so a Linux emulator still confirms closing the
  // window. Two things are needed and neither is enough alone. `set -m` turns on
  // job control, which puts `claude` in its own process group: a VTE terminal
  // decides whether anything is running by comparing the pty's foreground process
  // group with the process it spawned, and without job control `claude` shares the
  // shell's group, the two match, and the first click on the close button ends the
  // session with no prompt - while every other window of the same terminal asks.
  // The trailing `exit $?` is what keeps a shell there to own that group at all:
  // a shell handed `-c` replaces itself with the last command rather than forking
  // it, job control or not, so without the builtin `claude` simply becomes the
  // terminal's own process again. The exit status is still `claude`'s.
  //
  // Not on macOS: `do script` types the command into a new window's *interactive*
  // shell, which already has job control and stays at a prompt when `claude`
  // quits, so Terminal and iTerm warn on their own - and exiting that shell would
  // close a window the user was meant to keep. Not in tmux either: `kill-window`
  // never asks.
  const guiInner = `set -m; ${inner}; exit $?`;

  // Ordered by how little it surprises the user: their own multiplexer first,
  // then the terminal they are actually in, then anything installed.
  const emulators = () => {
    if (process.env.TMUX) return [['tmux', ['new-window', '-n', 'ccfind', 'sh', '-lc', inner]]];
    if (process.platform === 'darwin') {
      const app = process.env.TERM_PROGRAM === 'iTerm.app' ? 'iTerm' : 'Terminal';
      const script = app === 'iTerm'
        ? `tell application "iTerm" to tell current window to create tab with default profile command "sh -lc ${inner.replace(/["\\]/g, '\\$&')}"`
        : `tell application "Terminal" to do script ${JSON.stringify(inner)}`;
      return [['osascript', ['-e', script]], ['osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(inner)}`]]];
    }
    // xdg-terminal-exec first: it is the freedesktop dispatcher and honours the
    // terminal the user actually chose, which no hard-coded list can know. The
    // rest are the emulators that ship as a desktop's default, newest first -
    // ptyxis is GNOME's since Fedora 41, kgx (GNOME Console) before that, and a
    // box with neither still has gnome-terminal.
    const linux = [['xdg-terminal-exec', ['sh', '-lc', guiInner]],
                   ['x-terminal-emulator', ['-e', 'sh', '-lc', guiInner]],
                   ['ptyxis', ['--', 'sh', '-lc', guiInner]],
                   ['kgx', ['--', 'sh', '-lc', guiInner]],
                   ['gnome-terminal', ['--', 'sh', '-lc', guiInner]],
                   ['konsole', ['-e', 'sh', '-lc', guiInner]],
                   ['foot', ['sh', '-lc', guiInner]],
                   ['kitty', ['sh', '-lc', guiInner]],
                   ['wezterm', ['start', '--', 'sh', '-lc', guiInner]],
                   ['alacritty', ['-e', 'sh', '-lc', guiInner]],
                   ['terminator', ['-x', 'sh', '-lc', guiInner]],
                   ['xfce4-terminal', ['-x', 'sh', '-lc', guiInner]],
                   ['xterm', ['-e', 'sh', '-lc', guiInner]]];
    return process.env.TERMINAL ? [[process.env.TERMINAL, ['-e', 'sh', '-lc', guiInner]], ...linux] : linux;
  };

  if (process.env.CCFIND_OPEN_DRYRUN) {
    for (const [c, a] of emulators()) console.log([c, ...a].map((x) => JSON.stringify(x)).join(' '));
    process.exit(0);
  }
  // `osascript` is the tool, not the thing the user sees - name the app.
  const label = (c) => (c !== 'osascript' ? c
    : process.env.TERM_PROGRAM === 'iTerm.app' ? 'iTerm' : 'Terminal');
  // Two shapes of terminal, and the difference matters here. A client-server
  // one (ptyxis, gnome-terminal, kgx) hands the request to its already-running
  // instance and exits 0 in a few hundred ms. A foreground one (kitty, foot,
  // xterm) *is* the window: it does not exit while the window is open. So
  // spawnSync would block this process for as long as the user keeps the window
  // around - and `open` is run from inside a tool call, which would hang with
  // it. Asynchronous instead, with three outcomes: an early exit 0 means the
  // window is up, an early non-zero exit or a spawn error means try the next
  // candidate, and still running after the grace period means it is a
  // foreground terminal that opened fine, so let go of it and stop.
  const GRACE_MS = posInt(process.env.CCFIND_OPEN_GRACE_MS, 700);
  const launch = (c, a) => new Promise((resolve) => {
    let child;
    try { child = spawn(c, a, { stdio: 'ignore', detached: true, env: cleanEnv() }); }
    catch { resolve(false); return; }
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
    // unref so this process can exit while the terminal it opened keeps running.
    const timer = setTimeout(() => { child.unref(); done(true); }, GRACE_MS);
    child.on('error', () => done(false));
    // A null code means killed by a signal, which is not an opened window.
    child.on('exit', (code) => done(code === 0));
  });
  let opened = null;
  for (const [c, a] of emulators()) {
    if (await launch(c, a)) { opened = c; break; }
  }
  if (opened) {
    console.log(`opened ${ses.title || ses.id.slice(0, 8)} in a new ${label(opened)} window`);
    console.log(`  ${cwd}`);
  } else {
    console.error('ccfind: could not open a terminal window here.');
    console.error(`switch this window instead:  /resume ${ses.id}`);
    console.error(`or run:  ${inner}`);
    process.exit(1);
  }
} else if (cmd === 'pick') {
  // Arrow-key picker for a real terminal. Inside Claude Code a skill cannot take
  // over the screen, so this is the only place where "select it and open it" can
  // literally mean that: Enter hands the terminal to `claude --resume`.
  const q = args._.slice(1).join(' ');
  if (!q) { console.error('usage: ccfind.mjs pick <query> [--limit N] [--all]'); process.exit(1); }
  const limit = posInt(args.limit, 15);
  const all = !!args.all;
  let res;
  try {
    res = search(q, { limit, group: 'session', all });
  } catch (e) { console.error(`ccfind: ${e.message}`); process.exit(1); }
  if (!res.hits.length) { console.error(`nothing matched: ${res.words.join(' ')}`); process.exit(1); }

  const dry = !!process.env.CCFIND_PICK_DRYRUN;
  const open = (h) => {
    if (dry) { console.log(h.resume); process.exit(0); }
    const r = spawnSync('claude', ['--resume', h.session], { stdio: 'inherit', env: cleanEnv() });
    if (r.error) {
      console.error(`ccfind: could not run claude (${r.error.message})`);
      console.error(h.resume);
      process.exit(1);
    }
    process.exit(r.status ?? 0);
  };

  // A key script in CCFIND_PICK_KEYS is fed to the same handler a terminal feeds,
  // which is how the filter gets tested without a pseudo-terminal: `\e` is Escape,
  // `\r` is Enter, `\b` is Backspace (DEL, 0x7f - what a modern keyboard sends), `\xNN` is that byte, and every other
  // character is itself.
  const keyScript = process.env.CCFIND_PICK_KEYS
    ? process.env.CCFIND_PICK_KEYS
        .replace(/\\e/g, '\u001b').replace(/\\r/g, '\r').replace(/\\b/g, '\u007f')
        .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    : '';

  // No tty means no arrows: print the list and the commands rather than pretending.
  if (!keyScript && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    human(res);
    process.exit(0);
  }

  const ESC = '\u001b';
  let rows = res.hits;
  let query = q;
  let cur = 0;
  const w = () => Math.min(Math.max(process.stdout.columns || 80, 60), 120);
  const trunc = (t, n) => (t && t.length > n ? t.slice(0, n - 1) + '…' : t || '');

  // Rows visible at once: the terminal height minus the header and the detail
  // pane, so a 13-hit list on a 24-row window scrolls instead of eating its own
  // header. `top` is the first visible row and follows the cursor in draw().
  let top = 0;
  // The filter line is drawn under the list, and the list gives up two rows to
  // it, so the screen row a click lands on keeps meaning the same row either way.
  let filtering = false, buf = '', saved = null;
  const viewport = () => Math.max(3, Math.min(Math.max(rows.length, 1),
    (process.stdout.rows || 24) - 9 - (filtering ? 2 : 0)));

  // Every keystroke inside the filter re-runs the search. The index is already
  // in memory by then, so that costs a few milliseconds and reads no file.
  // An empty filter matches nothing, which is a state the screen has to survive:
  // no cursor, no detail pane, and Enter opening nothing.
  const requery = (text) => {
    let r;
    try { r = search(text, { limit, group: 'session', all }); } catch { return; }
    res = r; rows = r.hits; query = text;
    cur = rows.length ? Math.min(cur, rows.length - 1) : 0;
    top = 0;
  };
  const step = (d) => { if (rows.length) cur = (cur + d + rows.length) % rows.length; };

  let quiet = false;
  const draw = () => {
    if (quiet) return;
    const width = w();
    const vp = viewport();
    if (cur < top) top = cur;
    if (cur >= top + vp) top = cur - vp + 1;
    if (top > rows.length - vp) top = Math.max(0, rows.length - vp);
    let out = `${ESC}[2J${ESC}[H`;
    out += `ccfind: ${res.total} session${res.total === 1 ? '' : 's'} match "${query}"` +
           `${res.total > rows.length ? `, showing ${rows.length}` : ''}` +
           `${rows.length > vp ? `  [${cur + 1}/${rows.length}]` : ''}\n`;
    out += filtering
      ? `${ESC}[2m type to filter, enter to keep it, esc to put the old list back${ESC}[0m\n\n`
      : `${ESC}[2m up/down or click to move, / to filter, enter to resume, q to quit${ESC}[0m\n\n`;
    rows.slice(top, top + vp).forEach((h, k) => {
      const i = top + k;
      const when = h.when ? h.when.slice(0, 10) : '          ';
      const label = `${when}  ${trunc(h.title || h.project, width - 34)}`;
      const score = String(h.score).padStart(7);
      out += i === cur
        ? `${ESC}[7m > ${label.padEnd(width - 12)}${score} ${ESC}[0m\n`
        : `   ${label.padEnd(width - 12)}${ESC}[2m${score}${ESC}[0m\n`;
    });
    if (!rows.length) out += `${ESC}[2m   nothing matches${ESC}[0m\n`;
    if (rows.length > vp) {
      const above = top, below = rows.length - top - vp;
      out += `${ESC}[2m   ${above ? `${above} above` : ''}${above && below ? ', ' : ''}` +
             `${below ? `${below} below` : ''}${ESC}[0m\n`;
    }
    const h = rows[cur];
    if (h) {
      out += `\n${ESC}[2m${'-'.repeat(width - 2)}${ESC}[0m\n`;
      out += `${shortPath(h.cwd) || h.project}${h.branch ? '  ' + h.branch : ''}` +
             `${h.turns ? `  ${h.turns} turns` : ''}\n`;
      if (h.opening) out += `${ESC}[2mbegan:${ESC}[0m ${trunc(h.opening, w() - 8)}\n`;
      if (h.prompt && h.prompt !== '(session start)')
        out += `${ESC}[2masked:${ESC}[0m ${trunc(h.prompt, w() - 8)}\n`;
      out += `${ESC}[2m${h.field}:${ESC}[0m ${trunc(h.snippet.replace(/\s+/g, ' '), w() - 8)}\n`;
    }
    if (filtering) out += `\n${ESC}[2mfilter:${ESC}[0m ${buf}${ESC}[7m ${ESC}[0m\n`;
    process.stdout.write(out);
  };

  // Mouse: SGR tracking (1006) on top of normal button tracking (1000), so a
  // click can select a row and the wheel can scroll. It must be turned back off
  // on every exit path - left on, it eats the terminal's own text selection.
  const MOUSE_ON = `${ESC}[?1000h${ESC}[?1006h`, MOUSE_OFF = `${ESC}[?1000l${ESC}[?1006l`;
  // Rows start on the 4th screen line: header, hint, blank, then the list.
  const FIRST_ROW = 4;

  // Raw mode only exists when a terminal is on the other end, so a replayed key
  // script has to be able to leave without touching it.
  let raw = false;
  const leave = (fn) => {
    if (raw) {
      process.stdin.setRawMode(false);
      process.stdout.write(`${MOUSE_OFF}${ESC}[2J${ESC}[H`);
    }
    fn();
  };
  // One chunk can carry several keys - held arrows, or a terminal that batches -
  // so consume the whole buffer instead of comparing it to one sequence, which
  // silently drops every keypress after the first.
  const onKeys = (chunk) => {
    let s = chunk, moved = false;
    while (s.length) {
      // SGR mouse report: ESC [ < button ; col ; row (M press | m release)
      const mouse = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])/.exec(s);
      if (mouse) {
        const [, btn, , rowStr, kind] = mouse;
        const b = +btn, row = +rowStr;
        s = s.slice(mouse[0].length);
        if (b === 64) { step(-1); moved = true; continue; }  // wheel up
        if (b === 65) { step(1); moved = true; continue; }   // wheel down
        if (kind !== 'M' || b !== 0) continue;               // release, or not the left button
        const hit = top + (row - FIRST_ROW);
        if (hit < 0 || hit >= rows.length || row < FIRST_ROW) continue;   // clicked outside the list
        if (hit === cur) return leave(() => open(rows[cur]));             // click the highlighted row to open it
        cur = hit; moved = true;
        continue;
      }
      const three = s.slice(0, 3);
      if (three === `${ESC}[A` || three === `${ESC}OA`) { step(-1); moved = true; s = s.slice(3); continue; }
      if (three === `${ESC}[B` || three === `${ESC}OB`) { step(1); moved = true; s = s.slice(3); continue; }
      const k = s[0];
      s = s.slice(1);
      if (filtering) {
        // The escape sequences above are matched first, so an arrow key moves the
        // cursor here too instead of typing itself into the buffer. Anything from
        // U+0020 up is a character the query can hold, Cyrillic included.
        if (k === '\r' || k === '\n') { filtering = false; saved = null; moved = true; }
        else if (k === ESC) { ({ res, rows, query, cur, top } = saved); filtering = false; saved = null; moved = true; }
        else if (k === '\u0003') return leave(() => process.exit(0));
        else if (k === '\u007f' || k === '\u0008') { buf = buf.slice(0, -1); requery(buf); moved = true; }
        else if (k === '\u0015') { buf = ''; requery(buf); moved = true; }  // ctrl-u clears the line
        else if (k.codePointAt(0) >= 32) { buf += k; requery(buf); moved = true; }
        continue;
      }
      if (k === 'k') { step(-1); moved = true; }
      else if (k === 'j') { step(1); moved = true; }
      // `/` opens the filter on the query that is already showing, so a search can
      // be narrowed in place instead of quitting and running ccfind again.
      else if (k === '/') { saved = { res, rows, query, cur, top }; filtering = true; buf = query; moved = true; }
      else if (k === '\r' || k === '\n') { if (rows.length) return leave(() => open(rows[cur])); }
      else if (k === 'q' || k === '\u0003' || k === ESC) return leave(() => process.exit(0));
    }
    if (moved) draw();
  };

  if (keyScript) {
    // Replaying keys with the screen off: what a test reads is the state the keys
    // left behind, printed once the script runs out.
    quiet = true;
    onKeys(keyScript);
    console.log(`filter: ${query}`);
    console.log(rows.length ? rows[cur].resume : '(no match)');
    process.exit(0);
  }

  raw = true;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  process.stdout.write(MOUSE_ON);
  process.on('exit', () => { try { process.stdout.write(MOUSE_OFF); } catch { /* closed */ } });
  draw();
  process.stdin.on('data', onKeys);
} else if (cmd === 'bench') {
  const queries = args._.slice(1);
  if (!queries.length) { console.error('bench needs queries'); process.exit(1); }
  requireIndex();
  for (const q of queries) {
    const t = Date.now();
    const r = search(q, { limit: 1 });
    const ms = Date.now() - t;
    const h = r.hits[0];
    console.log(`${JSON.stringify(q).padEnd(30)} ${String(ms).padStart(5)}ms  ${String(r.sessionsScored).padStart(3)} sess  top=${h ? String(h.score).padStart(7) : '      -'}  ${h ? (h.title || h.project) : '(none)'}`);
  }
} else {
  const q = (cmd === 'search' ? args._.slice(1) : args._).join(' ');
  if (!q) {
    console.error('usage: ccfind.mjs search <query> [--limit N] [--group session|exchange]');
    console.error('                              [--project S] [--session ID] [--days N] [--field F]');
    console.error('                              [--exclude ID[,ID...]] [--self] [--all] [--json]');
    console.error('                              [--lang en|ru]');
    process.exit(1);
  }
  // A garbled --days used to disable the filter silently (NaN is falsy) and a
  // negative one silently matched nothing. Both now mean "no date filter", and
  // say so on stderr so stdout stays clean JSON.
  const days = posNum(args.days, null);
  if (args.days !== undefined && days === null) {
    console.error(`ccfind: ignoring --days ${args.days} - not a positive number of days`);
  }
  // The same courtesy for the other flags: a value that cannot be used is
  // dropped and said so, never quietly turned into something else.
  const given = (v) => (v === true ? '' : ` ${v}`);
  const limit = posInt(args.limit, 10);
  if (args.limit !== undefined && posInt(args.limit, null) === null) {
    console.error(`ccfind: ignoring --limit${given(args.limit)} - not a positive count`);
  }
  const group = args.group === 'exchange' || args.group === 'session' ? args.group : 'session';
  if (args.group !== undefined && group !== args.group) {
    console.error(`ccfind: ignoring --group${given(args.group)} - it is session or exchange`);
  }
  for (const flag of ['project', 'session', 'field', 'exclude']) {
    if (args[flag] === true) console.error(`ccfind: ignoring --${flag} - it needs a value`);
  }
  let res;
  try {
    res = search(q, {
      limit,
      group,
      project: typeof args.project === 'string' ? args.project : null,
      session: typeof args.session === 'string' ? args.session : null,
      field: typeof args.field === 'string' ? args.field : null,
      // The session doing the searching is never the answer to its own question.
      // Comma-separated so a caller can drop several known-irrelevant sessions at
      // once (a benchmark excluding its own scratch runs, a retry of a bad session).
      // --self lifts only the automatic self-exclusion; an explicit --exclude
      // list stays honored either way.
      exclude: [...(typeof args.exclude === 'string' ? args.exclude.split(',') : []),
                ...(args.self ? [] : [process.env.CLAUDE_CODE_SESSION_ID || null,
                                      process.env.CLAUDE_SESSION_ID || null])]
               .map((s) => s && s.trim()).filter(Boolean),
      days,
      // Everything BM25 scored, gate and all. For "did I ever mention X at all",
      // where a single passing reference is the answer.
      all: !!args.all,
    });
  } catch (e) {
    // A typo in a flag or a missing index is a usage problem, not a crash.
    console.error(`ccfind: ${e.message}`);
    process.exit(1);
  }
  if (args.json) {
    const asked = typeof args.lang === 'string' ? args.lang.toLowerCase() : null;
    const lang = asked && Object.hasOwn(LABELS, asked) ? asked : detectLang(q);
    if (args.lang !== undefined && lang !== asked) {
      console.error(`ccfind: ignoring --lang${given(args.lang)} - it is ${Object.keys(LABELS).join(' or ')}`);
    }
    const client = clientAdvice();
    const out = { ...res, lang, rendered: render(res, q, lang),
                  renderedCompact: render(res, q, lang, { compact: true }) };
    console.log(JSON.stringify(client ? { ...out, client } : out, null, 2));
  } else human(res);
}
