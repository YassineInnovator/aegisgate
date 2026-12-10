// Test corpus for the PII scanner (SPEC Phase 2, P6): what MUST be flagged, and what must NOT.
// scanner.test.ts runs every line, and `npm run try:pii -w @aegisgate/gateway -- corpus` prints them.
// Met a new case (a false positive or a miss)? Add one line here, run the tests, then fix the scanner.
import type { PiiType } from "./scanner.js";

export interface ExpectedFinding {
  type: PiiType;
  /** The exact text the finding must cover. */
  match: string;
  /** IBAN only, and required for IBANs: the expected checksum result. */
  checksumValid?: boolean;
}

export interface FlagCase {
  /** Why this line is here: shown as the test name. */
  why: string;
  text: string;
  /** Internal terms configured for this line (P10). Default: none. */
  internalTerms?: string[];
  /** Every finding, in text order. Nothing else may be flagged. */
  expect: ExpectedFinding[];
}

export interface CleanCase {
  why: string;
  text: string;
  internalTerms?: string[];
}

export const EXAMPLE_1 =
  "Client jean.dupont@acme.fr, IBAN FR76 3000 6000 0112 3456 7890 189, can't download invoices, error 502 since deploy v2.14.";
export const EXAMPLE_2 = "Compare Redis and Memcached for our session cache, with pros and cons.";

export const MUST_FLAG: FlagCase[] = [
  // --- The spec's example 1
  {
    why: "spec example 1: email + IBAN; 502 and v2.14 are not phones",
    text: EXAMPLE_1,
    expect: [
      { type: "email", match: "jean.dupont@acme.fr" },
      { type: "iban", match: "FR76 3000 6000 0112 3456 7890 189", checksumValid: true },
    ],
  },

  // --- P3: emails
  { why: "email: plain", text: "Contact: jean.dupont@acme.fr, thanks.", expect: [{ type: "email", match: "jean.dupont@acme.fr" }] },
  {
    why: "email: +tag and a sub-domain",
    text: "cc a.b+tag@sub.example.co.uk on the ticket",
    expect: [{ type: "email", match: "a.b+tag@sub.example.co.uk" }],
  },
  { why: "email: upper case", text: "SUPPORT@ACME.COM is the shared inbox", expect: [{ type: "email", match: "SUPPORT@ACME.COM" }] },
  {
    why: "email: underscore and dash, .ma domain",
    text: "Écrire à karim_el-amrani@mail.ma demain",
    expect: [{ type: "email", match: "karim_el-amrani@mail.ma" }],
  },
  {
    why: "email: accented letters",
    text: "élodie.martin@exemple.fr a signalé le bug",
    expect: [{ type: "email", match: "élodie.martin@exemple.fr" }],
  },

  // --- P4: IBANs (P7: a wrong checksum is still flagged)
  {
    why: "IBAN: FR with spaces, then a lower-case word",
    text: "Pay to FR76 3000 6000 0112 3456 7890 189 today.",
    expect: [{ type: "iban", match: "FR76 3000 6000 0112 3456 7890 189", checksumValid: true }],
  },
  {
    why: "IBAN: FR without spaces",
    text: "Virement sur FR7630006000011234567890189.",
    expect: [{ type: "iban", match: "FR7630006000011234567890189", checksumValid: true }],
  },
  {
    why: "IBAN: written in lower case",
    text: "iban fr76 3000 6000 0112 3456 7890 189 svp",
    expect: [{ type: "iban", match: "fr76 3000 6000 0112 3456 7890 189", checksumValid: true }],
  },
  {
    why: "IBAN: DE",
    text: "DE89 3704 0044 0532 0130 00 (Germany)",
    expect: [{ type: "iban", match: "DE89 3704 0044 0532 0130 00", checksumValid: true }],
  },
  {
    why: "IBAN: GB, letters in the bank code",
    text: "UK account GB82WEST12345698765432",
    expect: [{ type: "iban", match: "GB82WEST12345698765432", checksumValid: true }],
  },
  {
    why: "IBAN: MA, 6 full groups, then a lower-case word",
    text: "RIB MA64 0115 1900 0001 2050 0053 4921 today",
    expect: [{ type: "iban", match: "MA64 0115 1900 0001 2050 0053 4921", checksumValid: true }],
  },
  {
    why: "IBAN: MA, then an upper-case word that must not be swallowed",
    text: "IBAN MA64 0115 1900 0001 2050 0053 4921 URGENT",
    expect: [{ type: "iban", match: "MA64 0115 1900 0001 2050 0053 4921", checksumValid: true }],
  },
  {
    why: "IBAN: one wrong digit is still flagged (P7), checksumValid false",
    text: "IBAN FR76 3000 6000 0112 3456 7890 188",
    expect: [{ type: "iban", match: "FR76 3000 6000 0112 3456 7890 188", checksumValid: false }],
  },

  // --- P5: phones
  { why: "phone: FR mobile, spaces", text: "Call me at 06 12 34 56 78 please.", expect: [{ type: "phone", match: "06 12 34 56 78" }] },
  { why: "phone: FR mobile, dots", text: "Tél 06.12.34.56.78", expect: [{ type: "phone", match: "06.12.34.56.78" }] },
  { why: "phone: FR mobile, dashes", text: "Tel: 06-12-34-56-78", expect: [{ type: "phone", match: "06-12-34-56-78" }] },
  { why: "phone: FR mobile, no separators", text: "sms au 0612345678", expect: [{ type: "phone", match: "0612345678" }] },
  { why: "phone: MA landline", text: "Agence Casa: 05 22 12 34 56", expect: [{ type: "phone", match: "05 22 12 34 56" }] },
  { why: "phone: +33 with spaces", text: "Call +33 6 12 34 56 78 now", expect: [{ type: "phone", match: "+33 6 12 34 56 78" }] },
  { why: "phone: +33 compact", text: "WhatsApp +33612345678", expect: [{ type: "phone", match: "+33612345678" }] },
  { why: "phone: +212 (Morocco)", text: "Mobile +212 6 61 23 45 67", expect: [{ type: "phone", match: "+212 6 61 23 45 67" }] },
  { why: "phone: 00 prefix", text: "Depuis l'étranger: 0033 6 12 34 56 78", expect: [{ type: "phone", match: "0033 6 12 34 56 78" }] },
  { why: "phone: +1 (US)", text: "US office +1 415 555 0123", expect: [{ type: "phone", match: "+1 415 555 0123" }] },

  // --- P9: card numbers (Luhn valid)
  { why: "card: Visa, spaces", text: "Card 4111 1111 1111 1111 declined.", expect: [{ type: "card", match: "4111 1111 1111 1111" }] },
  { why: "card: Mastercard, dashes", text: "MC 5555-5555-5555-4444 expired", expect: [{ type: "card", match: "5555-5555-5555-4444" }] },
  { why: "card: Amex, 15 digits", text: "Amex 378282246310005 on file", expect: [{ type: "card", match: "378282246310005" }] },
  {
    why: "card: then its CVV, which must not hide it",
    text: "Card 4111 1111 1111 1111 123, exp 12/27",
    expect: [{ type: "card", match: "4111 1111 1111 1111" }],
  },
  {
    why: "card: dashes, then more digits",
    text: "Pay 4111-1111-1111-1111-12 now",
    expect: [{ type: "card", match: "4111-1111-1111-1111" }],
  },
  {
    why: "card: then a phone number, both found",
    text: "MC 5555 5555 5555 4444 05 22 12 34 56",
    expect: [
      { type: "card", match: "5555 5555 5555 4444" },
      { type: "phone", match: "05 22 12 34 56" },
    ],
  },
  {
    why: "card: two in a row, one space apart",
    text: "4111 1111 1111 1111 5555 5555 5555 4444",
    expect: [
      { type: "card", match: "4111 1111 1111 1111" },
      { type: "card", match: "5555 5555 5555 4444" },
    ],
  },

  // --- P10: internal terms
  {
    why: "internal term: whole words, any case",
    text: "What is the status of project falcon?",
    internalTerms: ["Project Falcon"],
    expect: [{ type: "internal_term", match: "project falcon" }],
  },
  {
    why: "internal term: a domain, sub-domains included",
    text: "db01.acme.internal is down",
    internalTerms: ["acme.internal"],
    expect: [{ type: "internal_term", match: "acme.internal" }],
  },

  // --- Several findings, overlaps
  {
    why: "several types, reported in text order",
    text: "Card 4111 1111 1111 1111, mail a@b.fr, call 0612345678.",
    expect: [
      { type: "card", match: "4111 1111 1111 1111" },
      { type: "email", match: "a@b.fr" },
      { type: "phone", match: "0612345678" },
    ],
  },
  {
    why: "an email containing an internal term counts once, as an email",
    text: "Write to ops@acme.internal",
    internalTerms: ["acme.internal"],
    expect: [{ type: "email", match: "ops@acme.internal" }],
  },
];

export const MUST_NOT_FLAG: CleanCase[] = [
  { why: "spec example 2", text: EXAMPLE_2 },
  { why: "HTTP code and version", text: "error 502 since deploy v2.14" },
  { why: "HTTP code and a path", text: "HTTP 404 on /api/invoices" },
  { why: "ISO date and time", text: "2026-12-02 03:00" },
  { why: "FR date and time", text: "12/02/2026 at 14:30" },
  { why: "three-part version", text: "deploy v2.14.3 to staging" },
  { why: "version starting with 0, port", text: "Ollama 0.14.0 on port 11434" },
  { why: "ticket number and PID", text: "ticket #4521, PID 26988" },
  { why: "percentages", text: "uptime 99.95% over 30 days" },
  { why: "ops log line", text: "CPU hit 95% at 03:00 on api-01" },
  { why: "npm scope looks like an email start", text: "npm install @types/node" },
  { why: "starts like an IBAN, but no digits after", text: "Check id42 user data from prod logs." },
  { why: "16 digits failing Luhn", text: "Ref 4111 1111 1111 1112 declined." },
  { why: "13-digit order number failing Luhn", text: "order 1234567890123 shipped" },
  { why: "millisecond timestamp failing Luhn", text: "timestamp 1733140800000" },
  { why: "internal term inside another word", text: "Falconry is a hobby.", internalTerms: ["falcon"] },
  { why: "no internal terms configured (the default)", text: "Project Falcon kickoff" },
];
