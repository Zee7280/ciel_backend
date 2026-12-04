/**
 * CIEL PK runs end-to-end checks on live listings titled like "CIEL PK TEST 2: DO NOT APPLY: …",
 * "Test1. Dont Apply (…)" or "TEST – Campus Clean-Up …". Those records are real rows (so the flow can
 * be tested in production) but they are not impact: the public ledger and homepage leave them out.
 * Deliberately narrow: a real project that merely mentions a test ("Blood Test Awareness Camp") stays.
 */
const DO_NOT_APPLY = /\bdo\s*n[o']?t\s+apply\b|\bdont\s+apply\b/i;
const LEADING_TEST = /^\s*(?:ciel\s*pk\s*)?test(?:ing)?\s*\d*\s*[:.\-–—)(]/i;

export function isTestListingTitle(title: unknown): boolean {
  if (typeof title !== 'string') return false;
  const t = title.trim();
  if (!t) return false;
  return DO_NOT_APPLY.test(t) || LEADING_TEST.test(t);
}
