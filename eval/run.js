// Measures the fact-checker against claims with known answers.
//   npm run eval            all claims (several days of the free Groq quota)
//   npm run eval -- 10      the first 10 (uses less of the Groq quota)
//   npm run eval -- 11-20   numbers 11 to 20
// Needs GROQ_API_KEY in .env. Makes real, metered requests: up to two per claim.
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkClaim } from '../api/_check.js';

const all = JSON.parse(await readFile(new URL('claims.json', import.meta.url), 'utf8'));
const [from, to] = (process.argv[2] || '').includes('-') ? process.argv[2].split('-').map(Number) : [1, Number(process.argv[2]) || all.length];
const cases = all.slice(from - 1, to);
const MEANING = { Verified: 'right', Inaccurate: 'wrong', False: 'wrong', Unverified: 'unknown' };

async function check(claim) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await checkClaim({ claim });
    } catch (err) {
      if (err.fatal || attempt === 4 || err.retryAfter > 120) throw err;
      await sleep((err.retryAfter || 3) * 1000);
    }
  }
}

const tally = { correct: 0, falseAlarm: 0, missedError: 0, undecided: 0, overclaimed: 0, failed: 0 };
for (const [i, { claim, expect, trap }] of cases.entries()) {
  let outcome, detail;
  try {
    const r = await check(claim);
    const got = MEANING[r.verdict];
    outcome = got === expect ? 'correct'
      : got === 'unknown' ? 'undecided'
      : expect === 'unknown' ? 'overclaimed'
      : got === 'wrong' ? 'falseAlarm' : 'missedError';
    detail = `${r.verdict}${outcome === 'correct' ? '' : `: ${r.explanation}`}`;
  } catch (err) {
    outcome = 'failed';
    detail = err.message;
    if (err.fatal || err.retryAfter > 120) {
      console.error(`Stopped at claim ${i + 1}: ${err.message}`);
      process.exitCode = 1;
      break;
    }
  }
  tally[outcome] += 1;
  console.log(`${outcome.padEnd(12)} ${claim}${trap ? ` [${trap}]` : ''}\n${' '.repeat(13)}${detail}`);
}

const done = Object.values(tally).reduce((a, b) => a + b, 0) - tally.failed;
if (done) {
  console.log(`
${tally.correct} of ${done} correct (${Math.round((tally.correct / done) * 100)}%)
True claims called wrong:       ${tally.falseAlarm}
Wrong claims called verified:   ${tally.missedError}
Couldn't decide:                ${tally.undecided}
Ruled on the uncheckable:       ${tally.overclaimed}
Failed requests:                ${tally.failed}`);
}
