# FactCheck Agent

Upload a PDF and get it back marked up. FactCheck Agent finds the factual claims in a document, checks each one against the live web, and marks the result on your own pages, with the correction and its sources in the margin.

**Live app:** https://check-facts.vercel.app/

Built as part of a Product Management Trainee assessment on AI-powered fact verification.

## Why

Reports, presentations and AI-written content often carry outdated statistics, wrong dates and invented figures. Checking every statement by hand is slow. FactCheck Agent does the first pass and shows its evidence, so a person can review the result quickly.

## What it does

- Finds the 5 most important checkable claims in a PDF
- Searches the web for evidence for and against each one
- Draws a mark over each claim on the PDF page, with a note beside it
- Shows the correct fact, the sources and the sentence each verdict relies on
- Updates claim by claim as it works, and can be stopped at any time
- Downloads your PDF with the marks drawn on it and the notes in an added margin, or the results as a single HTML page

### Verdicts

| Verdict | Meaning | Mark |
| --- | --- | --- |
| Verified | Reliable sources support it | Green underline |
| Inaccurate | Partly right, but a figure or detail is wrong or out of date | Ochre wavy line |
| False | Reliable sources contradict it | Red strike |
| Couldn't verify | Not enough evidence, conflicting checks, or the check failed | Grey dashes |

A failed check is never reported as False.

## How it works

1. **Read.** PDF.js extracts the text in the browser. The PDF file itself is not uploaded, only its text.
2. **Find claims.** GPT-OSS 120B picks out claims that can be checked publicly and rates how much each one matters. Near-duplicates are dropped, and so are quotes with figures that aren't in the text.
3. **Research.** GPT-OSS 120B searches the web and collects quoted evidence. It also sees the text around the claim and the document's details, so a figure can be judged for the year it refers to.
4. **Judge.** GPT-OSS 20B rules on that evidence alone, without searching and without seeing the first verdict.
5. **Decide.** Plain code compares the two. A verdict needs a quote that backs it and agreement between both models that the claim is right or wrong. "Verified" also needs matching figures. Quotes that aren't on the pages the model opened are ignored. Anything else becomes "Couldn't verify".

If the judge is unavailable, the first verdict is shown with a note that it wasn't double-checked. Sources that don't appear in the search record are labelled, because AI models can invent links.

## Technology

- HTML, CSS and JavaScript, with no framework or build step
- [PDF.js](https://mozilla.github.io/pdf.js/) to read and draw PDFs
- [Groq](https://groq.com/) for `openai/gpt-oss-120b`, `openai/gpt-oss-20b` and browser search
- Vercel for hosting and serverless functions

## Project structure

```text
index.html          the page
styles.css
app.js              choosing a file, running checks, showing results
proof.js            reads the PDF and finds claims on its pages
markup.js           Draws the marks and notes onto a copy of the PDF
api/
  extract.js        POST /api/extract: finds claims in text
  verify.js         POST /api/verify: checks one claim
  _check.js         the fact-checking method
  _groq.js          Groq client, request limits and error handling
eval/
  claims.json       100 claims with known answers
  run.js            measures accuracy against them
test/
  algorithm.test.js
```

The model names are set in `api/_groq.js`.

## Run it locally

You need Node.js 20 or later and a [Groq API key](https://console.groq.com/keys).

```bash
git clone https://github.com/shobhit7781/Check-Facts.git
cd Check-Facts
npm install -g vercel
```

Create a file called `.env`. Git ignores it, so the key stays off GitHub.

```env
GROQ_API_KEY=your_groq_api_key
```

Then start the app and open http://localhost:3000:

```bash
vercel dev
```

## Tests

```bash
npm test                # checks the logic, with no network or key needed
npm run eval            # all 100 known claims; takes several days of the free quota
npm run eval -- 10      # runs only the first 10
```

`npm run eval` reports the percentage correct, how many true claims were called wrong, and how many wrong claims were called verified. It needs the key in `.env` and uses your Groq quota.

## Deploy

1. Import the GitHub repository into Vercel.
2. Add `GROQ_API_KEY` under **Settings → Environment Variables**.
3. Deploy. After changing the key, redeploy for it to take effect.

## Staying within Groq's free plan

Groq's free plan gives each model 200,000 tokens a day, shared by everyone using the site. Checking a claim takes roughly 9,000 to 15,000 of them, so these limits apply:

| Limit | Value | Set in |
| --- | --- | --- |
| Words per PDF | 3,000 | `MAX_WORDS` in `proof.js` |
| Claims per PDF | 5 | `MAX_CLAIMS` in `app.js` |
| Points per visitor per day | 54, about 3 PDFs | `MAX_PER_DAY` in `api/_groq.js` |

When the main model's allowance runs out, the second model takes over. The visitor limit is kept in memory, so it is approximate; a strict one would need a shared store such as Upstash.

## Limitations

- Verdicts are made by AI and can be wrong. Read the sources before relying on one.
- A PDF can have up to 3,000 words. Longer ones are refused before anything is sent.
- Scanned PDFs have no text, so they need OCR first.
- Private facts, such as a company's internal results, usually can't be verified.
- Document text is sent to Groq, so avoid confidential files.
- Claims in Arabic or Hebrew usually can't be placed on the page, so they are listed separately. Marks in Hindi and similar scripts can be slightly off.
- Password-protected PDFs can't be checked.
- Groq's rate limits can pause a check. Each claim takes two requests, or a few more when Groq returns a malformed answer.

## Ideas for later

- Word documents and web pages
- Checking several documents at once
- An overall score for a document

## Author

Shobhit Arora ([shobhit7781](https://github.com/shobhit7781))
