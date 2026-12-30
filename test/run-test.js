// End-to-end test of the sr-4 extension against a mock SRF page (real Vue 3 + real abcjs).
// Run: node test/run-test.js (needs the playwright package and its Chromium). Extension folder: $SR4_EXT,
// else ../extension next to this folder. Writes sample-take.json, sample-take-cover.json, sample-diag.json and
// screenshots (cover-*.png: the look-ahead cover mid-run) to test/out/.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), os = require('os');
const EXT = process.env.SR4_EXT || ['../extension', '../srf-recorder', '../ext/srf-recorder'].map(p => path.resolve(__dirname, p)).find(p => fs.existsSync(path.join(p, 'manifest.json')));
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ABC = {
  a: `X:1\nT:\nM:4/4\nL:1/8\nQ:1/4=50\nK:A\nV:1 clef=treble\nV:2 clef=bass\n[V:1] c2 e2 A4 | c d e f a4 | c'2 b2 a2 g2 | a8 |]\n[V:2] A,,4 E,4 | F,,4 D,4 | E,,4 E,4 | A,,8 |]\n`,
  b: `X:1\nT:\nM:6/8\nL:1/16\nQ:3/8=40\nK:F\nV:1 clef=treble\nV:2 clef=bass\n[V:1] f3 g a2 c'4 z2 | b6 a4 g2 | f12 |]\n[V:2] F,6 C,6 | D,6 B,,6 | F,,12 |]\n`,
  c: `X:1\nT:\nM:3/4\nL:1/4\nK:Em\nV:1 clef=treble\nV:2 clef=bass\n[V:1] e g b | ^d2 e | B3 |]\n[V:2] E, B,, G,, | B,,2 E, | E,,3 |]\n`,
  d: `X:1\nT:\nM:4/4\nL:1/4\nK:C\nc d e f | g a b c' | c'4 |]\n`,
  // laid out like SRF's: one block per hand, two lines of two bars each
  e: `X:1\nM:4/4\nL:1/8\n%%staves {(RH) (LH)}\nV:RH\nK:G clef=treble\nB2 d2 g4 | a b c' d' b4 |\nc'2 b2 a2 g2 | g8 |]\nV:LH\nK:G clef=bass\nG,4 D,4 | C,4 D,4 |\nE,4 D,4 | G,,8 |]\n`
};
// where each note of sheet E starts, in beats from bar 1 (per hand, in order)
const ONSETS_E = { 0: [0, 1, 2, 4, 4.5, 5, 5.5, 6, 8, 9, 10, 11, 12], 1: [0, 2, 4, 6, 8, 10, 12] };
const check = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) process.exitCode = 1; };

(async () => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr4-'));
  const ctx = await chromium.launchPersistentContext(userDir, {
    headless: true, channel: 'chromium',
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
    viewport: { width: 1280, height: 800 }
  });
  await ctx.route('https://static.sightreadingfactory.com/mock/**', r => r.fulfill({ path: path.join(__dirname, path.basename(new URL(r.request().url()).pathname)) }));
  await ctx.route('https://www.sightreadingfactory.com/**', r => r.fulfill({ path: path.join(__dirname, 'mock.html'), contentType: 'text/html' }));
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 10000 });
  const extId = new URL(sw.url()).host;
  console.log('extension id', extId);

  const rec = await ctx.newPage();
  rec.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.log('[recorder]', m.text()); });
  await rec.goto(`chrome-extension://${extId}/recorder.html#test`);
  await rec.waitForFunction(() => window.__sr4test);
  await rec.evaluate(async () => { await __sr4test.useOpfs(); __sr4test.settings.maxWait = 3; __sr4test.settings.silence = 1; });

  let srf = await ctx.newPage();
  srf.on('console', m => { if (/sr4|error/i.test(m.text())) console.log('[srf]', m.text()); });
  await srf.goto('https://www.sightreadingfactory.com/practice/sr/play');
  const nA = await srf.evaluate(abc => mock.newSheet(abc), ABC.a);
  console.log('sheet A notes+rests drawn:', nA);
  await sleep(2600);
  const pill = await srf.evaluate(() => !!document.getElementById('sr4-pill-host'));
  check(pill, 'status pill shown on SRF page');
  let st = await rec.evaluate(() => __sr4test.state());
  check(st.sheets === 1 && /^s/.test(st.sheet || ''), 'recorder got sheet A: ' + st.sheet);

  const play = async (pitches, gap = 120) => {
    for (const p of pitches) {
      await rec.evaluate(p => __sr4test.midi([0x90, p, 70]), p);
      await sleep(gap);
      await rec.evaluate(p => __sr4test.midi([0x80, p, 0]), p);
      await sleep(30);
    }
  };

  // --- REC run 1 on sheet A, with erasure + scrolling while playing ---
  await srf.evaluate(() => mock.countIn(250));
  await srf.evaluate(() => mock.cursorOn());
  await play([69, 73, 76, 69]);
  await srf.evaluate(() => { mock.erase(0, 'hide'); mock.scroll(); mock.cursorMove(200); });
  await play([73, 74, 76, 78]);
  await sleep(4500);   // a pause longer than maxWait while SRF's cursor runs: must not end the take
  await srf.evaluate(() => { mock.erase(1, 'remove'); });
  await srf.evaluate(async abc => { await mock.newSheet(abc); mock.cursorOn(); }, ABC.a.replace('c2 e2 A4 |', 'x8 |').replace('A,,4 E,4 |', 'x8 |'));
  await sleep(600);
  await play([81, 85, 83, 81, 80]);
  await sleep(600);
  st = await rec.evaluate(() => __sr4test.state());
  check(st.sheets === 1, 'erasing measures and scrolling did not count as a new sheet');
  await srf.evaluate(() => { mock.cursorOff(); return mock.grade({ total: 82, correct: 40, wrong: 3, missing: 5, rhythm: 7 }); });
  await sleep(1500);
  st = await rec.evaluate(() => __sr4test.state());
  check(st.list.length === 1 && st.list[0].total === 82 && st.list[0].attempt === 1 && st.list[0].endReason === 'result', 'run 1 saved with 82% as attempt 1: ' + JSON.stringify(st.list[0]));

  // --- dialog reopened with nothing played: no new result ---
  await srf.evaluate(() => mock.closeDialog());
  await sleep(600);
  await srf.evaluate(() => mock.reopen());
  await sleep(1200);
  st = await rec.evaluate(() => __sr4test.state());
  check(st.list.length === 1, 'reopening the score dialog did not add a result');

  // --- warm-up notes, then Retry: count-in, run 2 ---
  await srf.evaluate(() => mock.closeDialog());
  await play([60, 64]);
  await srf.evaluate(() => mock.retry());
  await sleep(500);
  await srf.evaluate(() => mock.countIn(250));
  await play([69, 73, 76, 69, 73]);
  await srf.evaluate(abc => mock.newSheet(abc), ABC.a.replace('c2 e2 A4 | c d e f a4 |', 'x8 | x8 |').replace('A,,4 E,4 | F,,4 D,4 |', 'x8 | x8 |'));
  await sleep(700);
  await play([74, 76, 78, 81]);
  await srf.evaluate(async abc => { await mock.newSheet(abc); return mock.grade({ total: 90, correct: 45, wrong: 1, missing: 2, rhythm: 3 }); }, ABC.a);
  await sleep(1500);
  st = await rec.evaluate(() => __sr4test.state());
  check(st.sheets === 1, 'retry (redraw of the same exercise) is the same sheet');
  const r2 = st.list[0];
  check(r2.total === 90 && r2.attempt === 2, 'run 2 saved with 90% as attempt 2: ' + JSON.stringify(r2));

  // --- Another exercise: free play without REC, ends by silence ---
  await srf.evaluate(() => mock.closeDialog());
  await srf.evaluate(abc => mock.newSheet(abc), ABC.b);
  await sleep(800);
  await play([65, 67, 69, 72, 70]);
  await sleep(3800);
  st = await rec.evaluate(() => __sr4test.state());
  check(st.sheets === 2 && st.list[0].endReason === 'silence' && st.list[0].total == null, 'free play on sheet B ended by silence, no grade: ' + JSON.stringify(st.list[0]));

  // --- notes on sheet C, then the next sheet arrives mid-take ---
  await srf.evaluate(abc => mock.newSheet(abc), ABC.c);
  await sleep(800);
  await play([64, 67, 71, 75, 76]);
  await srf.evaluate(abc => mock.newSheet(abc), ABC.a.replace('K:A', 'K:D'));
  await sleep(800);
  await play([62, 66]);
  await sleep(3800);
  st = await rec.evaluate(() => __sr4test.state());
  const cTake = st.list.find(x => x.endReason === 'sheet');
  check(!!cTake, 'a take ends when the next exercise appears');
  check(st.sheets === 4, 'same notes in another key signature count as a new exercise: sheets=' + st.sheets);

  // --- REC run with no notes: result-only record ---
  await srf.evaluate(() => mock.countIn(150));
  await srf.evaluate(() => mock.grade({ total: 0, correct: 0, wrong: 0, missing: 30, rhythm: 0 }));
  await sleep(1500);
  st = await rec.evaluate(() => __sr4test.state());
  check(st.list[0].endReason === 'result-only' && st.list[0].total === 0 && st.list[0].attempt === 1, 'REC run with nothing played kept as result-only, attempt 1 of the new sheet');

  // --- a page without Vue: ABC not readable, drawn score saved as SVG ---
  await srf.evaluate(() => mock.closeDialog());
  await srf.evaluate(abc => mock.plain(abc), ABC.d);
  await sleep(1000);
  await play([60, 62, 64, 65, 67]);
  await sleep(3800);

  // --- keyboard notes passed on by the SRF tab (recorder has no MIDI of its own) ---
  const before = (await rec.evaluate(() => __sr4test.state())).list.length;
  for (const p of [60, 62, 64, 65, 67, 69]) { await rec.evaluate(p => __sr4test.fwd([0x90, p, 64], 'P-45'), p); await sleep(100); await rec.evaluate(p => __sr4test.fwd([0x80, p, 0], 'P-45'), p); }
  await sleep(3800);
  st = await rec.evaluate(() => __sr4test.state());
  check(st.list.length === before + 1, 'notes passed on by the SRF tab make a take');

  // ---------- files ----------
  const files = await rec.evaluate(() => __sr4test.files());
  console.log('files:', files.join('  '));
  const jsons = files.filter(f => f.endsWith('-srf.json'));
  const read = async f => JSON.parse(await rec.evaluate(n => __sr4test.read(n), f));
  const all = [];
  for (const f of jsons) all.push([f, await read(f)]);
  const graded = all.filter(([, j]) => j.graded && j.take.notes > 0);
  check(graded.length === 2, 'two graded takes with notes');
  const [f1, j1] = graded.find(([, j]) => j.attempt === 1) || [];
  check(j1 && j1.sheet.abc === ABC.a, 'take 1 JSON has the exact ABC text of sheet A');
  check(j1 && j1.sheet.abcFrom === 'vue:RenderAbc.src', 'ABC came from the RenderAbc src prop: ' + (j1 && j1.sheet.abcFrom));
  check(j1 && j1.sheet.notes.length === nA, `take 1 JSON lists all ${nA} drawn notes/rests (got ${j1 && j1.sheet.notes.length})`);
  check(j1 && j1.result.total === 82 && j1.result.counts.correct === 40 && j1.result.counts.wrong === 3 && j1.result.counts.missing === 5 && j1.result.counts.earlyLate === 7, 'take 1 result counts parsed: ' + JSON.stringify(j1 && j1.result.counts));
  check(j1 && j1.take.notes === 13, 'take 1 has the 13 run notes (warm-up excluded): ' + (j1 && j1.take.notes));
  const types = j1 ? [...new Set(j1.events.map(e => e[1]))] : [];
  check(['countin', 'beat', 'countin-end', 'cursor-on', 'result'].every(t => types.includes(t)), 'take 1 events: ' + types.join(','));
  {
    const e = (j1 && j1.result.errors) || [];
    const has = (m, b, k, d, i) => e.some(x => x[0] === m && x[1] === b && x[2] === k && x[3] === d && x[4] === i);
    check(e.length === 3 && has(1, 2, 'wrong', '', 3) && has(2, 1, 'missing', 'C5', 10) && has(3, 4, 'rhythm', 'start-late', 12), 'error buttons parsed (wrong, missing C5, rhythm start-late): ' + JSON.stringify(e));
    const s = j1 && j1.sheet.settings;
    check(s && s.level === 4 && s.bpm === 50 && s.time === '4/4' && s.key === 'A' && s.measures === 4, 'exercise settings from the SRF label: ' + JSON.stringify(s));
  }
  check(new Set(all.map(([, j]) => j.sheet && j.sheet.id)).size === 5, 'five distinct sheet ids across the files');
  check(j1 && j1.sheet.header.time === '4/4' && j1.sheet.header.key === '3 sharp' && j1.sheet.header.bars === 4, 'header: ' + JSON.stringify(j1 && j1.sheet.header));
  const ro = all.find(([, j]) => j.take.endReason === 'result-only');
  check(ro && ro[1].midi === null && ro[1].result.counts.missing === 30, 'result-only JSON written');
  const svgs = files.filter(f => f.endsWith('-score.svg'));
  check(svgs.length === 1, 'one fallback SVG for the sheet whose ABC could not be read');
  const plainJson = all.find(([, j]) => j.sheet && !j.sheet.abc);
  check(plainJson && plainJson[1].sheet.notes.length > 0, 'fallback sheet still has notes read from the drawing');
  check(files.filter(f => f.startsWith('srf-diag_')).length === 1, 'one diag file for the page, written once: ' + files.filter(f => f.startsWith('srf-diag_')).join(','));
  const mids = files.filter(f => f.endsWith('.mid'));
  check(mids.length === 6, 'MIDI files (two 2-note bits dropped as too short, one take from forwarded notes): ' + mids.length);
  // MIDI note count of take 1
  if (f1) {
    const midName = j1.midi;
    const bytes = await rec.evaluate(async n => Array.from(new Uint8Array(await (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).arrayBuffer())), midName);
    let ons = 0; for (let i = 0; i < bytes.length - 2; i++) if (bytes[i] === 0x90 && bytes[i + 2] > 0 && bytes[i + 1] >= 21 && bytes[i + 1] <= 108) ons++;
    check(ons === 13, 'MIDI file of take 1 has 13 note-ons: ' + ons);
  }
  fs.writeFileSync(path.join(OUT, 'sample-take.json'), JSON.stringify(j1, null, 1));
  const diagName = files.find(f => f.startsWith('srf-diag_'));
  const diagText = await rec.evaluate(n => __sr4test.read(n), diagName);
  fs.writeFileSync(path.join(OUT, 'sample-diag.json'), diagText);
  {
    const b = (JSON.parse(diagText).srf || {}).buttons || [];
    check(Array.isArray(b) && !b.some(l => /Hi Tester|Account|@/.test(l)), 'diag leaves out account-area labels and e-mail-like labels: ' + JSON.stringify(b));
  }
  // ---------- look-ahead cover (가리개) ----------
  {
    const old = all.map(([, j]) => j);
    check(old.every(j => j.coverBeats === null), 'takes without the cover have coverBeats null');
    const before = new Set(files);
    const nSheets = (await rec.evaluate(() => __sr4test.state())).sheets;
    const cov = async () => (await rec.evaluate(() => chrome.storage.local.get('sr4-cover')))['sr4-cover'];
    check((await cov()) == null, 'the cover is off by default');
    await srf.close();   // one SRF tab at a time, as in practice
    const pg = await ctx.newPage();
    pg.on('console', m => { if (/sr4|error/i.test(m.text())) console.log('[srf2]', m.text()); });
    await pg.goto('https://www.sightreadingfactory.com/practice/sr/play');
    await pg.evaluate(() => { mock.st.oneSvg = true; mock.st.label = mock.LABEL(150); });
    await pg.evaluate(abc => mock.newSheet(abc), ABC.e);
    await sleep(2600);
    const pages = ctx.pages().length;
    const chip = await pg.evaluate(() => { const r = document.getElementById('sr4-pill-host').getBoundingClientRect(); return { x: r.right - 52, y: r.y + r.height / 2 }; });
    await pg.mouse.click(chip.x, chip.y);
    await sleep(400);
    check((await cov()) === 0 && ctx.pages().length === pages, 'the pill chip turns the cover on (0 beats) without opening the recorder: ' + (await cov()));
    await pg.screenshot({ path: path.join(OUT, 'cover-chip.png'), clip: { x: 0, y: 740, width: 480, height: 60 } });

    // run 1: lead 0, one picture per line (like SRF), tempo in the label matches (150 = 400 ms a beat)
    const P1 = 400;
    const T1 = await pg.evaluate(p => mock.runReal(p, 600, 16), P1);
    const s1p = pg.evaluate(([T, p, o]) => mock.sampleCover(T, p, 0, null, -2, 15, o), [T1, P1, ONSETS_E]);
    await pg.evaluate(t => mock.waitUntil(t), T1 + 20);
    await play([67, 71, 74, 79, 81, 83, 84, 86], 140);
    await pg.evaluate(t => mock.waitUntil(t), T1 + 6.5 * P1);
    await pg.screenshot({ path: path.join(OUT, 'cover-0beat.png'), clip: { x: 0, y: 40, width: 1280, height: 400 } });
    const s1 = await s1p;
    check(s1.samples === 18 && s1.bad.length === 0, `lead 0: each beat covered when it starts, nothing in the count-in (${s1.samples} checks, wrong: ${JSON.stringify(s1.bad.slice(0, 6))})`);
    check(s1.rects >= 2 && s1.sig === 0 && s1.order, `cover spans both lines, leaves clefs and signatures, is drawn over the notes (boxes ${s1.rects}, signatures covered ${s1.sig})`);
    await pg.evaluate(t => mock.waitUntil(t), T1 + 16.4 * P1);
    await pg.evaluate(() => mock.grade({ total: 77, correct: 11, wrong: 2, missing: 4, rhythm: 3 }));
    await sleep(1500);
    check((await pg.evaluate(() => mock.coverRects())) === 0, 'the cover is gone when the score dialog opens');

    // run 2: lead 2 set from storage, one picture for both lines, stale tempo label (50) while SRF plays 120; turned off at beat 12
    await rec.evaluate(() => chrome.storage.local.set({ 'sr4-cover': 2 }));
    await pg.evaluate(async () => { mock.closeDialog(); mock.st.oneSvg = false; mock.st.label = mock.LABEL(50); await mock.retry(); });
    await sleep(800);
    const P2 = 500;
    const T2 = await pg.evaluate(p => mock.runReal(p, 400, 16), P2);
    const s2p = pg.evaluate(([T, p, o]) => mock.sampleCover(T, p, 2, 12, -2, 15, o), [T2, P2, ONSETS_E]);
    await pg.evaluate(t => mock.waitUntil(t), T2 + 20);
    await play([67, 71, 74, 79, 81], 140);
    await pg.evaluate(t => mock.waitUntil(t), T2 + 3.5 * P2);
    await pg.screenshot({ path: path.join(OUT, 'cover-2beat.png'), clip: { x: 0, y: 40, width: 1280, height: 400 } });
    await pg.evaluate(t => mock.waitUntil(t), T2 + 12.2 * P2);
    await rec.evaluate(() => chrome.storage.local.set({ 'sr4-cover': null }));
    const s2 = await s2p;
    check(s2.samples === 18 && s2.bad.length === 0, `lead 2 with a stale tempo label, off from beat 12 (${s2.samples} checks, wrong: ${JSON.stringify(s2.bad.slice(0, 6))})`);
    await pg.evaluate(t => mock.waitUntil(t), T2 + 16.4 * P2);
    await pg.evaluate(() => mock.grade({ total: 60, correct: 5, wrong: 0, missing: 15, rhythm: 0 }));
    await sleep(1500);
    const st2 = await rec.evaluate(() => __sr4test.state());
    check(st2.sheets === nSheets + 1, 'the covered runs and the redraw stay one sheet: ' + (st2.sheets - nSheets));

    const files2 = await rec.evaluate(() => __sr4test.files());
    const added = files2.filter(f => !before.has(f));
    const js = [];
    for (const f of added.filter(f => f.endsWith('-srf.json'))) js.push(await read(f));
    const c0 = js.find(j => j.graded && j.coverBeats === 0), c2 = js.find(j => j.graded && j.coverBeats === 2);
    check(!!c0 && !!c2, 'covered takes recorded with coverBeats 0 and 2: ' + JSON.stringify(js.map(j => j.coverBeats)));
    if (c0) {
      const k = c0.cover.clock || {};
      check(c0.cover.setting === 0 && c0.cover.changes.length === 0 && c0.cover.end === 'result' && k.beatSec === 0.4 && k.beatsPerBar === 4 && k.countInBeats === 4 && k.ticks === 4,
        'run 1 cover details (clock from the count-in, 150 bpm): ' + JSON.stringify(c0.cover));
      check(Math.abs(k.downbeatSec) < 0.15, 'bar 1 starts at the first note (downbeatSec ' + k.downbeatSec + ')');
      const mv = c0.events.filter(e => e[1] === 'cursor-move' && e[2] && e[2].beat >= -0.5).map(e => e[2].beat);
      check(mv.length >= 15 && mv.every(b => Math.abs(b - Math.round(b)) < 0.06), 'SRF cursor moves fall on the clock\'s beats: ' + mv.join(','));
      check(c0.sheet.notes.length === 20 && c0.sheet.abc === ABC.e, 'the cover is not read as notes (20 notes and rests, ABC intact)');
      const mid = c0.midi && await rec.evaluate(async n => new TextDecoder().decode(new Uint8Array(await (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).arrayBuffer())), c0.midi);
      check(!!mid && /cover=0/.test(mid), 'MIDI text says cover=0');
      fs.writeFileSync(path.join(OUT, 'sample-take-cover.json'), JSON.stringify(c0, null, 1));
    }
    if (c2) {
      const k = c2.cover.clock || {};
      check(c2.cover.changes.length === 1 && c2.cover.changes[0][1] === null && Math.abs(c2.cover.changes[0][0] - 12.2) < 0.2 && Math.abs(k.beatSec - 0.5) < 0.005,
        'run 2: turned off at beat 12, clock 0.5 s from the count-in, not the label: ' + JSON.stringify(c2.cover));
    }
    srf = pg;
  }

  await rec.screenshot({ path: path.join(OUT, 'recorder.png'), fullPage: true });
  await srf.screenshot({ path: path.join(OUT, 'srf.png') });

  // --- pill: recorder closed -> red; clicking it opens the recorder ---
  await rec.close();
  await sleep(4500);
  const box = await srf.evaluate(() => { const r = document.getElementById('sr4-pill-host').getBoundingClientRect(); return { x: r.x + 30, y: r.y + r.height / 2 }; });
  await srf.screenshot({ path: path.join(OUT, 'srf-off.png'), clip: { x: 0, y: 740, width: 420, height: 60 } });
  const opened = ctx.waitForEvent('page', { timeout: 8000 });
  await srf.mouse.click(box.x, box.y);
  const np = await opened;
  await np.waitForLoadState();
  check(np.url().endsWith('/recorder.html'), 'clicking the pill opened the recorder: ' + np.url());
  await sleep(2600);
  await srf.screenshot({ path: path.join(OUT, 'srf-on.png'), clip: { x: 0, y: 740, width: 420, height: 60 } });
  await ctx.close();
})().catch(e => { console.error(e); process.exit(2); });
