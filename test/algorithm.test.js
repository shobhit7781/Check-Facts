import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK, joinItems, locate, passage, pickClaims, readPages, sameClaim, splitText } from '../proof.js';
import { decide, findAnswer, listSources, matchQuote, numbersClash } from '../api/_check.js';
import { ApiError, isResting, MODEL, route, SECOND_MODEL, withFallback } from '../api/_groq.js';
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

test('text is split without loss', () => {
  const pages = Array.from({ length: 12 }, () => 'A short sentence. '.repeat(110).trim());
  const parts = splitText(pages);
  assert.ok(parts.length > 1 && parts.every((p) => p.text.length <= CHUNK));
  assert.equal(parts.map((p) => p.text).join(''), pages.join('\n'));
  assert.equal(splitText(['Short.']).length, 1);
});

test('documents over the size limit are turned away without reading them all', async () => {
  let read = 0;
  const pdf = (count, text) => ({
    numPages: count,
    getPage: async () => ({ getTextContent: async () => { read += 1; return { items: [{ str: text }] }; } }),
  });
  const page = 'word '.repeat(1000);
  assert.equal((await readPages(pdf(3, page))).tooLong, false);
  read = 0;
  assert.equal((await readPages(pdf(50, page))).tooLong, true);
  assert.equal(read, 4);
  assert.equal((await readPages(pdf(1, '字'.repeat(24_001)))).tooLong, true);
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

const source = (stance, url = 'https://a.org/x', quote = 'It is so.') => ({ url, title: 'A', quote, stance, confirmed: true, match: 'exact', passage: '' });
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

test('a quote counts only if it is on the page it cites', () => {
  const trace = [
    { output: 'L0: URL: https://a.org/x\nL1: The wall fell on 9 November\nL2: 【3†1989】\\[1\\], late in the day.' },
    { output: 'L0: \nL1: URL:\nL2: https://b.org/y\nL3: Apple’s iPhone™ will go on sale this Friday, June 29, at all of its stores.' },
  ];
  const match = (url, quote) => listSources([{ url, quote, stance: 'supports' }], trace)[0].match;
  assert.equal(match('https://a.org/x', 'fell on 9 November 1989, late'), 'exact');
  assert.equal(match('https://a.org/x', 'The wall fell ... late in the day'), 'exact');
  assert.equal(match('https://b.org/y', 'iPhone will go on sale this Friday, June 29'), 'exact');
  assert.equal(match('https://b.org/y', 'iPhone will go on sale this Friday, June 29, at stores.'), 'near');
  assert.equal(match('https://b.org/y', 'iPhone will go on sale this Friday, June 30, at stores.'), false);
  assert.equal(match('https://b.org/y', 'fell on 9 November 1989, late'), false);
  assert.equal(match('https://c.org/never-opened', 'fell on 9 November 1989, late'), false);
  assert.equal(matchQuote('all 1989', 'ball 1989'), false);

  const [fake] = listSources([{ url: 'https://c.org/', quote: 'The wall fell in 1989.', stance: 'supports' }], trace);
  const ruled = decide({ verdict: 'Verified' }, null, [fake]);
  assert.equal(ruled.verdict, 'Unverified');
  assert.equal(ruled.sources[0].quote, '');
});

test('a malformed answer or an exhausted allowance moves to the second model', async () => {
  const asked = [];
  const answer = await withFallback(async (model) => {
    asked.push(model);
    if (model === MODEL) throw new ApiError(502, 'bad', { garbled: true });
    return 'ok';
  });
  assert.equal(answer, 'ok');
  assert.deepEqual(asked, [MODEL, SECOND_MODEL]);
  await assert.rejects(withFallback(async () => { throw new ApiError(503, 'key', { fatal: true }); }), /key/);
  await withFallback(async (model) => {
    if (model === MODEL) throw new ApiError(429, 'daily', { retryAfter: 600 });
  });
  assert.ok(isResting(MODEL) && !isResting(SECOND_MODEL));
});

test('footnote numbers and exponents are kept apart from the words', () => {
  const item = (str, size, y) => ({ str, transform: [size, 0, 0, size, 0, y] });
  const { text } = joinItems([item('Everest', 12, 100), item('12', 8, 104), item(' is tall', 12, 100)]);
  assert.equal(text, 'Everest^12 is tall');
  assert.equal(found('Everest is tall', text), text);
  assert.equal(joinItems([item('10', 12, 100), item('9', 8, 104)]).text, '10^9');
  assert.equal(found('is 8,849 metres tall', 'it is 8,849 metres tall3 today'), 'is 8,849 metres tall');
});

test('finds claims in languages written without spaces', () => {
  assert.equal(found('高さは3776メートル', '富士山の高さは3776メートルです'), '高さは3776メートル');
  assert.equal(found('art', 'the party'), null);
});

test('a quote that drops a "not" is rejected', () => {
  const page = 'the review found that the vaccine does not cause autism in any group that was studied';
  assert.equal(matchQuote('the vaccine ... cause autism', page), false);
  assert.equal(matchQuote('found that the vaccine does cause autism in any group that was studied', page), false);
  assert.equal(matchQuote('the vaccine does not cause autism', page).kind, 'exact');
  assert.equal(matchQuote('in any group ... the vaccine does not', page), false); // wrong order
});

test('corrections may only use figures from the evidence', () => {
  const evidence = [source('contradicts', undefined, 'The bridge is 503 metres long and opened in 1932.')];
  const fact = (correct_fact) => decide({ verdict: 'False', correct_fact }, ruling('False'), evidence).correctFact;
  assert.equal(fact('It is about 500 metres long.'), 'It is about 500 metres long.');
  assert.equal(fact('It is 999 metres long.'), '');
  assert.equal(fact('It opened in 1931.'), '');
});

test('without page text, only visited pages count, and the reader is told', () => {
  const unchecked = (confirmed) => decide({ verdict: 'Verified' }, ruling('Verified'), [{ ...both[0], match: null, confirmed }]);
  assert.equal(unchecked(false).verdict, 'Unverified');
  assert.match(unchecked(true).caveat, /couldn't be compared/);
  assert.match(decide({ verdict: 'Verified' }, ruling('Verified', { independent: false }), both).caveat, /same AI model/);
});

test('a claim that changes the figure in its quote is dropped', () => {
  const text = 'The bridge is 1,503 metres long.';
  assert.equal(cleanClaims([{ quote: 'is 1,503 metres', claim: 'The bridge is 1,530 metres long.' }], text).length, 0);
  assert.equal(cleanClaims([{ quote: 'is 1,503 metres', claim: 'The bridge was 1503 metres long in 2020.' }], text).length, 1);
});

test('hostile text is handled quickly', () => {
  const started = Date.now();
  findAnswer('{'.repeat(3000) + '}'.repeat(3000));
  listSources([{ url: 'https://a.org/x', quote: 'some words to look for' }], [{ output: `URL: https://a.org/x\n【1†${'a'.repeat(60_000)} https://b.org/${'.'.repeat(60_000)}` }]);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
});

test('routes refuse other sites and limit each visitor, even in parallel', async () => {
  const handler = route(3, async () => ({ ok: true }));
  const call = (headers, ip) => new Promise((resolve) => {
    const res = { setHeader() {}, status(s) { this.code = s; return this; }, json() { resolve(this.code); } };
    handler({ method: 'POST', body: {}, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers } }, res);
  });
  assert.equal(await call({ 'sec-fetch-site': 'cross-site' }, '1'), 403);
  assert.equal(await call({ 'content-type': 'application/x-www-form-urlencoded' }, '1'), 415);
  const codes = await Promise.all(Array.from({ length: 20 }, () => call({}, '2')));
  assert.equal(codes.filter((c) => c === 200).length, 18);
});

test('accents match however they are stored, and raised figures are not part of a year', () => {
  assert.equal(found('Sao Tomé cafés', 'in S\u0061\u0303o Tome\u0301 cafe\u0301s today'), 'S\u0061\u0303o Tome\u0301 cafe\u0301s');
  assert.equal(found('fell in 1991', 'It fell in 1991² or so'), 'fell in 1991');
});
