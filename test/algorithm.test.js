import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK, MAX_CHUNKS, joinItems, locate, passage, pickClaims, sameClaim, splitText } from '../proof.js';
import { decide, findAnswer, listSources, numbersClash } from '../api/_check.js';
import { cleanClaims } from '../api/extract.js';

const found = (quote, text) => {
  const at = locate(quote, [text]);
  return at && text.slice(at.start, at.end);
};

test('finds quotes despite differences in typography', () => {
  assert.equal(found("the company's revenue", 'In 2020 the company’s revenue rose'), 'the company’s revenue');
  assert.equal(found('The wall fell', 'when the wall fell'), 'the wall fell');
  assert.equal(found('established in 1901', 'was estab- lished in 1901.'), 'estab- lished in 1901');
  assert.equal(found('final figure', 'the ﬁnal ﬁgure'), 'ﬁnal ﬁgure');
});

test('keeps currency and percent signs, and does not match inside a number', () => {
  assert.equal(found('$40 million', 'cost $40 million'), '$40 million');
  assert.equal(found('rose 14%', 'sales rose 14% again'), 'rose 14%');
  assert.equal(found('1991', 'serial 119915'), null);
  assert.equal(found('nothing like it', 'some text'), null);
});

test('a repeated phrase matches the copy in its own part', () => {
  const pages = ['It grew 5%.', 'Filler.', 'It grew 5%.'];
  assert.equal(locate('grew 5%', pages, 1).page, 2);
  assert.equal(locate('Filler', pages, 2).page, 1);
});

test('joined text maps back to its items', () => {
  const { text, from } = joinItems([{ str: 'Mount  Ever', hasEOL: true }, { str: 'est' }]);
  assert.equal(text, 'Mount Ever est');
  assert.equal(from.length, text.length);
  assert.deepEqual(from[text.indexOf('est')], [1, 0]);
});

test('long text is split without loss and reports where it stopped', () => {
  const pages = Array.from({ length: 40 }, () => 'A short sentence. '.repeat(110).trim());
  const { parts, complete, lastPage } = splitText(pages);
  assert.equal(parts.length, MAX_CHUNKS);
  assert.ok(parts.every((p) => p.text.length <= CHUNK));
  assert.ok(pages.join('\n').startsWith(parts.map((p) => p.text).join('')));
  assert.equal(complete, false);
  assert.ok(lastPage > 20 && lastPage < 30);
  assert.equal(splitText(['Short.']).complete, true);
});

test('passage trims cleanly', () => {
  const text = `${'before '.repeat(40)}CLAIM${' after,'.repeat(40)}`;
  const at = text.indexOf('CLAIM');
  const p = passage(text, at, at + 5);
  assert.equal(p.quote, 'CLAIM');
  assert.match(p.before, /^…before/);
  assert.match(p.after, /after…$/);
});

test('reads the verdict out of a noisy reply', () => {
  const reply = 'snippet {junk} {"a":1} {"verdict":"false","sources":[{"url":"u"}]} done';
  assert.equal(findAnswer(reply).verdict, 'False');
  assert.equal(findAnswer('{"verdict":"<img>"}'), null);
  assert.equal(findAnswer('{"verdict":"Verified"'), null);
});

test('only pages in the search record count as confirmed', () => {
  const confirmed = (url, trace) => listSources([{ url }], trace)[0].confirmed;
  assert.ok(confirmed('https://www.a.org/x/', [{ output: 'see https://a.org/x.' }]));
  assert.ok(confirmed('https://a.org/Paris_(city)', [{ url: 'https://a.org/Paris_(city)' }]));
  assert.ok(!confirmed('https://a.org/wiki/Par', [{ url: 'https://a.org/wiki/Paris' }]));
  assert.ok(!confirmed('https://a.org/', [{ url: 'https://a.org/wiki/Paris' }]));
  assert.ok(!confirmed('https://a.org/x', undefined));
  assert.deepEqual(listSources([{ url: 'javascript:alert(1)' }, { url: 'nope' }, null], []), []);
});

const source = (stance, url = 'https://a.org/x', quote = 'It is so.') => ({ url, title: 'A', quote, stance, confirmed: true });
const ruling = (verdict, extra) => ({ verdict, kind: 'none', claimed: null, found: null, ...extra });
const both = [source('supports'), source('supports', 'https://b.org/y')];
const against = [source('contradicts'), source('contradicts', 'https://b.org/y')];

test('a verdict stands only when evidence and both checks agree', () => {
  const agreed = decide({ verdict: 'Verified', explanation: 'Yes.' }, ruling('Verified'), both);
  assert.equal(agreed.verdict, 'Verified');
  assert.equal(agreed.caveat, '');
  assert.equal(decide({ verdict: 'False', correct_fact: 'B.' }, ruling('False'), against).correctFact, 'B.');
  assert.equal(decide({ verdict: 'False' }, ruling('Verified'), against).verdict, 'Unverified');
  assert.equal(decide({ verdict: 'Verified' }, ruling('Inaccurate'), both).verdict, 'Unverified');
  assert.equal(decide({ verdict: 'False' }, ruling('Unverified'), against).verdict, 'Unverified');
  assert.equal(decide({ verdict: 'False' }, ruling('Inaccurate'), against).verdict, 'Inaccurate');
});

test('no evidence, no verdict', () => {
  assert.equal(decide({ verdict: 'False' }, null, []).verdict, 'Unverified');
  assert.equal(decide({ verdict: 'False' }, ruling('False'), [source('contradicts', undefined, '')]).verdict, 'Unverified');
  assert.equal(decide({ verdict: 'False' }, ruling('False'), both).verdict, 'Unverified');
  assert.equal(decide({ verdict: 'Verified' }, ruling('Verified'), against).verdict, 'Unverified');
});

test('weak spots are disclosed', () => {
  assert.match(decide({ verdict: 'Verified' }, null, both).caveat, /wasn't double-checked/);
  assert.match(decide({ verdict: 'Verified' }, ruling('Verified'), [both[0]]).caveat, /one website/);
});

test('figures that do not match cannot be verified', () => {
  assert.ok(numbersClash({ kind: 'year', claimed: 1991, found: 1989 }));
  assert.ok(numbersClash({ kind: 'quantity', claimed: 900000, found: 470000 }));
  assert.ok(!numbersClash({ kind: 'quantity', claimed: 8700000, found: 8697000 }));
  assert.ok(!numbersClash({ kind: 'quantity', claimed: 5, found: null }));
  const year = ruling('Verified', { kind: 'year', claimed: 1991, found: 1989 });
  assert.equal(decide({ verdict: 'Verified' }, year, both).verdict, 'Unverified');
});

test('important claims come first and near-repeats are dropped', () => {
  const c = (claim, importance) => ({ claim, importance });
  const picked = pickClaims([
    [c('Minor detail about 1 thing', 1), c('Revenue rose 14% in 2023', 5)],
    [c('Revenue rose by 14% in 2023', 5), c('The firm has 300 staff', 4)],
  ], 3);
  assert.deepEqual(picked.map((p) => p.claim), ['Revenue rose by 14% in 2023', 'The firm has 300 staff', 'Minor detail about 1 thing']);
  assert.ok(!sameClaim('Revenue rose 14% in 2023', 'Revenue rose 15% in 2023'));
});

test('claims quoting figures that are not in the text are dropped', () => {
  const kept = cleanClaims([
    { quote: 'sold 1,200 units', claim: 'A sold 1,200 units.', importance: 3 },
    { quote: 'sold 9,999 units', claim: 'A sold 9,999 units.', importance: 5 },
    null,
  ], 'We sold 1,200 units.');
  assert.deepEqual(kept.map((c) => c.quote), ['sold 1,200 units']);
});
