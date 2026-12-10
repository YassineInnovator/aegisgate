// Manual tests for the PII scanner: see what it finds, where, and what the router would do.
// No Ollama, no network: the scanner is local and deterministic.
//
// From the repo root:
//   npm run try:pii -w @aegisgate/gateway                        a short tour (the spec's examples + traps)
//   npm run try:pii -w @aegisgate/gateway -- corpus              every line of src/pii/corpus.ts, PASS/FAIL
//   npm run try:pii -w @aegisgate/gateway -- "your own text"     scan anything
//   npm run try:pii -w @aegisgate/gateway -- --terms="Project Falcon,acme.internal" "Is Project Falcon late?"
//
// Internal terms (P10) come from --terms=..., else from PII_INTERNAL_TERMS in the root .env.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EXAMPLE_1, EXAMPLE_2, MUST_FLAG, MUST_NOT_FLAG } from "../src/pii/corpus.js";
import { parseInternalTerms, scanPii, type PiiFinding } from "../src/index.js";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const LABEL: Record<PiiFinding["type"], string> = {
  email: "[EMAIL]",
  iban: "[IBAN]",
  phone: "[PHONE]",
  card: "[CARD]",
  internal_term: "[INTERNAL]",
};

/** The text with every finding replaced by its label: what "redacted" means. */
function redact(text: string, findings: PiiFinding[]): string {
  let out = "";
  let cursor = 0;
  for (const f of findings) {
    out += text.slice(cursor, f.start) + LABEL[f.type];
    cursor = f.end;
  }
  return out + text.slice(cursor);
}

function show(text: string, terms: string[]): void {
  const findings = scanPii(text, { internalTerms: terms });
  console.log(`  text     : ${text}`);
  console.log(`  redacted : ${redact(text, findings)}`);
  if (findings.length === 0) {
    console.log("  findings : none");
    console.log("  router   : no PII, so the request may go to the cloud if it is complex");
    return;
  }
  console.log("  findings :");
  for (const f of findings) {
    const checksum = f.checksumValid === undefined ? "" : ` | checksum ${f.checksumValid ? "valid" : "INVALID (still flagged, P7)"}`;
    console.log(`    - ${f.type.padEnd(13)} chars ${f.start}-${f.end}: "${text.slice(f.start, f.end)}"${checksum}`);
  }
  const types = [...new Set(findings.map((f) => f.type))].sort().join(", ");
  console.log(`  router   : privacy lock ON (${types}), local model only, never the cloud`);
}

function tour(terms: string[]): void {
  const lines: [string, string, string[]][] = [
    ["Spec example 1: a support ticket", EXAMPLE_1, terms],
    ["Spec example 2: a hard question, nothing private", EXAMPLE_2, terms],
    ["Phones in French and Moroccan formats", "Rappelle le client au 06 12 34 56 78 ou au +212 6 61 23 45 67.", terms],
    ["A mistyped IBAN is still private", "IBAN FR76 3000 6000 0112 3456 7890 188", terms],
    ["A card number passes the Luhn check, an order number doesn't", "Card 4111 1111 1111 1111, order 1234567890123", terms],
    ["Looks like data, isn't: dates, versions, ports, PIDs", "2026-12-02 03:00, Ollama 0.14.0 on port 11434, PID 26988", terms],
    ["An internal code name (set for this line only)", "Any news on Project Falcon?", [...terms, "Project Falcon"]],
  ];
  for (const [title, text, lineTerms] of lines) {
    console.log(`\n=== ${title}`);
    show(text, lineTerms);
  }
  console.log("\nTry your own: npm run try:pii -w @aegisgate/gateway -- \"your text\"");
}

function corpus(): void {
  let failed = 0;
  console.log(`\n=== MUST_FLAG (${MUST_FLAG.length} lines)`);
  for (const c of MUST_FLAG) {
    const got = scanPii(c.text, { internalTerms: c.internalTerms }).map(
      (f) => `${f.type}:${c.text.slice(f.start, f.end)}${f.type === "iban" ? `:${f.checksumValid}` : ""}`,
    );
    const want = c.expect.map((e) => `${e.type}:${e.match}${e.type === "iban" ? `:${e.checksumValid}` : ""}`);
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failed++;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${c.why}`);
    if (!ok) console.log(`        want ${JSON.stringify(want)}\n        got  ${JSON.stringify(got)}`);
  }
  console.log(`\n=== MUST_NOT_FLAG (${MUST_NOT_FLAG.length} lines)`);
  for (const c of MUST_NOT_FLAG) {
    const got = scanPii(c.text, { internalTerms: c.internalTerms }).map((f) => `${f.type}:${c.text.slice(f.start, f.end)}`);
    if (got.length > 0) failed++;
    console.log(`  ${got.length === 0 ? "PASS" : "FAIL"}  ${c.why}`);
    if (got.length > 0) console.log(`        got  ${JSON.stringify(got)}`);
  }
  console.log(`\n${failed === 0 ? "All" : `${failed} of`} ${MUST_FLAG.length + MUST_NOT_FLAG.length} lines ${failed === 0 ? "pass" : "FAIL"}.`);
  if (failed > 0) process.exitCode = 1;
}

const args = process.argv.slice(2);
const termsArg = args.find((a) => a.startsWith("--terms="));
const terms = parseInternalTerms(termsArg ? termsArg.slice("--terms=".length) : process.env.PII_INTERNAL_TERMS);
const text = args.filter((a) => a !== termsArg).join(" ").trim();

console.log(`internal terms: ${terms.length > 0 ? terms.join(", ") : "none"}`);
if (!text) tour(terms);
else if (text === "corpus") corpus();
else {
  console.log("\n=== your text");
  show(text, terms);
}
