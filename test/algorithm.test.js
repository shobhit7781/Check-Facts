import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK, MAX_CHUNKS, joinItems, locate, passage, splitText } from '../proof.js';
import { findAnswer, listSources } from '../api/verify.js';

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
