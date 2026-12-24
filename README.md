# FactCheck Agent

A web application that automatically verifies factual claims found inside PDF documents.

Upload a PDF, and the system will:

* Extract important factual claims
* Search the live web for supporting evidence
* Verify whether each claim is accurate
* Flag misleading or outdated information
* Provide corrected facts when available

This project was built as part of a Product Management Trainee assessment focused on AI-powered fact verification.

## Live Demo

🌐 https://check-facts.vercel.app/

## GitHub Repository

📂 https://github.com/shobhit7781/Check-Facts

## Problem Statement

Marketing reports, research documents, business presentations, and AI-generated content often contain:

* Outdated statistics
* Incorrect percentages
* Wrong dates
* Hallucinated AI outputs
* Misleading factual claims

Manually checking every statement is time-consuming.

FactCheck Agent acts as a verification layer that automatically checks claims against current information available on the web.

## Features

### PDF Upload

Upload any PDF document through a simple web interface.

### Automatic Claim Extraction

The system identifies verifiable claims such as:

* Statistics
* Percentages
* Financial figures
* Dates
* Technical facts
* Company-related information

### Live Fact Verification

Each extracted claim is verified using real-time web search.

### Smart Classification

#### ✅ Verified

The claim matches reliable current information.

#### ⚠️ Inaccurate

The claim is partially correct but contains outdated or incorrect values.

#### ❌ False

Reliable sources contradict the claim.

#### ❔ Couldn't verify

Not enough evidence was found, or the check itself failed. This is never counted as False.

### Correct Fact Suggestions

When a claim is inaccurate or false, the system attempts to provide the latest verified information.

### Interactive Results Dashboard

Users receive:

* Every claim listed as soon as it is found, then marked as each check finishes
* The PDF's own pages, with each claim marked where it appears and a note beside it
* Verdict, explanation and corrected fact
* Links to sources, with a label on any that could not be confirmed in the search record
* A downloadable HTML report

## How It Works

### Step 1: Upload PDF

The user uploads a PDF document.

### Step 2: Extract Text

PDF.js extracts text directly in the browser.

### Step 3: Identify Claims

GPT-OSS 120B (on Groq) identifies important factual claims from the document.

### Step 4: Verify Claims

GPT-OSS 120B checks each claim using Groq's built-in browser search. If the search fails, the claim is marked "Couldn't verify" rather than answered from memory.

### Step 5: Generate Report

The application returns a structured report containing:

* Verified claims
* Inaccurate claims
* False claims
* Claims that couldn't be verified
* Correct facts and sources

## Technology Stack

### Frontend

* HTML
* CSS
* Vanilla JavaScript
* PDF.js

### AI Models

* `openai/gpt-oss-120b` on Groq, for claim extraction and verification
* Groq browser search

The model name is set once, in `api/_groq.js`.

### Deployment

* Vercel

## Project Structure

```text
Check-Facts/
│
├── index.html
├── styles.css
├── app.js            the page: file choice, checking, results
├── proof.js          reads the PDF and finds claims on its pages
├── api/
│   ├── _groq.js      shared Groq client, limits and error handling
│   ├── extract.js    finds claims in text
│   └── verify.js     checks one claim with web search
├── test/             run with `npm test`
├── package.json
└── README.md
```

## Running Locally

### Clone Repository

```bash
git clone https://github.com/shobhit7781/Check-Facts.git
cd Check-Facts
```

### Install Vercel CLI

```bash
npm install -g vercel
```

### Add Environment Variable

Create a `.env` file:

```env
GROQ_API_KEY=your_groq_api_key
```

### Start Development Server

```bash
vercel dev
```

Open:

```text
http://localhost:3000
```

## Deployment

The application is deployed on Vercel.

### Deployment Steps

1. Push project to GitHub.
2. Import repository into Vercel.
3. Add `GROQ_API_KEY` as an Environment Variable.
4. Deploy.

The application will be available through a public URL.

## Example Workflow

### Input PDF Claim

> Twitter has 330 million monthly active users.

### Output

**Verdict:** Inaccurate

**Explanation:** Current reporting methods differ and this statistic is no longer considered accurate.

**Correct Fact:** X primarily reports monetizable daily active users rather than monthly active users.

## Assessment Requirements Covered

* ✅ PDF Upload Interface
* ✅ Automated Claim Extraction
* ✅ Live Web Verification
* ✅ Verified / Inaccurate / False Classification
* ✅ Correct Fact Suggestions
* ✅ Public Deployment
* ✅ GitHub Repository
* ✅ User-Friendly Interface

## Known Limitations

* The application checks up to 10 claims per document.
* Only the first 48,000 characters of a document are read. The app says so when it stops early.
* Scanned PDFs need OCR first, because they contain no text.
* Groq rate limits can make a check pause between claims.
* Verification quality depends on available web sources.
* Some specialized claims may require manual review.

## Future Improvements

* Confidence scores for claims
* Support for DOCX and web URLs
* Bulk document processing
* Overall document trust score

## Author

**Shobhit Arora**

GitHub: https://github.com/shobhit7781/Check-Facts

Live Application: https://check-facts.vercel.app/

Built using Groq, PDF.js, JavaScript, and Vercel.
