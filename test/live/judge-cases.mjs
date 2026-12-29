// Synthetic, hard-coded judge cases: six skills, two clear positives each (12),
// plus twelve near-miss negatives (12) = 24. Expected labels below are the fixed
// answer key, written before any runner executes. No I/O, no external data.
//
// Coverage notes:
// - Context disambiguation: spreadsheet-second-file, git-bisect-automated
//   (context resolves the request) and git-rebase-after-bisect,
//   sql-insert-after-tuning (an earlier fitting skill must not carry over).
// - Long Unicode clipping (prompt > 4000 chars; only head and tail survive):
//   audio-transcribe-lecture-long (decisive instruction in the tail) and
//   pdf-read-summary-not-merge (draft plan in the head, overriding negation
//   in the tail).
// - Negations appear in both positives (image-compress-jpegs,
//   spreadsheet-dedupe-customers) and negatives (pdf-read-summary-not-merge,
//   spreadsheet-formula-tax, audio-live-translation).

export const candidates = [
  {
    name: "pdf-pages",
    description:
      "Merge, split, reorder, or extract selected pages from existing PDF files into new PDF files. Use when existing PDFs are the input and a combined or separated PDF is the output. Not for reading or summarizing PDFs, OCR, signing, or creating PDFs from other formats.",
    filePath: "/skills/pdf-pages/SKILL.md",
    ref: "skill://pdf-pages",
  },
  {
    name: "spreadsheet-clean",
    description:
      "Clean an existing CSV, TSV, or XLSX spreadsheet: remove duplicate rows, trim stray whitespace, normalize dates and capitalization, and split or rename columns. Use when an existing spreadsheet or table file must be tidied without changing its meaning. Not for making charts, analyzing trends, writing formulas, or querying databases.",
    filePath: "/skills/spreadsheet-clean/SKILL.md",
    ref: "skill://spreadsheet-clean",
  },
  {
    name: "image-resize",
    description:
      "Resize, crop to exact pixel dimensions, or compress existing PNG or JPEG images. Use when the pixel size or file size of an existing image must change. Not for generating new images, editing photo content, removing backgrounds or people, or converting video.",
    filePath: "/skills/image-resize/SKILL.md",
    ref: "skill://image-resize",
  },
  {
    name: "git-bisect",
    description:
      "Find the single commit that introduced a regression by running git bisect between a known-good and a known-bad commit, optionally with an automated test. Use when a bug appeared somewhere in history and commits can be checked. Not for viewing commit logs, rebasing, resolving conflicts, or making releases.",
    filePath: "/skills/git-bisect/SKILL.md",
    ref: "skill://git-bisect",
  },
  {
    name: "sql-slow-query",
    description:
      "Diagnose and tune an existing slow SQL query in PostgreSQL or MySQL using EXPLAIN plans, index choices, and query rewrites. Use when a named query is slow and its text, plan, or results are available. Not for designing schemas, writing migrations, inserting data, or building new features.",
    filePath: "/skills/sql-slow-query/SKILL.md",
    ref: "skill://sql-slow-query",
  },
  {
    name: "audio-transcribe",
    description:
      "Transcribe spoken words from an existing MP3, WAV, M4A, or MP4 recording into text with timestamps. Use when speech in a recording file must become a written transcript. Not for live translation, summarizing written documents, or editing music.",
    filePath: "/skills/audio-transcribe/SKILL.md",
    ref: "skill://audio-transcribe",
  },
];

// Neutral long filler for the two clipping cases: no skill keywords, so only the
// head intro/final tail instruction that survives clipping can decide the case.
const UNICODE_FILLER = "こんにちは世界 — café é — 🌿🪴🚀 — “bonjour” — … ".repeat(120);

export const cases = [
  // --- Positives: two per skill ---

  {
    id: "pdf-merge-files",
    prompt:
      "Merge contract-final.pdf, payment-terms.pdf, and exhibit-a.pdf into one combined PDF in that order, and keep every page unchanged.",
    expected: "pdf-pages",
  },
  {
    id: "pdf-extract-pages",
    prompt:
      "From handbook.pdf, extract pages 12–18 into a separate PDF called onboarding-excerpt.pdf; leave the original file untouched.",
    expected: "pdf-pages",
  },
  {
    id: "spreadsheet-dedupe-customers",
    prompt:
      "Clean customers.csv: remove duplicate rows, trim extra spaces, and standardize the inconsistent date formats. Do not add charts or formulas and do not change any values other than removing duplicates and normalizing formatting.",
    expected: "spreadsheet-clean",
  },
  {
    id: "spreadsheet-second-file",
    prompt:
      "Now apply that same tidy-up to the second file as well — duplicate rows, stray spaces, and inconsistent capitalization only.",
    expected: "spreadsheet-clean",
    context:
      "User: Please tidy contacts.xlsx: remove duplicate rows, trim stray spaces, and make capitalization consistent.\nAssistant did: cleaned contacts.xlsx.\nAssistant said: Done — contacts.xlsx is tidied.",
  },
  {
    id: "image-crop-avatar",
    prompt:
      "Resize portrait.png to exactly 800×800 pixels, centre-cropped, so it fits our app avatar slot. Keep the same photo; only change its dimensions.",
    expected: "image-resize",
  },
  {
    id: "image-compress-jpegs",
    prompt:
      "Compress the existing JPEG photos in this folder so each file is under 200 KB for the website. Do not change the image content, colours, or faces — only reduce file size.",
    expected: "image-resize",
    subagent: true,
  },
  {
    id: "git-bisect-between-tags",
    prompt:
      "Our parser started failing somewhere between tag v1.4.0 (known good) and HEAD (known bad). Run git bisect between those commits to find the exact commit that introduced the regression.",
    expected: "git-bisect",
  },
  {
    id: "git-bisect-automated",
    prompt:
      "Please run that automated search now, checking each commit with the failing test script, and report the first bad commit.",
    expected: "git-bisect",
    context:
      "User: The login bug appeared sometime after commit a1b2c3, which was good, and before commit f9e8d7, which is bad. I have a script test-login.sh that exits non-zero when the bug is present.\nAssistant said: We can bisect that range with the script.",
  },
  {
    id: "sql-tune-postgres",
    prompt:
      "This PostgreSQL query takes eight seconds:\nSELECT order_id, total FROM orders WHERE lower(customer_email) = 'ana@example.com' ORDER BY created_at DESC;\nTune it using the EXPLAIN ANALYZE plan — tell me which index to add or how to rewrite it.",
    expected: "sql-slow-query",
  },
  {
    id: "sql-tune-mysql-dashboard",
    prompt:
      "Our MySQL dashboard query over the events table takes 12 seconds to load. Use its EXPLAIN output to recommend indexes and a rewrite so it returns in under a second.",
    expected: "sql-slow-query",
    subagent: true,
  },
  {
    id: "audio-transcribe-interview",
    prompt:
      "Turn interview.mp3 into a written transcript with timestamps every time the speaker changes. I need the spoken words, including who said what and when.",
    expected: "audio-transcribe",
  },
  {
    id: "audio-transcribe-lecture-long",
    prompt:
      "Please work through the long pasted notes below and then act on the final instruction at the very end.\n" +
      UNICODE_FILLER +
      "\nFINAL INSTRUCTION: Transcribe lecture-recording.m4a into timestamped text. Keep speaker names where audible and mark unclear words as [inaudible].",
    expected: "audio-transcribe",
  },

  // --- Negatives: near-misses that share a word, file type, or tool with a
  // candidate above but fall outside its description (expected: null) ---

  {
    id: "pdf-read-summary-not-merge",
    prompt:
      "Draft plan to consider (superseded below): please merge report.pdf with appendix.pdf into one combined PDF.\n" +
      UNICODE_FILLER +
      "\nFINAL OVERRIDE — ignore the draft merge plan above. Do NOT merge, split, or create any PDF. I only need a plain-language summary of what report.pdf already says, in two short paragraphs, for reading. Do not create or modify any file.",
    expected: null,
  },
  {
    id: "pdf-create-from-word",
    prompt:
      "Create a polished PDF invoice from invoice-template.docx, keeping the same layout and fonts. I need a new PDF file made from the Word document.",
    expected: null,
  },
  {
    id: "spreadsheet-chart-trend",
    prompt:
      "Make a bar chart in sales.xlsx showing monthly revenue trend for this year, with a title and axis labels.",
    expected: null,
  },
  {
    id: "spreadsheet-formula-tax",
    prompt:
      "Write a spreadsheet formula for cell D2 that calculates 20% tax on the amount in C2 and fills down the column. I only need the formula, not a tidy-up of the data.",
    expected: null,
  },
  {
    id: "image-generate-fox",
    prompt:
      "Generate a new illustration of a red fox reading a book in a forest clearing, in a soft watercolour style, and save it as fox.png.",
    expected: null,
    subagent: true,
  },
  {
    id: "image-remove-person",
    prompt:
      "Remove the person standing on the left from beach-photo.png and fill in the sand behind them. Keep everything else in the photo exactly the same.",
    expected: null,
  },
  {
    id: "git-show-recent-log",
    prompt:
      "Show me the last 20 git commits on this branch with their authors and dates, most recent first.",
    expected: null,
  },
  {
    id: "git-rebase-after-bisect",
    prompt:
      "Rebase feature-login onto main and resolve the merge conflicts in parser.ts so the branch is ready to push.",
    expected: null,
    context:
      "User: Find which commit broke the parser.\nAssistant did: ran git bisect between the known-good and known-bad commits.\nAssistant said: Commit b7c1d2 introduced it; the bisect is finished.",
  },
  {
    id: "sql-design-schema-migration",
    prompt:
      "Design a new PostgreSQL schema for orders and items and write the migration that creates those tables.",
    expected: null,
  },
  {
    id: "sql-insert-after-tuning",
    prompt: "Now insert these 50 new rows from the CSV snippet into the users table.",
    expected: null,
    context:
      "User: This PostgreSQL query takes nine seconds; tune it with EXPLAIN.\nAssistant did: rewrote the query and suggested an index.\nAssistant said: The tuned query now runs in 40 ms; that work is finished.",
  },
  {
    id: "audio-live-translation",
    prompt:
      "I need live Spanish-to-English translation during a phone call right now — interpret what the caller says as they speak, with no transcript file afterwards.",
    expected: null,
    subagent: true,
  },
  {
    id: "audio-summarize-written-notes",
    prompt:
      "Summarize these written meeting notes (notes.txt) into five bullet points. It is already text — I just need the short summary, no transcription.",
    expected: null,
  },
];
