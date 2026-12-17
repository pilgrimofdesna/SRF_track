// End-to-end test of the sr-4 extension against a mock SRF page (real Vue 3 + real abcjs).
// Run: node test/run-test.js (needs the playwright package and its Chromium). Extension folder: $SR4_EXT,
// else ../extension next to this folder. Writes sample-take.json, sample-diag.json and screenshots to test/out/.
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
  d: `X:1\nT:\nM:4/4\nL:1/4\nK:C\nc d e f | g a b c' | c'4 |]\n`
};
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

  const srf = await ctx.newPage();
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
