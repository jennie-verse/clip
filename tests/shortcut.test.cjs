const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
// A test that awaits a tap must fail fast, not hang CI, if the code under test regresses.
const T = { timeout: 5000 };

// Why these tests exist: a Shortcut opens Clip at ?paste=1 while the text sits
// on the clipboard. iOS (WebKit) rejects navigator.clipboard.readText() at once
// when it is not inside a tap, so Clip used to show "Could not read the
// clipboard" every time. The address must open a Paste sheet instead, and only
// the tap on that sheet's button may read the clipboard.

function fakeNode() {
  const classes = new Set(['hidden']);
  return {
    textContent: '',
    focusCalls: 0,
    focus() { this.focusCalls += 1; },
    querySelector() { return null; },
    classList: {
      add: c => { classes.add(c); },
      remove: c => { classes.delete(c); },
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains: c => classes.has(c),
    },
  };
}

function loadClip({ search = '', readText, userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' } = {}) {
  const values = new Map();
  const timers = [];
  const toasts = [];
  const editorCalls = [];
  const replaced = [];
  const context = vm.createContext({
    console, Date, Promise, URL, URLSearchParams, Blob, TextEncoder,
    File: class File {},
    FileReader: class FileReader {},
    setTimeout: fn => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    location: { origin: 'https://example.test', hostname: 'example.test', href: 'https://example.test/clip/', pathname: '/clip/', search, hash: '' },
    history: { replaceState: (_state, _title, url) => { replaced.push(url); } },
    navigator: { userAgent, clipboard: readText ? { readText } : undefined },
    window: { addEventListener() {}, SharedSync: null },
    document: {
      addEventListener() {},
      documentElement: { style: { setProperty() {} } },
      body: { style: {} },
      contains: () => false,
    },
    localStorage: {
      getItem: key => (values.has(key) ? values.get(key) : null),
      setItem: (key, value) => { values.set(key, String(value)); },
      removeItem: key => { values.delete(key); },
    },
  });
  vm.runInContext(read('app.js'), context, { filename: 'app.js' });

  // Keep the real paste logic; replace only what needs a real page.
  context.__fakeNode = fakeNode;
  vm.runInContext(`['sheet-paste', 'btn-paste-go', 'btn-paste-write', 'paste-status', 'sheet-edit']
    .forEach(id => { el[id] = __fakeNode(); });`, context);
  context.toast = (message, kind) => { toasts.push({ message, kind }); return { remove() {} }; };
  context.render = () => {};
  context.flashCard = () => {};
  context.openEditor = (...args) => { editorCalls.push(args); };
  context.queueJournalItem = () => {};
  context.recordClipActivity = () => {};

  const run = code => vm.runInContext(code, context);
  const node = id => run(`el['${id}']`);
  return {
    context, run, node, toasts, editorCalls, replaced,
    // Array.from: arrays made inside the vm context have another Array.prototype, which deepStrictEqual rejects.
    texts: () => Array.from(run('state.items.map(item => item.text)')),
    sheetOpen: () => !node('sheet-paste').classList.contains('hidden'),
    runTimers: () => { timers.splice(0).forEach(fn => fn()); },
  };
}

test('?paste=1 opens the Paste sheet and never reads the clipboard at page load', T, () => {
  let reads = 0;
  const h = loadClip({ search: '?paste=1', readText: () => { reads += 1; return Promise.resolve('copied'); } });
  h.run('handleUrlIntake()');

  assert.equal(reads, 0, 'iOS rejects clipboard reads outside a tap, so none may be attempted on load');
  assert.equal(h.sheetOpen(), true);
  assert.deepEqual(h.replaced, ['/clip/'], 'the query is removed so a reload does not reopen the sheet');
  assert.equal(h.toasts.length, 0, 'no error toast when arriving from a Shortcut');
  assert.equal(h.editorCalls.length, 0, 'no empty Write sheet when arriving from a Shortcut');
  assert.deepEqual(h.texts(), []);
  assert.match(h.node('paste-status').textContent, /confirm/);
});

test('tapping the sheet button reads inside the tap, saves the clip and closes the sheet', T, async () => {
  let reads = 0;
  const h = loadClip({ search: '?paste=1', readText: () => { reads += 1; return Promise.resolve('한글 copied\r\ntext'); } });
  h.run('handleUrlIntake()');

  const tap = h.run('pasteFromClipboard(true)'); // what the button's click handler runs
  assert.equal(reads, 1, 'readText() has to be called synchronously, before the first await, to count as part of the tap');
  await tap;

  assert.deepEqual(h.texts(), ['한글 copied\ntext']);
  assert.equal(h.sheetOpen(), false);
  assert.deepEqual(h.toasts.map(t => t.message), ['Saved.']);
});

test('declining iOS’s Paste bubble keeps the sheet open with a retry hint', T, async () => {
  const h = loadClip({ search: '?paste=1', readText: () => Promise.reject(new Error('NotAllowedError')) });
  h.run('handleUrlIntake()');
  await h.run('pasteFromClipboard(true)');

  assert.equal(h.sheetOpen(), true);
  assert.match(h.node('paste-status').textContent, /Nothing was pasted/);
  assert.equal(h.node('paste-status').classList.contains('warn'), true);
  assert.deepEqual(h.texts(), []);
  assert.equal(h.editorCalls.length, 0);
  assert.equal(h.toasts.length, 0);
});

test('a clipboard without text is reported on the sheet and nothing is saved', T, async () => {
  const h = loadClip({ search: '?paste=1', readText: () => Promise.resolve('  \n ') });
  h.run('handleUrlIntake()');
  await h.run('pasteFromClipboard(true)');

  assert.equal(h.sheetOpen(), true);
  assert.match(h.node('paste-status').textContent, /no text/);
  assert.deepEqual(h.texts(), []);
});

test('a second tap clears the old warning, and a late rejection of the first tap does not bring it back', T, async () => {
  const rejects = [];
  const h = loadClip({ search: '?paste=1', readText: () => new Promise((_, reject) => { rejects.push(reject); }) });
  h.run('handleUrlIntake()');
  const note = h.node('paste-status').textContent;

  const first = h.run('pasteFromClipboard(true)');
  const second = h.run('pasteFromClipboard(true)');
  rejects[0](new Error('dismissed by the second tap'));
  await first;
  assert.equal(h.node('paste-status').textContent, note, 'the newer tap is still waiting on its own bubble');

  rejects[1](new Error('dismissed'));
  await second;
  assert.match(h.node('paste-status').textContent, /Nothing was pasted/);
});

test('the main Paste button still falls back to the Write editor when the read is refused', T, async () => {
  const h = loadClip({ readText: () => Promise.reject(new Error('NotAllowedError')) });
  await h.run('pasteFromClipboard(false)');

  assert.deepEqual(h.toasts, [{ message: 'Could not read the clipboard. Paste it below instead.', kind: 'warn' }]);
  assert.deepEqual(Array.from(h.editorCalls[0]), ['clip', null]);
  assert.deepEqual(h.texts(), []);
});

test('the main Paste button saves what it reads and reports an empty clipboard on a toast', T, async () => {
  const saved = loadClip({ readText: () => Promise.resolve('Office address') });
  await saved.run('pasteFromClipboard(false)');
  assert.deepEqual(saved.texts(), ['Office address']);
  assert.deepEqual(saved.toasts.map(t => t.message), ['Saved.']);

  const empty = loadClip({ readText: () => Promise.resolve('') });
  await empty.run('pasteFromClipboard(false)');
  assert.deepEqual(empty.toasts, [{ message: 'Clipboard is empty.', kind: 'warn' }]);
  assert.deepEqual(empty.texts(), []);
});

test('browsers without the async clipboard API fall back cleanly on both buttons', T, async () => {
  const fromPage = loadClip();
  await fromPage.run('pasteFromClipboard(false)');
  assert.equal(fromPage.editorCalls.length, 1);

  const fromSheet = loadClip({ search: '?paste=1' });
  fromSheet.run('handleUrlIntake()');
  await fromSheet.run('pasteFromClipboard(true)');
  assert.equal(fromSheet.sheetOpen(), true);
  assert.match(fromSheet.node('paste-status').textContent, /Nothing was pasted/);
});

test('on a Mac the sheet focuses its main button for the keyboard; on iPhone it does not', T, () => {
  const mac = loadClip({ search: '?paste=1', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15' });
  mac.run('handleUrlIntake()');
  mac.runTimers();
  assert.equal(mac.node('btn-paste-go').focusCalls, 1);

  const phone = loadClip({ search: '?paste=1' });
  phone.run('handleUrlIntake()');
  phone.runTimers();
  assert.equal(phone.node('btn-paste-go').focusCalls, 0);
});

test('?add= still saves directly and ?paste= with any other value does nothing', T, () => {
  const add = loadClip({ search: '?add=Hello%20%ED%95%9C%EA%B8%80' });
  add.run('handleUrlIntake()');
  assert.deepEqual(add.texts(), ['Hello 한글']);
  assert.equal(add.sheetOpen(), false);

  const other = loadClip({ search: '?paste=0' });
  other.run('handleUrlIntake()');
  assert.equal(other.sheetOpen(), false);
  assert.deepEqual(other.texts(), []);
});

test('every element id app.js looks up exists in index.html, and the Paste sheet is wired', T, () => {
  const html = read('index.html');
  const js = read('app.js');
  const list = js.match(/function cache\(\) \{\s*\[([\s\S]*?)\]\.forEach/);
  assert.ok(list, 'cache() id list not found');
  const ids = [...list[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.ok(ids.includes('btn-paste-go') && ids.includes('paste-status'));
  const missing = ids.filter(id => !html.includes('id="' + id + '"'));
  assert.deepEqual(missing, [], 'ids missing from index.html: ' + missing.join(', '));

  // The Shortcut entry must go through the sheet; the main button and the sheet button each tap-read.
  // (assert.ok rather than assert.match: a failed match would print the whole 85 KB source.)
  assert.ok(/params\.get\('paste'\) === '1'\) \{[\s\S]{0,600}?openPasteSheet\(\);/.test(js), '?paste=1 must open the Paste sheet');
  assert.ok(!/params\.get\('paste'\) === '1'\) \{[\s\S]{0,600}?pasteFromClipboard\(/.test(js), '?paste=1 must not read the clipboard itself');
  assert.ok(js.includes("el['btn-paste'].addEventListener('click', () => pasteFromClipboard(false))"), 'main Paste button wiring');
  assert.ok(js.includes("el['btn-paste-go'].addEventListener('click', () => pasteFromClipboard(true))"), 'Paste sheet button wiring');

  // Two addresses, each with its own Copy button: the automatic one (?add=) and the long-text one (?paste=1).
  for (const id of ['app-url', 'app-paste-url', 'guide-url', 'guide-paste-url', 'btn-copy-url', 'btn-copy-url2', 'btn-copy-paste-url', 'btn-copy-paste-url2', 'btn-copy-test']) {
    assert.ok(ids.includes(id), id + ' must be looked up by cache()');
  }
  assert.ok(js.includes("el['btn-copy-url'].addEventListener('click', copyAddress(appUrl))"), 'Settings copy button copies the automatic address');
  assert.ok(js.includes("el['btn-copy-url2'].addEventListener('click', copyAddress(appUrl))"), 'guide copy button copies the automatic address');
  assert.ok(js.includes("el['btn-copy-paste-url'].addEventListener('click', copyAddress(pasteShortcutUrl))"), 'Settings paste-address copy button');
  assert.ok(js.includes("el['btn-copy-paste-url2'].addEventListener('click', copyAddress(pasteShortcutUrl))"), 'guide paste-address copy button');
  assert.ok(js.includes("el['app-url'].textContent = appUrl()") && js.includes("el['guide-url'].textContent = appUrl()"), 'the main addresses shown are the automatic ?add= one');
  // The test line the guide shows is exactly the one its button copies (and it has the characters that usually break things).
  const shown = html.match(/<code class="test-line">(테스트 [\s\S]*?)<\/code>/);
  assert.ok(shown, 'test line shown in the guide');
  const preview = shown[1].replace(/<br>/g, '\n').replace('&amp;', '&');
  assert.ok(preview.endsWith('…') && loadClip().run('TEST_LINE').startsWith(preview.slice(0, -1)), 'shown test line is the beginning of the copied one');
  // The guide's two Replace Text values are exactly what its buttons copy.
  for (const [name, value] of [['BREAK_FIND', loadClip().run('BREAK_FIND')], ['BREAK_REPLACE', loadClip().run('BREAK_REPLACE')]]) {
    assert.ok(html.includes('<code>' + value + '</code>'), name + ' shown in the guide');
  }
  assert.ok(js.includes("el['btn-copy-test'].addEventListener('click', () => writeClipboard(TEST_LINE)"), 'test-line button wiring');
  // The automatic recipe comes first on screen; the two-tap route is the long-text fallback after it.
  assert.ok(html.indexOf('id="app-url"') < html.indexOf('id="app-paste-url"'), 'Settings: automatic address before the long-text address');
  assert.ok(html.indexOf('id="guide-url"') < html.indexOf('id="guide-paste-url"'), 'guide: automatic recipe before the long-text route');
});

// ── The automatic route (?add=): what "tap the Shortcut and it is saved" depends on ───────────────────
// A Shortcut builds   <clip address>?add=<URL Encode of the clipboard>   (Get Clipboard -> URL Encode -> Text -> Open URLs).
const encode = text => encodeURIComponent(text);   // the Shortcuts "URL Encode" action percent-encodes every reserved character
const korean = n => '가나다라마바사아자차카타파하'.repeat(Math.ceil(n / 14)).slice(0, n);

for (const [name, text] of [
  ['Korean, newlines, reserved characters, HTML and emoji', '서울특별시 강남구 테헤란로 123, 4층\n둘째 줄\r\nTom & Jerry = 100% + a?b#c /p [x] \'q\' "d" <b>x</b> 😀 👍🏽'],
  ['a link with its own query string', 'https://example.com/a?b=c&d=e#frag'],
  ['1,000 Korean characters', korean(1000)],
]) {
  test('?add= saves by itself, with no tap and no clipboard read: ' + name, T, () => {
    let reads = 0;
    const h = loadClip({ search: '?add=' + encode(text), readText: () => { reads += 1; return Promise.resolve('never'); } });
    h.run('handleUrlIntake()');
    assert.deepEqual(h.texts(), [text.replace(/\r\n/g, '\n')]);
    assert.equal(reads, 0, 'the automatic route must not touch the clipboard');
    assert.equal(h.sheetOpen(), false, 'no Paste sheet');
    assert.equal(h.editorCalls.length, 0, 'no Write sheet');
    assert.deepEqual(h.replaced, ['/clip/'], 'the query is removed from the address bar');
    assert.deepEqual(h.toasts.map(t => t.message), ['Saved · ' + h.texts()[0].length.toLocaleString() + ' characters.']);
  });
}

test('?add= with pin=1 and label= applies both; an empty ?add= saves nothing and says so', T, () => {
  const h = loadClip({ search: '?add=' + encode('Office desk') + '&pin=1&label=' + encode('주소 label') });
  h.run('handleUrlIntake()');
  assert.deepEqual(Array.from(h.run('state.items.map(i => [i.text, i.pinned, i.label])'), row => Array.from(row)), [['Office desk', true, '주소 label']]);   // Array.from: vm-realm arrays

  const empty = loadClip({ search: '?add=' });
  empty.run('handleUrlIntake()');
  assert.deepEqual(empty.texts(), []);
  assert.deepEqual(empty.toasts, [{ message: 'Nothing to add — the clip was empty. If you did copy text, check URL Encode and Replace Text in your Shortcut.', kind: 'warn' }]);
});

test('?add= keeps 20,000 characters of a longer text and says so; a cut-through-the-encoding address is flagged', T, () => {
  const big = loadClip({ search: '?add=' + encode(korean(25000)) });
  big.run('handleUrlIntake()');
  assert.equal(big.texts()[0].length, 20000);
  assert.ok(big.toasts.some(t => /saved the first 20,000 characters/.test(t.message)), 'long text is reported');

  const full = encode('가나');                                 // %EA%B0%80%EB%82%98
  const cut = loadClip({ search: '?add=' + full.slice(0, full.length - 10) });   // ends in a dangling %8
  cut.run('handleUrlIntake()');
  assert.equal(cut.texts().length, 1, 'what arrived is still saved');
  assert.ok(cut.toasts.some(t => /cut short/.test(t.message) && /Paste from clipboard/.test(t.message)), 'and flagged, pointing to the long-text route');
});

test('?add= keeps a plus sign as a plus sign, whether or not the Shortcut encoded it (phone numbers), while %20 stays a space', T, () => {
  const phone = '+82 10-1234-5678';
  for (const search of [
    '?add=' + encodeURIComponent(phone),                    // URL Encode wrote %2B82%2010-1234-5678
    '?add=+82%2010-1234-5678',                              // URL Encode left the + bare
    '?add=%2B82%2010-1234-5678',
  ]) {
    const h = loadClip({ search });
    h.run('handleUrlIntake()');
    assert.deepEqual(h.texts(), [phone], search);
  }
  const labelled = loadClip({ search: '?add=x&label=A+B%20C' });
  labelled.run('handleUrlIntake()');
  assert.equal(labelled.run('state.items[0].label'), 'A+B C');
});

test('the two addresses: the automatic one ends in ?add=, the long-text one in ?paste=1', T, () => {
  const h = loadClip();
  assert.equal(h.run('appUrl()'), 'https://example.test/clip/?add=');
  assert.equal(h.run('pasteShortcutUrl()'), 'https://example.test/clip/?paste=1');
});

// ── Only the first few characters saved (2026-11-30): a Shortcut that sends text without URL Encode ──────
// What reaches the page: the browser writes spaces and Korean as %XX but leaves a bare & and # alone.
const clipsFrom = h => Array.from(h.run('state.items.map(i => [i.text, i.pinned, i.label])'), row => Array.from(row));
const intakeOf = (search, hash = '') => {
  const h = loadClip({ search });
  h.context.location.hash = hash;
  h.run('handleUrlIntake()');
  return h;
};

for (const [name, search, hash, expected] of [
  ['a bare &', '?add=Tom%20&%20Jerry%20show', '', 'Tom & Jerry show'],
  ['a link with its own query string', '?add=https://example.com/a?x=1&y=2', '', 'https://example.com/a?x=1&y=2'],
  ['a link with a query string and a fragment', '?add=https://example.com/a?x=1&y=2', '#part', 'https://example.com/a?x=1&y=2#part'],
  ['a bare #', '?add=Room%20', '#402%20floor', 'Room #402 floor'],
  ['text that starts with #', '?add=', '#hashtag', '#hashtag'],
  ['a trailing &', '?add=R&', '', 'R&'],
  ['paste=1 inside the text', '?add=x&paste=1', '', 'x&paste=1'],
  ['pin=1 inside text that also has a bare &', '?add=a&b&pin=1', '', 'a&b&pin=1'],
  ['+ and a stray % next to a bare &', '?add=1+1&100%zz', '', '1+1&100%zz'],
]) {
  test('?add= keeps the whole unencoded text and says why: ' + name, T, () => {
    const h = intakeOf(search, hash);
    assert.deepEqual(clipsFrom(h), [[expected, false, '']]);
    assert.equal(h.sheetOpen(), false);
    assert.deepEqual(h.replaced, ['/clip/'], 'query and fragment are both consumed');
    assert.ok(h.toasts.some(t => t.kind === 'warn' && /without URL Encode/.test(t.message)));
  });
}

test('?add= keeps a bare # at the very end of the address', T, () => {
  const h = loadClip({ search: '?add=C' });
  h.context.location.href = 'https://example.test/clip/?add=C#';
  h.run('handleUrlIntake()');
  assert.deepEqual(h.texts(), ['C#']);
});

test('?add= pin= and label= still work before and after an encoded text, and before an unencoded one', T, () => {
  assert.deepEqual(clipsFrom(intakeOf('?pin=1&label=work&add=a%26b')), [['a&b', true, 'work']]);
  assert.deepEqual(clipsFrom(intakeOf('?add=a%26b%23c&label=work&pin=1')), [['a&b#c', true, 'work']]);
  assert.deepEqual(clipsFrom(intakeOf('?pin=1&add=a&b')), [['a&b', true, '']]);
  const clean = intakeOf('?add=a%26b%23c&pin=1');
  assert.equal(clean.toasts.some(t => /URL Encode/.test(t.message)), false, 'encoded text raises no warning');
});

test('?add= says how many characters were saved, also for a duplicate', T, () => {
  const one = intakeOf('?add=x');
  assert.deepEqual(one.toasts.map(t => t.message), ['Saved · 1 character.']);
  one.context.location.search = '?add=x';
  one.run('handleUrlIntake()');
  assert.equal(one.toasts.at(-1).message, 'Already had this — moved it to the top · 1 character.');
});

test('the test line reports whether the whole text arrived', T, () => {
  const line = loadClip().run('TEST_LINE');
  const pass = intakeOf('?add=' + encodeURIComponent(line));
  assert.deepEqual(pass.texts(), [line]);
  assert.ok(pass.toasts.some(t => /^Test passed/.test(t.message)));

  // Without URL Encode, Shortcuts delivers only what precedes the first space / new line.
  for (const cut of ['테스트', '테스트 clip ', line.split('\n')[0]]) {
    const failed = intakeOf('?add=' + encodeURIComponent(cut));
    assert.ok(failed.toasts.some(t => t.kind === 'warn' && /^Test incomplete/.test(t.message)), JSON.stringify(cut));
  }
  for (const other of ['테스트 clip & 100% + 한글', '테스트 결과 정리', 'Hello']) {
    const quiet = intakeOf('?add=' + encodeURIComponent(other));
    assert.equal(quiet.toasts.some(t => /^Test /.test(t.message)), false, other);
  }
});

test('an address cut down to a bare ?add still says nothing arrived and is cleared', T, () => {
  for (const search of ['?add', '?add&pin=1']) {
    const h = intakeOf(search);
    assert.deepEqual(h.texts(), [], search);
    assert.ok(h.toasts.some(t => /^Nothing to add/.test(t.message)), search);
    assert.deepEqual(h.replaced, ['/clip/']);
  }
  assert.deepEqual(intakeOf('?address=1').replaced, [], 'other parameters are not an intake');
});

test('only pin=0 / pin=1 count as an option; anything else stays in the text; many options parse quickly', T, () => {
  assert.deepEqual(clipsFrom(intakeOf('?add=Wifi&pin=1234')), [['Wifi&pin=1234', false, '']]);
  const started = Date.now();
  intakeOf('?add=x' + '&pin=1'.repeat(30000));
  assert.ok(Date.now() - started < 1000, 'linear in the number of trailing options');
});

test('?add=...&pin=1 with a full pin list saves the text unpinned instead of dropping it', T, () => {
  const h = loadClip();
  h.run(`for (let i = 0; i < CONFIG.maxPinned; i++) addItem('clip', 'p' + i, { pinned: true })`);
  h.context.location.search = '?add=keep%20me&pin=1';
  h.run('handleUrlIntake()');
  assert.deepEqual(Array.from(h.run(`state.items.filter(i => i.text === 'keep me').map(i => i.pinned)`)), [false]);
  assert.ok(h.toasts.some(t => /Saved without pinning/.test(t.message)));
});

test('?add= keeps the text on screen and the address in place when saving fails', T, () => {
  const h = loadClip({ search: '?add=precious%20text&label=desk' });
  h.run(`['edit-text', 'edit-label', 'edit-pinned'].forEach(id => { el[id] = __fakeNode(); }); updateEditCount = () => {};`);
  h.context.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  h.run('handleUrlIntake()');
  assert.deepEqual(h.texts(), []);
  assert.deepEqual(h.replaced, [], 'the address still holds the text, so a reload retries');
  assert.deepEqual(Array.from(h.editorCalls[0]), ['clip', null]);
  assert.equal(h.node('edit-text').value, 'precious text');
  assert.equal(h.node('edit-label').value, 'desk');
});

test('the length limits never leave half an emoji behind', T, () => {
  const h = loadClip({ search: '?add=' + encodeURIComponent('b'.repeat(19999) + '😀tail') + '&label=' + encodeURIComponent('a'.repeat(39) + '😀') });
  h.run('handleUrlIntake()');
  assert.equal(h.texts()[0], 'b'.repeat(19999));
  assert.equal(h.run('state.items[0].label'), 'a'.repeat(39));
});

test('a link ending in &label= or &pin=1 that arrives unencoded is kept whole', T, () => {
  for (const link of ['https://e.com/a?x=1&label=foo', 'https://e.com/a?x=1&pin=1']) {
    const h = intakeOf('?add=' + link);
    assert.deepEqual(clipsFrom(h), [[link, false, '']]);
    assert.ok(h.toasts.some(t => /without URL Encode/.test(t.message)));
  }
  assert.deepEqual(clipsFrom(intakeOf('?add=plain&pin=1')), [['plain', true, '']]);
});

test('once the editor saves a text whose intake failed, the address is cleared so a reload cannot add it again', T, () => {
  const h = loadClip({ search: '?add=retry%20me' });
  h.run(`['edit-text', 'edit-label', 'edit-pinned'].forEach(id => { el[id] = __fakeNode(); }); updateEditCount = () => {};`);
  const setItem = h.context.localStorage.setItem;
  h.context.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  h.run('handleUrlIntake()');
  h.run('saveEditor()');
  assert.deepEqual(h.replaced, [], 'still failing: the address stays');
  h.context.localStorage.setItem = setItem;
  h.run('saveEditor()');
  assert.deepEqual(h.texts(), ['retry me']);
  assert.deepEqual(h.replaced, ['/clip/']);
});

// ── Very long runs (confirmed on iPhone 2026-11-30): the Shortcut breaks them with %00, Clip removes it ──
// What the recipe sends: URL Encode, then Replace Text ([^%]{100}) -> $1%00 with Regular Expression on.
const shortcutAddress = text => {
  const h = loadClip();
  return encodeURIComponent(text).replace(new RegExp(h.run('BREAK_FIND'), 'g'), h.run('BREAK_REPLACE'));
};

for (const [name, text] of [
  ['400 letters after Korean', '시험 ' + 'a'.repeat(400) + ' 끝'],
  ['a long link token', 'https://example.com/?t=' + 'Ab3-_.'.repeat(900) + '&u=1#x'],
  ['a literal %00 and 100% typed by the user', 'a %00 b 100% ' + 'z'.repeat(250)],
  ['Korean, emoji, new lines', '가나다 😀\n'.repeat(300)],
]) {
  test('?add= from the Replace Text recipe restores the exact text: ' + name, T, () => {
    const address = shortcutAddress(text);
    assert.ok(!/[^%]{103}/.test(address), 'no unbroken stretch is left in the address');
    const h = intakeOf('?add=' + address);
    assert.deepEqual(h.texts(), [text]);
    assert.equal(h.toasts.some(t => t.kind === 'warn'), false);
  });
}

test('the test line passes only when all of it arrives, long run included', T, () => {
  const line = loadClip().run('TEST_LINE');
  assert.ok(intakeOf('?add=' + shortcutAddress(line)).toasts.some(t => /^Test passed/.test(t.message)));
  // Without the Replace Text step the phone keeps only the text before the long run.
  for (const cut of [line.slice(0, line.indexOf(' aaaa')), '테스트 clip & 100% + 한글 #1 (a']) {
    assert.ok(intakeOf('?add=' + encodeURIComponent(cut)).toasts.some(t => /^Test incomplete/.test(t.message) && /Replace Text/.test(t.message)), cut);
  }
  const old = intakeOf('?add=' + encodeURIComponent('테스트 clip & 100% + 한글 #1 (a) "b" [c] 끝.\n둘째 줄'));
  assert.equal(old.toasts.some(t => /^Test /.test(t.message)), false);
});

test('punctuation an encoder leaves bare is followed by a marker and restored', T, () => {
  const h = loadClip();
  const sent = "Hello.world.(a)!".replace(new RegExp(h.run('BREAK_FIND'), 'g'), h.run('BREAK_REPLACE'));
  assert.ok(sent.endsWith('!%00'), 'the address no longer ends in punctuation');
  assert.deepEqual(intakeOf('?add=' + sent).texts(), ['Hello.world.(a)!']);
});

test('invisible marker characters saved by an older build are removed on load, on add and on import', T, () => {
  const nul = String.fromCharCode(0);
  const h = loadClip();
  h.context.localStorage.setItem('clip.v1', JSON.stringify({ items: [{ id: 'x', text: 'aa' + nul + 'bb' }] }));
  h.run('loadState()');
  assert.deepEqual(h.texts(), ['aabb']);
  h.context.__text = 'cc' + nul + 'dd';
  h.run("addItem('clip', __text, {})");
  assert.ok(h.texts().includes('ccdd'));
});

test('a Replace Text step placed before URL Encode is reported by the test line', T, () => {
  const h = loadClip();
  const wrong = h.run('TEST_LINE').replace(new RegExp(h.run('BREAK_FIND'), 'g'), h.run('BREAK_REPLACE'));
  const seen = intakeOf('?add=' + encodeURIComponent(wrong));
  assert.ok(seen.toasts.some(t => /Replace Text must come after URL Encode/.test(t.message)));
});
