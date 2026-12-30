// Runs in the SRF tab (isolated world). It reads what SRF shows and tells the recorder page:
//   sheet    a new exercise appeared (its ABC text, and the notes read from the drawn score)
//   countin  SRF's count-in started; beat = one count-in beat; countin-end
//   cursor-on / cursor-off   SRF's play cursor appeared / went away
//   result   SRF's score dialog finished (total, Correct/Wrong/Missing/early-late, error marks, cover used)
//   clock / cover / cursor-move / run-end   the REC run's beat clock and the look-ahead cover (see below)
//   click / key / route      what was pressed, so takes can be checked later
//   midi     only as a backup, when the recorder page can't open the keyboard itself
// It changes nothing on SRF's page except a small status pill in the bottom-left corner and, only when the
// look-ahead cover is turned on, grey boxes over the notes during a REC run.
(() => {
  'use strict';
  if (window.__sr4) return;
  window.__sr4 = 1;

  const VERSION = (() => { try { return chrome.runtime.getManifest().version; } catch (e) { return '?'; } })();
  const DIALOGS = '[role="dialog"],dialog,.assessment-score-dialog,.assignment-report-dialog';
  const ERROR_FORMAT = ['measure', 'beat', 'kind(wrong|missing|rhythm)', 'detail(pitch or start-late/end-early/...)', 'dataIndex'];
  const NOTE_FORMAT = ['dataIndex', 'line', 'measure', 'voice', 'noteInMeasure', 'duration(whole=1)', 'pitches(abc, z=rest, chord a+b)', 'accidentals'];
  const epoch = () => performance.timeOrigin + performance.now();
  const pageId = Math.random().toString(36).slice(2, 10);
  const timers = [];
  let dead = false;

  // ---------- messaging ----------
  function alive() { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } }
  function shutdown() {
    dead = true;
    timers.forEach(t => clearInterval(t));
    if (pill.host) pill.host.remove();
    if (prepObs) prepObs.disconnect();
    document.querySelectorAll('.sr4-cover').forEach(g => g.remove());
  }
  function send(type, data) {
    if (dead) return Promise.resolve(null);
    if (!alive()) { shutdown(); return Promise.resolve(null); }   // the extension was reloaded or removed
    const msg = { sr4: true, type, data: data || {}, at: epoch(), page: { id: pageId, path: location.pathname } };
    try { return chrome.runtime.sendMessage(msg).catch(() => null); } catch (e) { return Promise.resolve(null); }
  }

  // ---------- small helpers ----------
  function fnv(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  function visible(el) {
    if (!el || !el.isConnected || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.05;
  }
  function txt(el, n) {
    return String((el && (el.innerText || el.textContent)) || '').replace(/[ \t ]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim().slice(0, n);
  }
  // Labels of buttons and clicked elements go into the saved files. Leave out account areas and anything
  // that looks like an e-mail address, so the files never carry the SRF account name.
  const PRIVATE_AREA = 'nav,[role="navigation"],[class*="account" i],[class*="user" i],[class*="profile" i],[class*="avatar" i],[class*="login" i]';
  function labelOf(el) {
    if (el.closest && el.closest(PRIVATE_AREA)) return '';
    const l = String(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return l.includes('@') ? '' : l;
  }

  // ---------- the score ----------
  function mainHost() {
    let best = null, bestN = 0;
    for (const h of document.querySelectorAll('.render-abc')) {
      if (h.closest(DIALOGS)) continue;
      const n = h.querySelectorAll('g.abcjs-note,g.abcjs-rest').length;
      if (n > bestN) { best = h; bestN = n; }
    }
    if (best) return best;
    for (const s of document.querySelectorAll('svg')) {
      if (s.closest(DIALOGS)) continue;
      const n = s.querySelectorAll('g.abcjs-note,g.abcjs-rest').length;
      if (n > bestN) { best = s.parentElement; bestN = n; }
    }
    return best;
  }
  const numCls = (cls, p) => { const m = new RegExp('(?:^|\\s)abcjs-' + p + '(-?\\d+)(?=\\s|$)').exec(cls); return m ? +m[1] : null; };
  const durCls = cls => { const m = /(?:^|\s)abcjs-d(\d+)(?:-(\d+))?(?=\s|$)/.exec(cls); return m ? +(m[1] + (m[2] ? '.' + m[2] : '')) : null; };
  // One row per drawn note or rest, in drawing order (see NOTE_FORMAT).
  function readNotes(host) {
    const out = [];
    for (const g of host.querySelectorAll('g.abcjs-note,g.abcjs-rest')) {
      const cls = g.getAttribute('class') || '';
      const rest = /(?:^|\s)abcjs-rest(?=\s|$)/.test(cls);
      const heads = rest ? [] : [...g.querySelectorAll('.abcjs-notehead')].map(e => e.getAttribute('data-name') || '?');
      const acc = [...g.querySelectorAll('[data-name^="accidentals."]')].map(e => e.getAttribute('data-name').slice(12));
      const di = g.getAttribute('data-index');
      out.push([di == null ? null : +di, numCls(cls, 'l'), numCls(cls, 'mm'), numCls(cls, 'v'), numCls(cls, 'n'), durCls(cls), rest ? 'z' : heads.join('+'), acc.join('+')]);
    }
    return out;
  }
  const noteKey = n => `${n[2]}.${n[3]}.${n[4]}:${n[5]}:${n[6]}`;
  // Is a new reading of the score the same exercise? Disappearing Measures and redraws only take notes
  // away, so what is left still follows the old notes in order (per voice). A new exercise doesn't.
  function voiceSeqs(notes) {
    const m = new Map();
    for (const n of notes) {
      if (n[6] === 'z') continue;
      const v = n[3] || 0;
      if (!m.has(v)) m.set(v, []);
      m.get(v).push(n[5] + ':' + n[6]);
    }
    return m;
  }
  function lcs(a, b) {
    if (!a.length || !b.length) return 0;
    let prev = new Uint16Array(b.length + 1), cur = new Uint16Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      const t = prev; prev = cur; cur = t;
    }
    return prev[b.length];
  }
  function follows(newer, older) {   // share of the newer reading's notes found, in order, in the older one
    const A = voiceSeqs(newer), B = voiceSeqs(older);
    let hit = 0, tot = 0;
    for (const [v, a] of A) { tot += a.length; hit += lcs(a, B.get(v) || []); }
    return tot ? hit / tot : 1;
  }
  function readHeader(host, notes) {
    const ks = host.querySelector('.abcjs-key-signature');
    const ka = ks ? [...ks.querySelectorAll('[data-name^="accidentals."]')].map(e => e.getAttribute('data-name').slice(12)) : [];
    const ts = host.querySelector('.abcjs-time-signature');
    const tn = ts ? [...ts.querySelectorAll('[data-name]')].map(e => e.getAttribute('data-name')).filter(x => x && !/^staff-extra/.test(x)) : [];
    const tempo = host.querySelector('.abcjs-tempo');
    let bars = 0;
    const voices = new Set();
    for (const n of notes) { if (n[2] != null) bars = Math.max(bars, n[2] + 1); voices.add(n[3]); }
    return {
      key: ka.length ? `${ka.length} ${ka[0]}` : 'none',
      time: tn.join('/'),
      tempo: tempo ? txt(tempo, 40).replace(/\n/g, ' ') : '',
      bars, voices: voices.size, notes: notes.length,
      svgs: host.querySelectorAll('svg').length
    };
  }
  // Quick check that runs every tick: only when it changes are the notes read again.
  function fingerprint(host) {
    if (!host) return '';
    const gs = host.querySelectorAll('g.abcjs-note,g.abcjs-rest');
    const n = gs.length;
    if (!n) return '0';
    const one = i => { const g = gs[i], h = g.querySelector('.abcjs-notehead'); return (g.getAttribute('data-index') || '') + ':' + numCls(g.getAttribute('class') || '', 'mm') + ':' + (h ? h.getAttribute('data-name') : 'z'); };
    return `${n}#${one(0)}#${one(n >> 1)}#${one(n - 1)}`;
  }
  // Only used when the ABC text can't be found: the drawn score as one SVG file.
  function serializeSvg(host) {
    const svgs = [...host.querySelectorAll('svg')].filter(s => s.querySelector('.abcjs-note,.abcjs-rest,.abcjs-staff'));
    if (!svgs.length) return '';
    let y = 0, W = 0;
    const parts = [];
    for (const s of svgs) {
      const vb = String(s.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      const r = s.getBoundingClientRect();
      const ok = vb.length === 4 && vb[2] > 0 && vb[3] > 0;
      const w = ok ? vb[2] : r.width, h = ok ? vb[3] : r.height;
      const c = s.cloneNode(true);
      c.querySelectorAll('.sr4-cover').forEach(e => e.remove());
      parts.push(`<g transform="translate(${ok ? -vb[0] : 0},${y - (ok ? vb[1] : 0)})">${c.innerHTML}</g>`);
      y += h + 10;
      W = Math.max(W, w);
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${Math.ceil(W)} ${Math.ceil(y)}" width="${Math.ceil(W)}" height="${Math.ceil(y)}" fill="currentColor" stroke="currentColor" style="color:#000;background:#fff">${parts.join('')}</svg>`;
  }

  // ---------- ABC text from SRF's page (asked from srf-main.js) ----------
  let reqSeq = 0, vueInfo = null;
  function askAbc() {
    return new Promise(resolve => {
      const id = `${pageId}:${++reqSeq}`;
      let done = false;
      const on = e => {
        let r = null;
        try { r = JSON.parse(e.detail); } catch (x) { return; }
        if (!r || r.id !== id) return;
        done = true;
        document.removeEventListener('sr4:res', on);
        resolve(r);
      };
      document.addEventListener('sr4:res', on);
      document.dispatchEvent(new CustomEvent('sr4:req', { detail: JSON.stringify({ id }) }));
      setTimeout(() => { if (!done) { document.removeEventListener('sr4:res', on); resolve(null); } }, 1500);
    });
  }
  function pickAbc(res, nNotes) {
    vueInfo = res ? { roots: res.roots, visited: res.visited, found: (res.found || []).map(f => ({ comp: f.comp, prop: f.prop, notes: f.notes, inDialog: f.inDialog, len: f.abc.length })), error: res.error || '' } : { error: 'no answer' };
    const c = (res && res.found || []).filter(f => !f.inDialog);
    if (!c.length) return null;
    c.sort((a, b) => (Math.abs(a.notes - nNotes) - Math.abs(b.notes - nNotes)) || (b.notes - a.notes));
    return c[0];
  }

  // ---------- sheet tracking ----------
  let sheet = null, lastFp = '', busy = false, sheetsSeen = 0, runSinceResult = true;
  function sheetMsg(s) {
    return { id: s.id, seq: s.seq, abc: s.abc, abcFrom: s.abcFrom, extra: s.extra, header: s.header,
             notes: s.notes, noteFormat: NOTE_FORMAT, svg: s.abc ? '' : s.svg, seenAt: s.seenAt };
  }
  async function checkSheet() {
    if (busy) return;
    const host = mainHost();
    const fp = fingerprint(host);
    if (fp === lastFp) return;
    busy = true;
    try {
      lastFp = fp;
      if (!host) return;
      const notes = readNotes(host);
      if (notes.length < 2) return;
      const keys = notes.map(noteKey);
      if (sheet) {
        if (notes.length > sheet.notes.length && follows(sheet.notes, notes) >= 0.9 && epoch() - sheet.seenAt < 4000) {
          // The first look caught the score half drawn: keep the sheet, take the fuller reading.
          sheet.notes = notes;
          sheet.keys = new Set(keys);
          sheet.header = readHeader(host, notes);
          if (!sheet.abc) sheet.svg = serializeSvg(host);
          send('sheet', sheetMsg(sheet));
          return;
        }
        // While SRF runs (count-in or cursor showing) a new exercise can't appear: any change is SRF
        // erasing or redrawing this one. Otherwise: same key and time signature, and the notes left
        // still follow the old ones.
        const h = readHeader(host, notes);
        const sameHead = h.key === sheet.header.key && h.time === sheet.header.time;
        if (prepOn || cursorOn || (sameHead && follows(notes, sheet.notes) >= 0.8)) {
          // Same exercise, partly erased (Disappearing Measures), scrolled or redrawn.
          if (!sheet.abc && sheet.abcTries < 3) {
            sheet.abcTries++;
            const p = pickAbc(await askAbc(), sheet.notes.length);
            if (p) { sheet.abc = p.abc; sheet.abcFrom = `vue:${p.comp}.${p.prop}`; sheet.extra = p.extra; send('sheet', sheetMsg(sheet)); }
          }
          return;
        }
      }
      const p = pickAbc(await askAbc(), notes.length);
      const header = readHeader(host, notes);
      sheet = {
        id: 's' + fnv(`${header.key}|${header.time}|${keys.join('|')}`), seq: ++sheetsSeen, keys: new Set(keys), notes,
        header, abc: p ? p.abc : '', abcFrom: p ? `vue:${p.comp}.${p.prop}` : '',
        extra: p ? p.extra : {}, abcTries: 0, seenAt: epoch(), svg: ''
      };
      if (!sheet.abc) sheet.svg = serializeSvg(host);
      runSinceResult = true;
      endRun('sheet');
      send('sheet', sheetMsg(sheet));
      // One structure report per page: after the first result (most complete), else a minute after the first sheet.
      if (!diagSent && !diagTimer) diagTimer = setTimeout(() => { if (!diagSent) sendDiag(); }, 60000);
    } catch (e) {
      console.warn('[sr4] sheet', e);
    } finally {
      busy = false;
    }
  }

  // ---------- count-in and cursor ----------
  let prepOn = false, beatSig = '', cursorOn = false, fastOn = false, prepEl = null, prepObs = null;
  function checkPrep() {
    let prep = null;
    for (const p of document.querySelectorAll('.prep-beats')) if (visible(p)) { prep = p; break; }
    if (prep) {
      if (!prepOn) { prepOn = true; runSinceResult = true; startRun(prep); send('countin', { text: txt(prep, 40) }); }
      if (prep !== prepEl) watchPrep(prep);
      const passed = prep.querySelectorAll('.beat-passed').length;
      const cur = prep.querySelector('.current-prep-beat');
      const sig = passed + ':' + (cur ? txt(cur, 12) : '-');
      if (sig !== beatSig) { beatSig = sig; runTick(passed); send('beat', { passed, cur: cur ? txt(cur, 12) : '' }); }
      if (!fastOn) { fastOn = true; requestAnimationFrame(fast); }
    } else if (prepOn) {
      prepOn = false;
      beatSig = '';
      watchPrep(null);
      countInEnded();
      send('countin-end', {});
    }
  }
  // Count-in beats are timed by watching the dots change (exact to SRF's own update), not only every frame.
  function watchPrep(prep) {
    if (prepObs) { prepObs.disconnect(); prepObs = null; }
    prepEl = prep;
    if (!prep) return;
    try {
      prepObs = new MutationObserver(() => { if (!dead) checkPrep(); });
      prepObs.observe(prep, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch (e) { prepObs = null; }
  }
  function fast() {   // every frame while the count-in shows, so beat times are exact to ~16 ms
    if (dead) return;
    checkPrep();
    if (prepOn) requestAnimationFrame(fast); else fastOn = false;
  }
  function cursorShown(c) {   // abcjs's own examples "hide" the cursor by shrinking it to a point
    if (c.closest(DIALOGS) || !visible(c)) return false;
    const r = c.getBoundingClientRect();
    return r.height > 2 || r.width > 2;
  }
  function checkCursor() {
    let on = false;
    for (const c of document.querySelectorAll('.abcjs-cursor')) if (cursorShown(c)) { on = true; break; }
    if (on !== cursorOn) {
      cursorOn = on;
      if (on) runSinceResult = true;
      send(on ? 'cursor-on' : 'cursor-off', {});
    }
  }

  // ---------- look-ahead cover (미리 읽기 가리개) ----------
  // A practice aid, off by default. During a REC run a grey box covers each beat's notes, on both staves, when
  // that beat starts (lead 0), or 1 or 2 beats before it starts (lead 1, 2), so the eyes have to stay ahead of
  // the hands. Nothing is covered during the count-in, and the box goes away when the run ends, so SRF's score
  // dialog shows every note again. The box is our own element drawn inside SRF's score picture; SRF's
  // settings, grading and server requests are untouched.
  // Beat clock: SRF's count-in. At each count-in beat SRF marks one more dot as passed, and bar 1 starts one
  // beat after the last dot (this matched his playing in the 12/18-12/30 recordings). The beat length is a
  // straight-line fit through the count-in beats. Every move of SRF's cursor is logged with the clock's beat
  // number, so the clock can be checked against SRF afterwards.
  const COVER_KEY = 'sr4-cover';
  const LEADS = [null, 0, 1, 2];
  const SVGNS = 'http://www.w3.org/2000/svg';
  const COVER_FILL = '#e4e4e4';
  let coverLead = null, run = null, lastRun = null, loopOn = false;
  const leadText = v => v == null ? '가리개 끔' : v === 0 ? '가리개 0박' : `가리개 ${v}박 앞`;

  function loadCover() {
    try {
      chrome.storage.local.get(COVER_KEY).then(o => setLead(o ? o[COVER_KEY] : null, false), () => {});
      chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[COVER_KEY]) setLead(ch[COVER_KEY].newValue, false); });
    } catch (e) { /* the cover stays off */ }
  }
  function setLead(v, save) {
    v = LEADS.includes(v) ? v : null;
    if (save) { try { chrome.storage.local.set({ [COVER_KEY]: v }).catch(() => {}); } catch (e) { /* ignore */ } }
    if (v === coverLead) return;
    coverLead = v;
    updateChip();
    if (run && run.started) {
      run.changes.push([+((performance.now() - run.t0) / run.p).toFixed(2), v]);
      send('cover', { beats: v });
    }
  }

  // One REC run: from the count-in until SRF's score dialog (or Stop, a new sheet, a new count-in).
  function startRun(prep) {
    endRun('count-in');
    // How many count-in beats: SRF shows them as numbered dots ("1234" on the real page, 12/30).
    const list = prep.querySelector('.prep-beat-list');
    const digits = (txt(prep, 60).match(/\d/g) || []).length, kids = list ? list.children.length : 0;
    const dots = digits >= 2 && digits <= 12 ? digits : (kids >= 2 && kids <= 24 ? kids : 0);
    run = { host: mainHost(), dots, ticks: [], passed: 0, p: 0, t0: null, started: false,
            prepEnd: 0, setting: coverLead, used: null, changes: [], meter: [4, 4], bpb: 0, beatLen: 0, total: 0,
            geo: null, onsets: null, thr: null, drawn: false, cur: null, curOff: 0, moves: 0, skip: '' };
    if (!loopOn) { loopOn = true; requestAnimationFrame(runLoop); }
  }
  function runTick(passed) {
    const r = run;
    if (!r || passed === r.passed) return;
    if (passed < r.passed) { r.ticks = []; r.t0 = null; r.started = false; clearCover(r); }   // counting again
    r.passed = passed;
    if (passed < 1) return;   // the dots show a few seconds before the first count-in beat
    r.ticks.push([passed, performance.now()]);
    if (r.dots && passed >= r.dots) setClock(r);
  }
  function countInEnded() {
    if (!run) return;
    run.prepEnd = performance.now();
    if (run.t0 == null && run.ticks.length >= 2) setClock(run);   // the dots were not counted: take the last beat seen
  }
  function setClock(r) {
    const t = r.ticks, n = t.length;
    if (n < 2) { r.skip = 'count-in too short'; return; }
    const mi = t.reduce((a, x) => a + x[0], 0) / n, mt = t.reduce((a, x) => a + x[1], 0) / n;
    let sxy = 0, sxx = 0;
    for (const [i, x] of t) { sxy += (i - mi) * (x - mt); sxx += (i - mi) * (i - mi); }
    let p = sxy / sxx;
    const bpm = 60000 / p, whole = Math.round(bpm);
    if (Math.abs(bpm - whole) < 0.35) p = 60000 / whole;   // SRF tempos are whole beats per minute
    if (!(p > 150 && p < 4000)) { r.skip = 'odd count-in'; return; }
    r.p = p;
    r.t0 = mt - p * mi + p * (t[n - 1][0] + 1);
    r.skip = '';
    const [num, den] = r.meter = meterOf();
    const cands = den === 8 && num % 3 === 0 && num > 3 ? [num, num / 3] : [num];
    r.bpb = cands.find(c => c === r.dots) || cands.find(c => r.dots && r.dots % c === 0) || num;
    r.beatLen = num / den / r.bpb;
    r.total = (sheet && sheet.header && sheet.header.bars || 0) * r.bpb;
    r.geo = null; r.onsets = null; r.thr = null;
    send('clock', { beatSec: +(p / 1000).toFixed(4), bpm: +(60000 / p).toFixed(2), beatsPerBar: r.bpb, countInBeats: r.dots,
                    ticks: n, downbeat: Math.round(performance.timeOrigin + r.t0), cover: coverLead });
  }
  function meterOf() {
    const tries = [];
    if (sheet && sheet.abc) { const m = /^M:\s*(\S+)/m.exec(sheet.abc); if (m) tries.push(m[1]); }
    const l = sheet && sheet.extra && typeof sheet.extra.label === 'string' ? /(\d+) (\d+) time/i.exec(sheet.extra.label) : null;
    if (l) tries.push(l[1] + '/' + l[2]);
    if (sheet && sheet.header && sheet.header.time) tries.push(sheet.header.time);
    for (const x of tries) {
      if (x === 'C') return [4, 4];
      if (x === 'C|') return [2, 2];
      const k = /^(\d+)\/(\d+)$/.exec(x);
      if (k && +k[1] > 0 && +k[2] > 0) return [+k[1], +k[2]];
    }
    return [4, 4];
  }
  function runLoop() {
    if (dead || !run) { loopOn = false; return; }
    try { runFrame(run, performance.now()); } catch (e) { console.warn('[sr4] cover', e); }
    if (run && !dead) requestAnimationFrame(runLoop); else loopOn = false;
  }
  function runFrame(r, now) {
    watchCursor(r, now);
    if (r.t0 == null) {
      if (!prepOn && now - r.prepEnd > 3000) endRun(r.skip || 'no clock');
      return;
    }
    if (now < r.t0) { if (r.drawn) clearCover(r); return; }   // still counting in
    r.started = true;
    const b = (now - r.t0) / r.p;
    if (r.total && b > r.total + 1) { endRun('time'); return; }
    if (r.curOff && now - r.curOff > 1000) { endRun('cursor-off'); return; }   // SRF stopped (Stop button, or the end)
    if (coverLead == null) { if (r.drawn) clearCover(r); return; }
    if (!r.geo || !geoOk(r.geo)) { clearCover(r); r.geo = buildGeo(r); r.thr = null; if (!r.geo) return; }
    const thr = Math.floor(b) + 1 + coverLead;
    if (thr !== r.thr) { drawCover(r, thr); r.thr = thr; }
  }
  // Where each note and rest is, and on which beat it starts (counted from bar 1, beat 0).
  function buildGeo(r) {
    if (!r.host || !r.host.isConnected) r.host = mainHost();
    const host = r.host;
    if (!host) return null;
    const els = [];
    for (const g of host.querySelectorAll('g.abcjs-note,g.abcjs-rest')) {
      const svg = g.ownerSVGElement;
      if (!svg || g.closest(DIALOGS)) continue;
      const cls = g.getAttribute('class') || '';
      const mm = numCls(cls, 'mm'), d = durCls(cls);
      if (mm == null || d == null) continue;
      els.push({ g, svg, mm, d, v: numCls(cls, 'v') || 0, n: numCls(cls, 'n'), l: numCls(cls, 'l') || 0 });
    }
    if (!els.length) return null;
    // A note starts where its bar starts plus the lengths of the notes before it in that bar and voice. Kept from
    // the first reading, because SRF may erase finished bars later.
    if (!r.onsets) r.onsets = new Map();
    const groups = new Map();
    let maxMm = 0;
    els.forEach((e, i) => {
      if (e.n == null) e.n = i;
      maxMm = Math.max(maxMm, e.mm);
      const k = e.mm + ':' + e.v;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    });
    const barLen = r.meter[0] / r.meter[1];
    for (const list of groups.values()) {
      list.sort((a, b) => a.n - b.n);
      let at = 0;
      for (const e of list) {
        const key = `${e.mm}:${e.v}:${e.n}`;
        if (!r.onsets.has(key)) r.onsets.set(key, (e.mm * barLen + at) / r.beatLen);
        e.beat = r.onsets.get(key);
        at += e.d;
      }
    }
    r.total = Math.max(r.total, (maxMm + 1) * r.bpb);
    // Boxes are drawn in each picture's own units, so they scroll and scale with the score.
    const inv = new Map();
    const toSvg = (svg, rc) => {
      if (!inv.has(svg)) { const m = svg.getScreenCTM(); inv.set(svg, m ? m.inverse() : null); }
      const m = inv.get(svg);
      if (!m) return null;
      const a = new DOMPoint(rc.left, rc.top).matrixTransform(m), b = new DOMPoint(rc.right, rc.bottom).matrixTransform(m);
      return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
    };
    const bySvg = new Map();
    for (const e of els) {
      const rc = e.g.getBoundingClientRect();
      if (!(rc.width > 0 || rc.height > 0)) continue;   // erased
      const bx = toSvg(e.svg, rc);
      if (!bx) continue;
      [e.x1, e.y1, e.x2, e.y2] = bx;
      if (!bySvg.has(e.svg)) bySvg.set(e.svg, new Map());
      const ls = bySvg.get(e.svg);
      let L = ls.get(e.l);
      if (!L) { L = { svg: e.svg, els: [], x1: Infinity, y1: Infinity, y2: -Infinity, right: -Infinity, rect: null }; ls.set(e.l, L); }
      L.els.push(e);
      L.x1 = Math.min(L.x1, e.x1); L.y1 = Math.min(L.y1, e.y1); L.y2 = Math.max(L.y2, e.y2); L.right = Math.max(L.right, e.x2 + 4);
    }
    const lines = [];
    for (const [svg, ls] of bySvg) {
      for (const st of svg.querySelectorAll('g.abcjs-staff')) {   // five-line staves: the box covers both, end to end
        const L = ls.get(numCls(st.getAttribute('class') || '', 'l') || 0);
        const bx = L && toSvg(svg, st.getBoundingClientRect());
        if (bx) { L.y1 = Math.min(L.y1, bx[1]); L.y2 = Math.max(L.y2, bx[3]); L.right = Math.max(L.right, bx[2]); }
      }
      lines.push(...ls.values());
    }
    return lines.length ? { fp: fingerprint(host), lines, n: els.length } : null;   // not drawn yet: try again next frame
  }
  function geoOk(geo) {
    return geo.lines.every(L => L.svg.isConnected && (!L.rect || L.rect.isConnected) && L.els[0].g.isConnected);
  }
  function drawCover(r, thr) {
    let any = false;
    for (const L of r.geo.lines) {
      let cut = L.right, hid = false;
      for (const e of L.els) {
        if (e.beat < thr - 1e-6) hid = true;
        else cut = Math.min(cut, e.x1 - 1.5);   // the box ends just before the first note still to be seen
      }
      if (hid && cut > L.x1) { paint(L, L.x1 - 2, L.y1 - 3, cut, L.y2 + 3); any = true; }
      else if (L.rect) L.rect.setAttribute('width', '0');
    }
    r.drawn = any;
    if (any && r.used == null) r.used = coverLead;
  }
  function paint(L, x1, y1, x2, y2) {
    if (!L.rect || !L.rect.isConnected) {
      const svg = L.svg;
      let g = [...svg.children].find(c => c.classList && c.classList.contains('sr4-cover'));
      if (!g) {
        g = document.createElementNS(SVGNS, 'g');
        g.setAttribute('class', 'sr4-cover');
        g.setAttribute('pointer-events', 'none');
        g.setAttribute('stroke', 'none');   // abcjs's picture strokes everything by default
        // On top of the notes, but under SRF's cursor when the cursor comes after them.
        let c = svg.querySelector('.abcjs-cursor');
        while (c && c.parentNode !== svg) c = c.parentNode;
        const notes = svg.querySelectorAll('g.abcjs-note,g.abcjs-rest'), last = notes[notes.length - 1];
        svg.insertBefore(g, c && last && (last.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) ? c : null);
      }
      L.rect = document.createElementNS(SVGNS, 'rect');
      L.rect.setAttribute('fill', COVER_FILL);
      L.rect.setAttribute('rx', '3');
      g.appendChild(L.rect);
    }
    L.rect.setAttribute('x', x1.toFixed(1));
    L.rect.setAttribute('y', y1.toFixed(1));
    L.rect.setAttribute('width', Math.max(0, x2 - x1).toFixed(1));
    L.rect.setAttribute('height', Math.max(0, y2 - y1).toFixed(1));
  }
  function clearCover(r) {
    document.querySelectorAll('.sr4-cover').forEach(g => g.remove());
    if (r && r.geo) r.geo.lines.forEach(L => { L.rect = null; });
    if (r) { r.drawn = false; r.thr = null; }
  }
  // SRF's cursor, logged at every move with the clock's beat number (to check the clock against SRF later).
  function watchCursor(r, now) {
    let c = null;
    for (const x of document.querySelectorAll('.abcjs-cursor')) if (cursorShown(x)) { c = x; break; }
    if (!c) { if (r.cur && !r.curOff) r.curOff = now; return; }
    r.curOff = 0;
    const svg = c.ownerSVGElement || c.closest('svg');
    const base = (svg || r.host || document.body).getBoundingClientRect(), rc = c.getBoundingClientRect();
    const x = Math.round(rc.left - base.left), y = Math.round(rc.top - base.top);
    const line = svg && r.host ? [...r.host.querySelectorAll('svg')].indexOf(svg) : -1;
    if (r.cur && Math.abs(x - r.cur[0]) < 2 && Math.abs(y - r.cur[1]) < 2 && line === r.cur[2]) return;
    r.cur = [x, y, line];
    if (r.moves++ < 400) send('cursor-move', { x, y, svg: line, beat: r.t0 == null ? null : +((now - r.t0) / r.p).toFixed(3) });
  }
  function endRun(reason) {
    const r = run;
    if (!r) return;
    run = null;
    clearCover(r);
    r.end = reason;
    r.endBeat = r.t0 == null ? null : +((performance.now() - r.t0) / r.p).toFixed(2);
    r.endedAt = performance.now();
    lastRun = r;
    send('run-end', runSummary(r));
  }
  // What goes into the take's file: coverBeats = the lead that was used (null = nothing was covered).
  function runSummary(r) {
    return {
      coverBeats: r.used, setting: r.setting, changes: r.changes,
      clock: r.t0 == null ? null : { from: 'count-in', beatSec: +(r.p / 1000).toFixed(4), bpm: +(60000 / r.p).toFixed(2),
        downbeat: Math.round(performance.timeOrigin + r.t0), beatsPerBar: r.bpb, countInBeats: r.dots, ticks: r.ticks.length },
      totalBeats: r.total || null, endBeat: r.endBeat, end: r.end || null, skipped: r.skip || null
    };
  }
  function checkCoverGeo() {   // SRF redrew or erased part of the score: measure again
    if (run && run.geo && run.host && fingerprint(run.host) !== run.geo.fp) run.geo = null;
  }

  // ---------- SRF's score dialog ----------
  let dlgOn = false, dlgSent = false, dlgText = '';
  function findDialog() {
    for (const d of document.querySelectorAll('.assessment-score-dialog')) if (visible(d)) return d;
    for (const d of document.querySelectorAll('[role="dialog"],dialog')) {
      if (visible(d) && /Correct Notes|Wrong Notes|Missing Notes/i.test(d.textContent || '')) return d;
    }
    return null;
  }
  function checkDialog() {
    const dlg = findDialog();
    if (!dlg) {
      if (dlgOn) { dlgOn = false; send('result-closed', {}); }
      dlgSent = false;
      dlgText = '';
      return;
    }
    if (!dlgOn) { dlgOn = true; endRun('result'); send('result-open', {}); }
    if (dlgSent) return;
    const prep = dlg.querySelector('.preparing-results');
    if (prep && visible(prep)) return;   // SRF is still computing
    const text = txt(dlg, 3000);
    if (!dlg.querySelector('.assessment-score-item') && !/\d/.test(text)) return;
    if (text !== dlgText) { dlgText = text; return; }   // wait until the numbers stop changing
    dlgSent = true;
    const r = readResult(dlg, text);
    r.fresh = runSinceResult;
    runSinceResult = false;
    r.cover = lastRun && !lastRun.reported && performance.now() - lastRun.endedAt < 120000 ? runSummary(lastRun) : null;
    if (r.cover) lastRun.reported = true;
    send('result', r);
    if (!diagSent) setTimeout(() => { if (!diagSent) sendDiag(); }, 200);
  }
  function readResult(dlg, text) {
    const items = [...dlg.querySelectorAll('.assessment-score-item')].map(el => ({
      cls: [el.getAttribute('class') || ''].concat([...el.querySelectorAll('[class]')].map(x => x.getAttribute('class'))).join(' ').replace(/\s+/g, ' ').slice(0, 200),
      text: leafText(el, 120)
    }));
    const host = mainHost();
    const classes = new Set();
    dlg.querySelectorAll('[class]').forEach(e => String(e.getAttribute('class')).split(/\s+/).forEach(c => c && classes.add(c)));
    return {
      total: totalOf(dlg, text), parsed: Object.assign(parseText(leafText(dlg, 3000)), parseItems(items)), items, text,
      ok: !!dlg.querySelector('.score-ok'), bad: !!dlg.querySelector('.score-bad'),
      classes: [...classes].slice(0, 150),
      errors: host ? readErrors(host) : [], errorFormat: ERROR_FORMAT
    };
  }
  function totalOf(dlg, text) {
    const m = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(text);
    if (m) return +m[1];
    for (const el of dlg.querySelectorAll('[class*="score"]')) {
      if (el.closest('.assessment-score-item') || el.querySelector('.assessment-score-item')) continue;
      const k = /^\D{0,24}(\d{1,3})\D{0,6}$/.exec(txt(el, 40).replace(/\n/g, ' '));
      if (k) return +k[1];
    }
    return null;
  }
  function leafText(el, n) {   // every text piece separated by a space ("Correct Notes 40", not "Correct Notes40")
    const out = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) { const s = t.nodeValue.replace(/\s+/g, ' ').trim(); if (s) out.push(s); }
    return out.join(' ').slice(0, n);
  }
  function parseText(s) {   // fallback when the dialog has no score items: find "label number" or "number label"
    const o = {};
    const grab = (key, label) => {
      const m = new RegExp(label + '\\D{0,12}?(\\d+)', 'i').exec(s) || new RegExp('(\\d+)\\s*' + label, 'i').exec(s);
      if (m) o[key] = +m[1];
    };
    grab('correct', 'Correct Notes?');
    grab('wrong', 'Wrong Notes?');
    grab('missing', 'Missing Notes?');
    grab('earlyLate', 'early or late');
    grab('intonation', 'Intonation errors?');
    return o;
  }
  function parseItems(items) {
    const o = {};
    for (const x of items) {
      const m = /(\d+)/.exec(x.text);
      if (!m) continue;
      const n = +m[1];
      const s = (x.cls + ' ' + x.text).toLowerCase();
      if (/good-note|correct/.test(s)) o.correct = n;
      else if (/wrong-note|wrong/.test(s)) o.wrong = n;
      else if (/missing/.test(s)) o.missing = n;
      else if (/rhythm-error|early|late/.test(s)) o.earlyLate = n;
      else if (/intonation/.test(s)) o.intonation = n;
    }
    return o;
  }
  // Marks SRF puts on the staff after grading (✗ ∅ ↔ …), and the colour of every note head.
  // SRF marks each graded error with a button on the staff, labelled e.g. "error on measure 2, beat 1, wrong note",
  // "error on measure 4, beat 3, missing C5", "error on measure 1, beat 1, rhythm start-late". Noteheads keep their colour.
  function readErrors(host) {
    const out = [];
    for (const b of host.querySelectorAll('foreignObject button, button[aria-label^="error" i]')) {
      const l = labelOf(b);
      if (!/^error on/i.test(l)) continue;
      const fo = b.closest('foreignObject');
      const cls = (String(fo ? fo.getAttribute('class') || '' : '').match(/bp-grade-(\w+)/) || [])[1] || null;
      const di = b.getAttribute('data-index') == null ? null : +b.getAttribute('data-index');
      const m = l.match(/^error on measure (\d+), beat ([\d.]+), (.+)$/i);
      if (!m) { out.push([null, null, cls, l, di]); continue; }
      let kind = cls, detail = m[3], x;
      if ((x = detail.match(/^rhythm\s*(.*)$/i))) { kind = 'rhythm'; detail = x[1]; }
      else if ((x = detail.match(/^wrong note\s*(.*)$/i))) { kind = 'wrong'; detail = x[1]; }
      else if ((x = detail.match(/^missing\s*(.*)$/i))) { kind = 'missing'; detail = x[1]; }
      out.push([+m[1], +m[2], kind, detail, di]);
      if (out.length >= 800) break;
    }
    return out;
  }

  // ---------- clicks, keys, page changes ----------
  document.addEventListener('click', e => {
    const t = e.target && e.target.closest && e.target.closest('button,[role="button"],a,[role="menuitem"],[role="tab"],[role="switch"],label,input');
    if (!t || t.closest('#sr4-pill-host')) return;
    send('click', { label: labelOf(t), cls: String(t.getAttribute('class') || '').slice(0, 80) });
  }, true);
  document.addEventListener('keydown', e => {
    const a = document.activeElement;
    if (e.repeat || (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)))) return;
    send('key', { key: e.key, code: e.code });
  }, true);
  let lastPath = location.pathname;
  function checkRoute() {
    if (location.pathname !== lastPath) { lastPath = location.pathname; endRun('route'); send('route', { path: lastPath }); }
  }

  // ---------- MIDI backup ----------
  // If the recorder page can't open the keyboard itself, this tab passes key presses on to it. Only when
  // SRF's site already has MIDI permission (SRF uses MIDI for grading), so no prompt ever appears here.
  const fwd = { access: null, on: false, starting: false };
  function onFwdMidi(e) {
    const d = e.data;
    if (!d || d.length < 3) return;
    const st = d[0] & 0xf0;
    if (st !== 0x80 && st !== 0x90 && st !== 0xb0) return;
    const ts = e.timeStamp > 0 ? performance.timeOrigin + e.timeStamp : epoch();
    send('midi', { at: ts, bytes: [d[0], d[1], d[2]], device: (e.target && e.target.name) || '' });
  }
  function hookInputs(on) {
    if (!fwd.access) return;
    fwd.access.inputs.forEach(inp => { inp.removeEventListener('midimessage', onFwdMidi); if (on) inp.addEventListener('midimessage', onFwdMidi); });
  }
  async function midiForward(want) {
    if (want === fwd.on || fwd.starting) return;
    if (!want) { fwd.on = false; hookInputs(false); return; }
    if (!navigator.requestMIDIAccess || !navigator.permissions) return;
    fwd.starting = true;
    try {
      const p = await navigator.permissions.query({ name: 'midi' });
      if (p.state === 'granted') {
        if (!fwd.access) { fwd.access = await navigator.requestMIDIAccess({ sysex: false }); fwd.access.onstatechange = () => hookInputs(fwd.on); }
        fwd.on = true;
        hookInputs(true);
      }
    } catch (e) { /* stay off */ }
    fwd.starting = false;
  }

  // ---------- status pill ----------
  const pill = { host: null, dot: null, text: null, chip: null, hidden: false };
  function makePill() {
    const host = document.createElement('div');
    host.id = 'sr4-pill-host';
    host.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483646;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<style>'
      + '.p{font:12px/1.25 "Malgun Gothic","Apple SD Gothic Neo",system-ui,sans-serif;display:flex;align-items:center;gap:6px;padding:4px 6px 4px 9px;border-radius:999px;background:rgba(255,255,255,.93);color:#333;border:1px solid #d9d9d9;box-shadow:0 1px 3px rgba(0,0,0,.18);cursor:pointer;user-select:none;opacity:.8;max-width:360px}'
      + '.p:hover{opacity:1}.d{width:9px;height:9px;border-radius:50%;background:#999;flex:none}'
      + '.ok .d{background:#2b8a55}.rec .d{background:#cf3434;animation:b 1s infinite}.bad .d{background:#cf3434}.warn .d{background:#d99a1e}'
      + '.t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.x{color:#999;padding:0 4px;font-size:13px}.x:hover{color:#333}'
      + '.c{flex:none;white-space:nowrap;font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid #cfcfcf;background:#fff;color:#555}'
      + '.c:hover{border-color:#888}.c.on{background:#2f64d6;border-color:#2f64d6;color:#fff}'
      + '@keyframes b{50%{opacity:.25}}</style>'
      + '<div class="p" title="초견 녹음기: 눌러서 녹음기 열기"><span class="d"></span><span class="t">녹음기 확인 중</span>'
      + '<span class="c" title="미리 읽기 가리개. 누를 때마다 끔 → 0박 → 1박 앞 → 2박 앞. 0박: 박이 시작될 때 그 박의 음표를 가려요. REC로 칠 때만 가려요.">가리개 끔</span>'
      + '<span class="x" title="이 페이지에서 숨기기">×</span></div>';
    const box = root.querySelector('.p');
    box.addEventListener('click', e => {
      e.stopPropagation();
      if (e.target.classList.contains('x')) { pill.hidden = true; host.remove(); return; }
      if (e.target.classList.contains('c')) { setLead(LEADS[(LEADS.indexOf(coverLead) + 1) % LEADS.length], true); return; }
      send('open-recorder', {});
    });
    pill.host = host; pill.box = box; pill.text = root.querySelector('.t'); pill.chip = root.querySelector('.c');
    updateChip();
    (document.body || document.documentElement).appendChild(host);
  }
  function updateChip() {
    if (!pill.chip) return;
    pill.chip.textContent = leadText(coverLead);
    pill.chip.className = 'c' + (coverLead == null ? '' : ' on');
  }
  const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  function updatePill(st) {
    if (pill.hidden) return;
    if (!pill.host || !pill.host.isConnected) makePill();
    let cls, t;
    if (!st) { cls = 'bad'; t = '녹음기 꺼짐 · 눌러서 열기'; }
    else if (st.take && st.take.on) { cls = 'rec'; t = `녹음 중 ${fmt(st.take.secs)} · 음 ${st.take.notes}개`; }
    else if (st.midi !== 'ok' && st.midi !== 'fwd') { cls = 'warn'; t = '건반 연결 안 됨 · 녹음기에서 연결'; }
    else if (st.folder === 'pending') { cls = 'warn'; t = '저장 폴더 다시 허용 필요'; }
    else if (st.flash) { cls = 'ok'; t = st.flash; }
    else { cls = 'ok'; t = '녹음 준비됨' + (sheet ? ` · 악보 ${sheet.seq}` + (sheet.abc ? '' : ' (악보 글자 못 읽음)') : ''); }
    pill.box.className = 'p ' + cls;
    pill.text.textContent = t;
  }
  async function ping() {
    const devices = fwd.on && fwd.access ? [...fwd.access.inputs.values()].map(i => i.name) : [];
    const r = await send('ping', { sheet: sheet ? sheet.id : null, fwd: fwd.on, devices });
    if (dead) return;
    const ok = !!(r && r.ok);
    midiForward(ok && !!r.wantMidi);
    updatePill(ok ? r : null);
    if (ok && r.needSheet && sheet) send('sheet', sheetMsg(sheet));
    if (ok && !diagSent && !sheet && performance.now() > 15000) sendDiag();   // a page with no score
  }

  // ---------- one structure report per page, for checking the recorder against SRF ----------
  let diagSent = false, diagTimer = 0;
  function sendDiag() {
    if (dead) return;
    diagSent = true;
    const q = s => document.querySelectorAll(s).length;
    const labels = new Set();
    for (const b of document.querySelectorAll('button,[role="button"]')) { const l = labelOf(b); if (l) labels.add(l); if (labels.size >= 80) break; }
    send('diag', {
      version: VERSION, path: location.pathname, viewport: [innerWidth, innerHeight], ua: navigator.userAgent,
      counts: {
        renderAbc: q('.render-abc'), svg: q('.render-abc svg'), notes: q('g.abcjs-note'), rests: q('g.abcjs-rest'),
        cursor: q('.abcjs-cursor'), prepBeats: q('.prep-beats'), scoreDialog: q('.assessment-score-dialog'),
        scoreItems: q('.assessment-score-item'), vueApps: q('[data-v-app]'), dialogs: q('[role="dialog"],dialog')
      },
      sheet: sheet ? { id: sheet.id, seq: sheet.seq, header: sheet.header, abcFound: !!sheet.abc, abcFrom: sheet.abcFrom } : null,
      vue: vueInfo, buttons: [...labels]
    });
  }

  // ---------- run ----------
  function tickAll() {
    if (dead) return;
    try { checkPrep(); checkCursor(); checkSheet(); checkDialog(); checkRoute(); checkCoverGeo(); } catch (e) { console.warn('[sr4]', e); }
  }
  timers.push(setInterval(tickAll, 250));
  timers.push(setInterval(ping, 2000));
  loadCover();
  tickAll();
  ping();
})();
