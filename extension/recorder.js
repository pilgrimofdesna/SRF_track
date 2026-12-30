// Recorder page of the sr-4 extension: records MIDI from the keyboard into takes and saves, per take,
// piano_YYYYMMDD_HHMMSS.mid and, when SRF is open, piano_YYYYMMDD_HHMMSS-srf.json (the exercise's ABC
// text, the notes read from SRF's drawn score, SRF's grading, whether the look-ahead cover was on, and
// what happened on the SRF page).
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const TEST = location.hash === '#test';
  const VERSION = chrome.runtime.getManifest().version;
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }
  };
  const settings = Object.assign({ silence: 4, maxWait: 20, goalMin: 10 }, LS.get('sr4-settings', {}));
  const SRF_FRESH_MS = 6000;     // the SRF tab pings every 2 s; older than this = not open
  const EVENT_PAD_MS = 20000;    // SRF events this long before/after a take go into its file
  const S = {
    access: null, input: null, midiMsg: '', midiState: 'off',
    dir: null, dirPending: null, folderMsg: '', counter: { day: '', n: 0 }, scanned: { day: '', n: 0 },
    take: null, lastTakeEnd: 0, list: [], flash: '', flashUntil: 0,
    srf: { seen: 0, tab: null, path: '', sheet: null, sheets: new Map(), sheetCount: 0, attempts: new Map(),
           events: [], notesSinceResult: 0, lastResultAt: 0, lastResultText: '', diags: new Map(), fwd: false, fwdDevices: [], cursorOn: 0 }
  };

  const pad2 = n => String(n).padStart(2, '0');
  const ymd = d => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  const hms = d => `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const isoLocal = d => {
    d = d instanceof Date ? d : new Date(d);
    const off = -d.getTimezoneOffset(), a = Math.abs(off);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}${off >= 0 ? '+' : '-'}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
  };
  const toEpoch = t => performance.timeOrigin + t;   // performance.now()-based time -> ms since 1970
  const fmtDur = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${pad2(s % 60)}`; };
  const fmtClock = d => d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const srfLive = () => Date.now() - S.srf.seen < SRF_FRESH_MS;

  // ---- day stats (kept in this browser) ----
  const dayKey = day => 'sr4-day-' + day;
  const dayStats = day => LS.get(dayKey(day || ymd(new Date())), { seconds: 0, takes: 0, graded: 0 });
  function addDay(day, sec, graded) { const d = dayStats(day); d.seconds += sec; d.takes += 1; d.graded = (d.graded || 0) + (graded ? 1 : 0); LS.set(dayKey(day), d); }
  function addGraded(day) { const d = dayStats(day); d.graded = (d.graded || 0) + 1; LS.set(dayKey(day), d); }
  function nextNumber(day) {
    if (S.counter.day !== day) S.counter = { day, n: Math.max(S.scanned.day === day ? S.scanned.n : 0, dayStats(day).takes) };
    S.counter.n += 1;
    return S.counter.n;
  }

  // ---- ticker: a worker keeps time even when this tab is in the background ----
  function startTicker() {
    try { const w = new Worker('ticker.js'); w.onmessage = tick; return; } catch (e) { /* fall back */ }
    setInterval(tick, 250);
  }
  function tick() {
    const now = performance.now();
    const tk = S.take;
    if (tk) {
      const quiet = now - tk.lastEvent;
      const running = S.srf.cursorOn && srfLive() && now - S.srf.cursorOn < 600000;   // a REC run is going on SRF
      if (tk.endPending && tk.held.size === 0 && quiet > 300) endTake(tk.endPending);
      else if (running) { /* a pause inside a REC run: SRF's result ends the take */ }
      else if (tk.held.size === 0 && quiet > (srfLive() ? settings.maxWait : settings.silence) * 1000) endTake('silence');
      else if (quiet > Math.max(30, settings.maxWait + 10) * 1000) endTake('timeout');   // a lost note-off
    }
    renderLive();
  }

  // ---- MIDI ----
  async function connectMidi() {
    if (!navigator.requestMIDIAccess) { S.midiState = 'bad'; S.midiMsg = '이 브라우저는 MIDI를 못 써요. 크롬으로 열어 주세요.'; render(); return; }
    try {
      S.access = await navigator.requestMIDIAccess({ sysex: false });
    } catch (e) {
      S.midiState = 'bad'; S.midiMsg = 'MIDI가 차단됐어요. 주소창 왼쪽 아이콘에서 MIDI를 허용해 주세요.'; render(); return;
    }
    S.access.onstatechange = refreshInputs;
    refreshInputs();
  }
  function refreshInputs() {
    const ins = [...S.access.inputs.values()];
    const sel = $('midiSelect');
    sel.innerHTML = '';
    ins.forEach(i => { const o = document.createElement('option'); o.value = i.id; o.textContent = i.name; sel.appendChild(o); });
    sel.hidden = ins.length < 2;
    if (!ins.length) { useInput(null); S.midiState = 'warn'; S.midiMsg = '건반이 안 보여요. USB 케이블과 전원을 확인해 주세요.'; render(); return; }
    let pick = S.input && ins.find(i => i.id === S.input.id);
    const saved = LS.get('sr4-input', null);
    if (!pick && saved) pick = ins.find(i => i.name === saved);
    if (!pick) pick = ins.find(i => /digital ?piano|p-?45|yamaha/i.test(i.name)) || ins[0];
    sel.value = pick.id;
    useInput(pick);
  }
  function useInput(inp) {
    if (S.input && S.input !== inp) S.input.onmidimessage = null;
    S.input = inp;
    if (inp) { inp.onmidimessage = onMidi; LS.set('sr4-input', inp.name); S.midiState = 'ok'; S.midiMsg = inp.name; }
    render();
  }
  function onMidi(e) {
    const d = e.data;
    if (!d || d.length < 3) return;           // ignores active sensing, clock, etc.
    const st = d[0] & 0xf0;
    if (st !== 0x80 && st !== 0x90 && st !== 0xb0) return;
    const now = performance.now();
    let t = e.timeStamp;
    if (!(t > now - 10000 && t <= now + 50)) t = now;
    const isOn = st === 0x90 && d[2] > 0;
    if (S.take && isOn && S.take.endPending) endTake(S.take.endPending);   // the next run started with a key still down
    if (!S.take) { if (!isOn) return; startTake(t); }
    const tk = S.take;
    tk.events.push([t - tk.t0, d[0], d[1], d[2]]);
    if (t > tk.lastEvent) tk.lastEvent = t;
    if (isOn) { tk.held.add(d[1]); tk.notes++; S.srf.notesSinceResult++; }
    else if (st === 0x80 || st === 0x90) tk.held.delete(d[1]);
  }

  // ---- takes ----
  function startTake(t) {
    const e0 = toEpoch(t);
    const gap = S.lastTakeEnd ? (t - S.lastTakeEnd) / 1000 : Infinity;
    S.take = { t0: t, e0, startedAt: new Date(e0), events: [], held: new Set(), lastEvent: t, notes: 0, gap,
               sheet: srfLive() ? S.srf.sheet : null, result: null, endPending: '', endReason: '' };
    render();
  }
  async function endTake(reason) {
    const tk = S.take;
    if (!tk) return;
    S.take = null;
    tk.endReason = reason || 'silence';
    if (tk.notes < 4 && !tk.result) { flash('짧은 소리라 녹음하지 않았어요'); return; }
    const dur = (tk.lastEvent - tk.t0) / 1000;
    S.lastTakeEnd = tk.lastEvent;
    const day = ymd(tk.startedAt);
    const n = nextNumber(day);
    const base = `piano_${day}_${hms(tk.startedAt)}`;   // named by start time, so takes never collide
    addDay(day, dur + (tk.gap < 90 ? tk.gap : 0), !!tk.result);
    const item = { n, base, startedAt: tk.startedAt, startEpoch: tk.e0, endEpoch: toEpoch(tk.lastEvent), dur, notes: tk.notes,
                   gap: tk.gap, endReason: tk.endReason, device: deviceName(), sheet: tk.sheet, result: tk.result, run: tk.run || null,
                   files: [], problems: [], json: null };
    S.list.unshift(item);
    flash(`t${pad2(n)} 저장했어요` + (item.result && item.result.total != null ? ` · ${item.result.total}%` : ''));
    const tag = item.sheet ? `${item.sheet.id}#${item.result ? item.result.attempt : '-'}` : '-';
    const cb = coverOf(item);
    const meta = `start=${isoLocal(tk.startedAt)}; device=${item.device}; end=${tk.endReason}; silence=${settings.silence}s; wait=${settings.maxWait}s; recorder=sr-4; srf=${tag}; cover=${cb == null ? 'off' : cb}`;
    await saveFile(base + '.mid', buildMidi(tk.events, base, meta), item);
    if (item.sheet || item.result) await writeJson(item);
    await maybeSaveSvg(item);
    render();
  }
  function flash(msg) { S.flash = msg; S.flashUntil = performance.now() + 4000; render(); }

  // ---- what came from the SRF tab ----
  function logEvent(msg, type, data) {
    S.srf.events.push({ t: msg.at, type: type || msg.type, data: data === undefined ? smallData(msg.data) : data });
    if (S.srf.events.length > 5000) S.srf.events.splice(0, 1000);
  }
  function smallData(d) {
    if (!d) return undefined;
    const o = {};
    for (const [k, v] of Object.entries(d)) if (v != null && (typeof v !== 'string' || v.length <= 200) && typeof v !== 'object') o[k] = v;
    return Object.keys(o).length ? o : undefined;
  }
  // Keyboard notes passed on by the SRF tab (backup when this page has no keyboard connection of its own).
  function onFwdMidi(msg) {
    const d = msg.data || {};
    if (S.input || !Array.isArray(d.bytes)) return;
    onMidi({ data: Uint8Array.from(d.bytes), timeStamp: d.at - performance.timeOrigin });
  }
  const fwdLive = () => !S.input && S.srf.fwd && srfLive();
  const deviceName = () => S.input ? S.input.name : (fwdLive() ? 'SRF tab: ' + S.srf.fwdDevices.join(', ') : '?');
  function handleSrf(msg, sender) {
    S.srf.seen = Date.now();
    S.srf.tab = sender && sender.tab ? sender.tab.id : null;
    S.srf.path = msg.page ? msg.page.path : '';
    switch (msg.type) {
      case 'ping':
        S.srf.fwd = !!(msg.data && msg.data.fwd);
        S.srf.fwdDevices = (msg.data && msg.data.devices) || [];
        return;
      case 'midi': onFwdMidi(msg); return;
      case 'sheet': onSheet(msg); break;
      case 'countin':
        logEvent(msg);
        if (S.take && !S.take.endPending) S.take.endPending = 'rec';   // warm-up before REC is its own take
        break;
      case 'cursor-on': S.srf.cursorOn = performance.now(); logEvent(msg); break;
      case 'cursor-off': S.srf.cursorOn = 0; logEvent(msg); break;
      case 'result': S.srf.cursorOn = 0; onResult(msg); break;
      case 'run-end': onRunEnd(msg); break;
      case 'diag': saveDiag(msg); break;
      default: logEvent(msg);
    }
    render();
  }
  function onSheet(msg) {
    const d = msg.data || {};
    if (!d.id) return;
    let sh = S.srf.sheets.get(d.id);
    if (!sh) { sh = { id: d.id, seq: ++S.srf.sheetCount, firstSeen: msg.at, svgSaved: false }; S.srf.sheets.set(d.id, sh); }
    Object.assign(sh, {
      abc: d.abc || sh.abc || '', abcFrom: d.abc ? d.abcFrom : (sh.abcFrom || ''), extra: d.extra || sh.extra || {},
      header: d.header || sh.header || {}, notes: d.notes || sh.notes || [], noteFormat: d.noteFormat || sh.noteFormat,
      svg: d.svg || sh.svg || ''
    });
    const isNew = !S.srf.sheet || S.srf.sheet.id !== d.id;
    S.srf.sheet = sh;
    if (isNew) {
      logEvent(msg, 'sheet', { id: sh.id, seq: sh.seq });
      const tk = S.take;
      if (tk && (!tk.sheet || tk.sheet.id !== sh.id) && !tk.endPending) tk.endPending = 'sheet';
    }
  }
  // A REC run ended on SRF: its beat clock and look-ahead cover go with the take that was playing.
  function onRunEnd(msg) {
    const d = msg.data || {};
    logEvent(msg, 'run-end', smallData({ end: d.end, coverBeats: d.coverBeats, endBeat: d.endBeat }));
    if (S.take && S.take.e0 <= msg.at) S.take.run = d;
  }
  function onResult(msg) {
    const d = msg.data || {};
    const at = msg.at;
    const again = d.text && d.text === S.srf.lastResultText && at - S.srf.lastResultAt < 15000;
    const fresh = (d.fresh || S.srf.notesSinceResult > 0) && !again;
    logEvent(msg, 'result', { total: d.total, fresh });
    if (!fresh) return;   // the same dialog opened again, nothing new was played
    S.srf.lastResultText = d.text || '';
    S.srf.lastResultAt = at;
    S.srf.notesSinceResult = 0;
    const sh = S.srf.sheet;
    const sid = sh ? sh.id : '?';
    const attempt = (S.srf.attempts.get(sid) || 0) + 1;
    S.srf.attempts.set(sid, attempt);
    const res = Object.assign({}, d, { at, attempt });
    const tk = S.take;
    if (tk) {
      tk.result = res;
      if (!tk.sheet) tk.sheet = sh;
      tk.endPending = 'result';
      return;
    }
    // The take already ended (long pause before SRF finished): the result belongs to the last take of this sheet.
    const it = S.list.find(x => x.sheet && x.sheet.id === sid && !x.result && at - x.endEpoch < 120000);
    if (it) {
      it.result = res;
      addGraded(ymd(it.startedAt));
      writeJson(it).then(renderList);
      return;
    }
    saveResultOnly(res, sh);   // REC run with nothing played
  }
  async function saveResultOnly(res, sh) {
    const at = new Date(res.at);
    const day = ymd(at);
    const item = { n: null, base: `piano_${day}_${hms(at)}`, startedAt: at, startEpoch: res.at, endEpoch: res.at, dur: 0, notes: 0, gap: Infinity,
                   endReason: 'result-only', device: deviceName(), sheet: sh, result: res, run: null, files: [], problems: [], json: null };
    S.list.unshift(item);
    addGraded(day);
    await writeJson(item);
    render();
  }
  function eventsFor(item) {
    const from = item.startEpoch - EVENT_PAD_MS, to = item.endEpoch + EVENT_PAD_MS;
    return S.srf.events.filter(e => e.t >= from && e.t <= to).map(e => {
      const row = [+((e.t - item.startEpoch) / 1000).toFixed(3), e.type];
      if (e.data !== undefined) row.push(e.data);
      return row;
    });
  }
  function takeJson(item) {
    const sh = item.sheet, r = item.result;
    return {
      recorder: 'sr-4', version: VERSION,
      midi: item.notes ? item.base + '.mid' : null,
      take: { start: isoLocal(item.startedAt), startEpochMs: Math.round(item.startEpoch), durSec: +item.dur.toFixed(3), notes: item.notes,
              endReason: item.endReason, device: item.device, gapSec: isFinite(item.gap) ? +item.gap.toFixed(1) : null },
      graded: !!r, attempt: r ? r.attempt : null,
      coverBeats: coverOf(item), cover: coverJson(item),
      sheet: sh ? { id: sh.id, seq: sh.seq, firstSeen: isoLocal(sh.firstSeen), header: sh.header, settings: srfSettings(sh.extra),
                    abc: sh.abc || null, abcFrom: sh.abcFrom || null,
                    props: sh.extra, noteFormat: sh.noteFormat, notes: sh.notes } : null,
      result: r ? { at: isoLocal(r.at), atSec: +((r.at - item.startEpoch) / 1000).toFixed(3), total: r.total, counts: r.parsed, items: r.items,
                    text: r.text, ok: r.ok, bad: r.bad, dialogClasses: r.classes,
                    errorFormat: r.errorFormat, errors: r.errors } : null,
      events: eventsFor(item)
    };
  }
  // Look-ahead cover: coverBeats = how many beats ahead notes were covered (0 = each beat when it starts);
  // null = nothing was covered in this take. cover = the REC run's details (setting, changes, beat clock).
  function runOf(item) { return (item.result && item.result.cover) || item.run || null; }
  function coverOf(item) { const c = runOf(item); return c && c.coverBeats != null ? c.coverBeats : null; }
  function coverJson(item) {
    const c = runOf(item);
    if (!c) return null;
    const o = JSON.parse(JSON.stringify(c));
    if (o.clock && o.clock.downbeat) o.clock.downbeatSec = +((o.clock.downbeat - item.startEpoch) / 1000).toFixed(3);
    return o;
  }
  const coverText = v => v === 0 ? '가리개 0박' : `가리개 ${v}박 앞`;
  // SRF describes the exercise in the score component's label, e.g. "Sight Reading Exercise for Piano , Sight Reading
  // Factory 4 level, 4 4 time, key of F, 8 measures at 60 beats per minute". The ABC itself has no tempo.
  function srfSettings(extra) {
    const l = extra && typeof extra.label === 'string' ? extra.label : '';
    if (!l) return null;
    const g = re => { const m = l.match(re); return m ? m[1] : null; };
    const num = re => { const v = g(re); return v == null ? null : +v; };
    const t = g(/(\d+ \d+) time/i);
    return { level: num(/(\d+) level/i), time: t ? t.replace(' ', '/') : null, key: g(/key of ([^,]+)/i),
             measures: num(/(\d+) measures/i), bpm: num(/at (\d+(?:\.\d+)?) beats per minute/i) };
  }
  async function writeJson(item) {
    const blob = new Blob([JSON.stringify(takeJson(item), null, 1)], { type: 'application/json' });
    if (item.json && item.json.handle) {
      try { const w = await item.json.handle.createWritable(); await w.write(blob); await w.close(); return; }
      catch (e) { console.warn(e); }
    }
    item.json = await saveFile(item.base + '-srf.json', blob, item);
  }
  async function maybeSaveSvg(item) {
    const sh = item.sheet;
    if (!sh || sh.abc || !sh.svg || sh.svgSaved) return;
    sh.svgSaved = true;   // the ABC text wasn't found: keep the drawn score once per exercise
    await saveFile(item.base + '-score.svg', new Blob([sh.svg], { type: 'image/svg+xml' }), item);
    item.problems.push('악보 원본(ABC)을 못 읽어서 그림(SVG)으로 저장함');
  }
  async function saveDiag(msg) {
    const pid = msg.page ? msg.page.id : '?';
    if (S.srf.diags.has(pid)) return;   // one file per page, never rewritten (a rewrite in a Drive folder made "(1)" copies)
    const at = new Date(msg.at);
    const rec = { name: `srf-diag_${ymd(at)}_${hms(at)}.json` };
    S.srf.diags.set(pid, rec);
    const body = { recorder: 'sr-4', version: VERSION, at: isoLocal(msg.at), page: msg.page, srf: msg.data,
                   recorderState: { midi: S.input ? S.input.name : S.midiState, folder: S.dir ? S.dir.name : (S.dirPending ? 'pending' : 'none'), sheets: S.srf.sheetCount } };
    const blob = new Blob([JSON.stringify(body, null, 1)], { type: 'application/json' });
    await saveFile(rec.name, blob, null);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.sr4 || msg.type === 'open-recorder') return false;
    try { handleSrf(msg, sender); } catch (e) { console.warn('[sr4]', e); }
    if (msg.type === 'ping') sendResponse(statusFor(msg)); else sendResponse({ ok: true });
    return false;
  });
  function statusFor(msg) {
    const tk = S.take, want = msg.data && msg.data.sheet;
    return {
      ok: true, version: VERSION,
      midi: S.input ? 'ok' : (fwdLive() ? 'fwd' : (S.midiState === 'bad' ? 'bad' : 'off')),
      wantMidi: !S.input,
      folder: S.dir ? 'ok' : (S.dirPending ? 'pending' : 'none'),
      take: tk ? { on: true, secs: (performance.now() - tk.t0) / 1000, notes: tk.notes } : { on: false },
      flash: S.flash && performance.now() < S.flashUntil ? S.flash : '',
      needSheet: !!(want && (!S.srf.sheet || S.srf.sheet.id !== want))
    };
  }

  // ---- Standard MIDI File (format 0, 480 ticks per beat at 120 bpm: 1 ms = 0.96 tick) ----
  function vlq(n) { const out = [n & 0x7f]; while ((n >>>= 7) > 0) out.unshift((n & 0x7f) | 0x80); return out; }
  function buildMidi(events, name, text) {
    const trk = [];
    const metaText = (type, str) => { const b = new TextEncoder().encode(str); trk.push(0, 0xff, type, ...vlq(b.length)); b.forEach(x => trk.push(x)); };
    metaText(0x03, name);
    metaText(0x01, text);
    trk.push(0, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20);        // tempo 500000 us per beat
    trk.push(0, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08);  // 4/4 (placeholder)
    let last = 0;
    for (const [ms, s, a, b] of events) {
      const tickAt = Math.max(last, Math.round(ms * 0.96));
      trk.push(...vlq(tickAt - last), s, a, b);
      last = tickAt;
    }
    trk.push(0, 0xff, 0x2f, 0x00);
    const len = trk.length;
    const head = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0, 0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255];
    return new Blob([new Uint8Array(head), new Uint8Array(trk)], { type: 'audio/midi' });
  }

  // ---- folder ----
  function idb() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('sr-recorder', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function idbGet(k) { const db = await idb(); return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
  async function idbSet(k, v) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
  async function pickFolder() {
    if (!window.showDirectoryPicker) { S.folderMsg = '폴더를 고를 수 없는 브라우저라 다운로드 폴더에 저장해요'; render(); return; }
    try {
      const h = await window.showDirectoryPicker({ id: 'sr-recorder', mode: 'readwrite' });
      await setDir(h);
      idbSet('dir', h).catch(() => {});
    } catch (e) {
      if (e && e.name !== 'AbortError') { S.folderMsg = '폴더를 못 열었어요: ' + e.name; render(); }
    }
  }
  async function setDir(h) { S.dir = h; S.dirPending = null; S.folderMsg = ''; await scanFolder(); render(); }
  async function restoreFolder() {
    let h = null;
    try { h = await idbGet('dir'); } catch (e) { return; }
    if (!h) return;
    let p = 'granted';
    try { if (h.queryPermission) p = await h.queryPermission({ mode: 'readwrite' }); } catch (e) { p = 'prompt'; }
    if (p === 'granted') await setDir(h); else { S.dirPending = h; render(); }
  }
  async function regrant() {
    const h = S.dirPending;
    try { if ((await h.requestPermission({ mode: 'readwrite' })) === 'granted') await setDir(h); } catch (e) { /* keep pending */ }
    render();
  }
  async function scanFolder() {   // today's takes already in the folder (e.g. from the old recorder) count toward t-numbers
    const day = ymd(new Date());
    let n = 0;
    try { for await (const name of S.dir.keys()) if (name.startsWith(`piano_${day}_`) && name.endsWith('.mid')) n++; } catch (e) { /* ignore */ }
    S.scanned = { day, n };
    if (S.counter.day === day) S.counter.n = Math.max(S.counter.n, n);
  }
  async function exists(name) { try { await S.dir.getFileHandle(name); return true; } catch (e) { return false; } }
  // Saves a new file (never overwrites: adds _2, _3 …). Returns { name, handle }.
  async function saveFile(name, blob, item) {
    if (S.dir) {
      try {
        let real = name;
        for (let i = 2; await exists(real); i++) real = name.replace(/(\.[^.]+)$/, `_${i}$1`);
        const fh = await S.dir.getFileHandle(real, { create: true });
        const w = await fh.createWritable();
        await w.write(blob);
        await w.close();
        if (item) { item.files.push(real); renderList(); }
        return { name: real, handle: fh };
      } catch (e) {
        console.warn(e);
        if (item) item.problems.push('폴더에 못 써서 다운로드로 저장함');
      }
    }
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (item) { item.files.push(name + ' (다운로드)'); renderList(); }
    return { name, handle: null };
  }

  // ---- rendering ----
  function setDot(id, state) { $(id).className = 'dot' + (state && state !== 'off' ? ' ' + state : ''); }
  function practiceNow() {
    let sec = dayStats().seconds;
    const tk = S.take;
    if (tk) sec += (performance.now() - tk.t0) / 1000 + (tk.gap < 90 ? tk.gap : 0);
    return sec;
  }
  function resultLine(r) {
    if (!r) return '';
    const c = r.parsed || {};
    const parts = [];
    if (c.correct != null) parts.push(`맞음 ${c.correct}`);
    if (c.wrong != null) parts.push(`틀림 ${c.wrong}`);
    if (c.missing != null) parts.push(`빠짐 ${c.missing}`);
    if (c.earlyLate != null) parts.push(`박자 ${c.earlyLate}`);
    return `<span class="score">${r.total != null ? esc(r.total) + '%' : '채점됨'}</span>` + (parts.length ? ` <span class="sub">(${esc(parts.join(' · '))})</span>` : '');
  }
  function sheetLabel(sh) {
    if (!sh) return '';
    const h = sh.header || {};
    return `악보 ${sh.seq}` + (h.time ? ` · ${h.time}` : '') + (h.bars ? ` · ${h.bars}마디` : '');
  }
  function renderBanner() {
    const b = $('banner');
    let cls, text, sub = '';
    const now = performance.now();
    if (S.take) {
      cls = 'rec';
      text = `녹음 중 ${fmtDur((now - S.take.t0) / 1000)}`;
      sub = `음 ${S.take.notes}개 · ` + (srfLive() ? '채점 창이 뜨거나 다음 문제로 넘어가면 저장' : `${settings.silence}초 쉬면 저장`);
    } else if (S.flash && now < S.flashUntil) { cls = 'saved'; text = S.flash; }
    else if (!S.input && !fwdLive()) { cls = 'setup'; text = '건반을 먼저 연결해 주세요'; }
    else { cls = 'ready'; text = '준비됐어요. 치면 녹음이 시작돼요'; if (!srfLive()) sub = 'SRF를 열면 악보와 채점 결과도 같이 남아요'; }
    b.className = 'banner ' + cls;
    $('bannerText').textContent = text;
    $('bannerSub').textContent = sub;
  }
  function renderSrf() {
    const live = srfLive(), sh = S.srf.sheet;
    setDot('dotSrf', live ? (sh && !sh.abc ? 'warn' : 'ok') : 'off');
    let v;
    if (!live) v = 'SRF 탭이 안 보여요. SRF 연습 페이지를 열면 자동으로 연결돼요';
    else if (!sh) v = '연결됨 · 악보를 기다리는 중';
    else v = `연결됨 · ${sheetLabel(sh)}` + (sh.abc ? '' : ' · 악보 원본을 못 읽어 그림으로 저장') + (S.srf.attempts.get(sh.id) ? ` · 채점 ${S.srf.attempts.get(sh.id)}회` : '');
    $('valSrf').textContent = v;
  }
  function renderMidi() {
    if (!S.input && fwdLive()) {
      setDot('dotMidi', 'ok');
      $('valMidi').textContent = 'SRF 탭을 거쳐 받는 중' + (S.srf.fwdDevices.length ? ': ' + S.srf.fwdDevices.join(', ') : '');
    } else {
      setDot('dotMidi', S.midiState);
      $('valMidi').textContent = S.midiMsg || '연결 안 됨';
    }
  }
  function renderLive() {
    renderBanner();
    renderSrf();
    renderMidi();
    const ds = dayStats(), sec = practiceNow(), goal = settings.goalMin * 60;
    $('practice').textContent = fmtDur(sec);
    $('goal').textContent = '/ ' + fmtDur(goal);
    $('barFill').style.width = Math.min(100, sec / goal * 100) + '%';
    $('bar').classList.toggle('done', sec >= goal);
    $('takeCount').textContent = ds.takes;
    $('gradedCount').textContent = ds.graded || 0;
    $('today').textContent = new Date().toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
  }
  function renderList() {
    const ol = $('takeList');
    $('takeEmpty').hidden = S.list.length > 0;
    ol.innerHTML = S.list.map(it => {
      const head = it.n != null
        ? `<span class="n">t${pad2(it.n)}</span><span class="sub">${esc(fmtClock(it.startedAt))} · ${fmtDur(it.dur)} · 음 ${it.notes}개</span>`
        : `<span class="n">채점만</span><span class="sub">${esc(fmtClock(it.startedAt))} · 친 음 없음</span>`;
      const cb = coverOf(it);
      const srf = it.sheet ? `<div class="sub">${esc(sheetLabel(it.sheet))}${it.result ? ` · 채점 ${it.result.attempt}번째` : ''}${cb != null ? ' · ' + esc(coverText(cb)) : ''}</div>` : '';
      return `<li><div class="head">${head}${it.result ? ' ' + resultLine(it.result) : ''}</div>${srf}`
        + (it.problems.length ? `<div class="warnline">${it.problems.map(esc).join(' · ')}</div>` : '')
        + `<div class="sub">${it.files.map(esc).join(', ')}</div></li>`;
    }).join('');
  }
  function render() {
    $('btnMidi').textContent = S.input ? '다시 찾기' : '연결';
    $('btnMidi').className = S.input ? '' : 'primary';
    if (S.dir) { setDot('dotFolder', 'ok'); $('valFolder').textContent = S.dir.name || '(시험용 폴더)'; $('btnFolder').textContent = '바꾸기'; }
    else if (S.dirPending) { setDot('dotFolder', 'warn'); $('valFolder').textContent = `${S.dirPending.name}: 다시 허용해 주세요`; $('btnFolder').textContent = '허용'; }
    else { setDot('dotFolder', 'off'); $('valFolder').textContent = S.folderMsg || '고르지 않음. 다운로드 폴더에 저장해요'; $('btnFolder').textContent = '폴더 고르기'; }
    renderLive();
    renderList();
  }

  // ---- wiring ----
  $('ver').textContent = 'sr-4 v' + VERSION;
  $('btnMidi').addEventListener('click', () => { if (S.access) refreshInputs(); else connectMidi(); });
  $('midiSelect').addEventListener('change', e => { const i = S.access && S.access.inputs.get(e.target.value); if (i) useInput(i); });
  $('btnFolder').addEventListener('click', () => { if (S.dirPending && !S.dir) regrant(); else pickFolder(); });
  $('btnSrf').addEventListener('click', () => {
    if (srfLive() && S.srf.tab != null) chrome.tabs.update(S.srf.tab, { active: true }).catch(() => {});
    else chrome.tabs.create({ url: 'https://www.sightreadingfactory.com/practice/sr/play' });
  });
  [['setWait', 'maxWait'], ['setSilence', 'silence'], ['setGoal', 'goalMin']].forEach(([id, key]) => {
    const el = $(id);
    el.value = settings[key];
    el.addEventListener('change', () => { const v = parseFloat(el.value); if (v > 0) { settings[key] = v; LS.set('sr4-settings', settings); render(); } else el.value = settings[key]; });
  });
  window.addEventListener('beforeunload', e => { if (S.take) { e.preventDefault(); e.returnValue = ''; } });
  try { chrome.tabs.getCurrent(t => { if (t) chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {}); }); } catch (e) { /* ignore */ }

  if (TEST) {
    window.__sr4test = {
      midi: bytes => onMidi({ data: Uint8Array.from(bytes), timeStamp: performance.now() }),
      fwd: (bytes, device) => { S.srf.seen = Date.now(); S.srf.fwd = true; S.srf.fwdDevices = [device]; handleSrf({ sr4: true, type: 'midi', at: Date.now(), data: { at: Date.now(), bytes, device } }, null); },
      useOpfs: async () => setDir(await navigator.storage.getDirectory()),
      settings, state: () => ({ take: !!S.take, sheet: S.srf.sheet && S.srf.sheet.id, sheets: S.srf.sheetCount, list: S.list.map(i => ({ base: i.base, files: i.files, total: i.result && i.result.total, attempt: i.result && i.result.attempt, endReason: i.endReason, coverBeats: coverOf(i) })) }),
      files: async () => { const out = []; for await (const [name, h] of S.dir.entries()) out.push(name); return out.sort(); },
      read: async name => (await (await S.dir.getFileHandle(name)).getFile()).text()
    };
  }

  startTicker();
  render();
  restoreFolder();
  (async () => {
    try { const p = await navigator.permissions.query({ name: 'midi' }); if (p.state === 'granted') connectMidi(); } catch (e) { /* ask on click */ }
  })();
})();
