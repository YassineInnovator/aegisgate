// PII scanner (SPEC Phase 2, P1-P10): finds private data with patterns and checksums.
// Local and deterministic: no model, no network. When in doubt it flags (P7):
// a false positive only keeps a request local, a false negative leaks it.
import type { ChatRequest } from "../types.js";

export type PiiType = "email" | "iban" | "phone" | "card" | "internal_term";

/** Where a finding is, never what it is (P8). Positions are string indexes: text.slice(start, end). */
export interface PiiFinding {
  type: PiiType;
  start: number;
  end: number;
  /** IBAN only: whether the mod-97 checksum passed. Flagged either way (P4). */
  checksumValid?: boolean;
}

export interface ScanOptions {
  /** Project code names, internal domains... matched as whole words, case-insensitive (P10). */
  internalTerms?: readonly string[];
}

// No letter, digit or "_" right before or after a match, so "v2.0612345678" or "x4111..." don't count.
const B = String.raw`(?<![\p{L}\p{N}_])`;
const E = String.raw`(?![\p{L}\p{N}_])`;

// P3: local-part@domain.tld
const EMAIL = new RegExp(String.raw`${B}[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}${E}`, "gu");

// P4: 2 letters, 2 check digits, then groups of 4 with optional spaces, and a last group of 1 to 4.
// All upper case or all lower case, so a lower-case word after an IBAN isn't taken as one more group.
const IBAN_UPPER = String.raw`[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?`;
const IBAN = new RegExp(String.raw`${B}(?:${IBAN_UPPER}|${IBAN_UPPER.toLowerCase()})${E}`, "gu");

// P5: "+" or "00", then 9 to 15 digits (country code + number); or "0" + 9 digits (FR, MA).
// Optional space, dot or dash between digits.
const PHONE_INTL = new RegExp(String.raw`${B}(?:\+|00)\d(?:[ .-]?\d){8,14}(?!\d)`, "gu");
const PHONE_NATIONAL = new RegExp(String.raw`(?<![\p{L}\p{N}_.+-])0(?:[ .-]?\d){9}(?!\d)`, "gu");

// P9: a run of 13 or more digits with optional spaces or dashes; cardIn() finds the card at its start.
const CARD_RUN = new RegExp(String.raw`${B}\d(?:[ -]?\d){12,}${E}`, "gu");

function ibanChecksumValid(compact: string): boolean {
  const rearranged = (compact.slice(4) + compact.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let remainder = 0;
  for (const digit of rearranged) remainder = (remainder * 10 + Number(digit)) % 97;
  return remainder === 1;
}

/**
 * Picks the IBAN inside a pattern match. The match may run into words written in the same case
 * ("... 4921 URGENT"), so shorter cuts at each space are tried, longest first, and the first one
 * whose checksum passes wins. If none passes, the longest plausible one is kept, flagged as invalid.
 */
function ibanIn(raw: string): { length: number; checksumValid: boolean } | undefined {
  const cuts = [raw.length];
  for (let i = raw.lastIndexOf(" "); i > 0; i = raw.lastIndexOf(" ", i - 1)) cuts.push(i);

  let fallback: { length: number; checksumValid: boolean } | undefined;
  for (const cut of cuts) {
    const compact = raw.slice(0, cut).replace(/ /g, "").toUpperCase();
    if (compact.length < 15 || compact.length > 34) continue; // IBANs are 15 to 34 characters
    // Real IBANs are mostly digits after the check digits. Without this, text such as
    // "id42 user data from prod" would look like an IBAN.
    if ((compact.slice(4).match(/\d/g)?.length ?? 0) < 8) continue;
    if (ibanChecksumValid(compact)) return { length: cut, checksumValid: true };
    fallback ??= { length: cut, checksumValid: false };
  }
  return fallback;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Finds the card number at the start of a run of digit groups. The run may go on past the card
 * ("4111 1111 1111 1111 123": a CVV, an expiry, a phone number), so it is cut at each separator,
 * and the longest cut of 13 to 19 digits that passes the Luhn check wins. Returns the cut's length.
 */
function cardIn(run: string): number | undefined {
  let digits = "";
  let length: number | undefined;
  for (const group of run.matchAll(/\d+/g)) {
    digits += group[0];
    if (digits.length > 19) break;
    if (digits.length >= 13 && luhnValid(digits)) length = group.index + group[0].length;
  }
  return length;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function* matches(pattern: RegExp, text: string): Generator<RegExpExecArray> {
  pattern.lastIndex = 0;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) yield m;
}

/** Splits a comma-separated config value (PII_INTERNAL_TERMS) into terms. */
export function parseInternalTerms(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
}

/** Finds PII in one text. Overlapping findings are merged: the earliest, then the longest, wins. */
export function scanPii(text: string, options: ScanOptions = {}): PiiFinding[] {
  const found: PiiFinding[] = [];
  const add = (type: PiiType, m: RegExpExecArray, extra: Partial<PiiFinding> = {}) =>
    found.push({ type, start: m.index, end: m.index + m[0].length, ...extra });

  for (const m of matches(EMAIL, text)) add("email", m);

  for (const m of matches(IBAN, text)) {
    const iban = ibanIn(m[0]);
    if (iban) found.push({ type: "iban", start: m.index, end: m.index + iban.length, checksumValid: iban.checksumValid });
  }

  for (const m of matches(PHONE_INTL, text)) add("phone", m);
  for (const m of matches(PHONE_NATIONAL, text)) add("phone", m);

  for (const m of matches(CARD_RUN, text)) {
    const length = cardIn(m[0]);
    if (length === undefined) continue;
    found.push({ type: "card", start: m.index, end: m.index + length });
    CARD_RUN.lastIndex = m.index + length; // the rest of the run may hold another card
  }

  for (const term of options.internalTerms ?? []) {
    if (!term.trim()) continue;
    const pattern = new RegExp(`${B}${escapeRegExp(term.trim())}${E}`, "giu");
    for (const m of matches(pattern, text)) add("internal_term", m);
  }

  // One finding per span: an IBAN's digits must not also count as a card or a phone.
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: PiiFinding[] = [];
  for (const finding of found) {
    const last = kept[kept.length - 1];
    if (last && finding.start < last.end) continue;
    kept.push(finding);
  }
  return kept;
}

export interface RequestFinding extends PiiFinding {
  /** "system", or the index of the message in request.messages. */
  where: "system" | number;
}

export interface RequestScan {
  findings: RequestFinding[];
  /** The distinct types found, sorted: what the route record may show (R1). */
  types: PiiType[];
  hasPii: boolean;
}

/** Scans everything that would be sent: the system prompt and every message (P2). */
export function scanRequest(request: ChatRequest, options: ScanOptions = {}): RequestScan {
  const findings: RequestFinding[] = [];
  if (request.system !== undefined) {
    for (const f of scanPii(request.system, options)) findings.push({ ...f, where: "system" });
  }
  request.messages.forEach((message, index) => {
    for (const f of scanPii(message.content, options)) findings.push({ ...f, where: index });
  });
  const types = [...new Set(findings.map((f) => f.type))].sort();
  return { findings, types, hasPii: findings.length > 0 };
}
