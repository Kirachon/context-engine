import { hasQuestionBasename, parseQuestionEvidence, questionEvidenceAnchor, questionEvidenceOffset } from '../../../src/internal/retrieval/questionEvidence.js';

describe('bounded local question evidence', () => {
  it.each(['refreshToken', 'Where is ./lib/token.js?', 'Where is token.cs?', 'Where is "token"?',
    'Which handlers match include:docs?', 'Which tasks does NOT run?', 'Where are wax OR seals?',
    'How are items matched without models?', 'What ' + 'a'.repeat(310)])('leaves literal, negated and scoped inputs alone: %s',
    q => expect(parseQuestionEvidence(q)).toBeUndefined());

  it('matches complete filename components in either path convention, not directories or generic entry points', () => {
    const q = parseQuestionEvidence('How is the capsule renderer preview loaded?')!;
    for (const file of ['src/render/renderer.py', 'capsuleRenderer.rs', 'lib\\capsule-preview.ts']) {
      expect(hasQuestionBasename(q, file)).toBe(true);
    }
    for (const file of ['renderer/main.ts', 'rendered.js', 'renderer-config.ts', 'capsule.png']) {
      expect(hasQuestionBasename(q, file)).toBe(false);
    }
    expect(hasQuestionBasename(parseQuestionEvidence('What is the main entry?')!, 'src/main.ts')).toBe(false);
  });

  it('accepts grounded converted quantities, repeated calls and numeric separators', () => {
    const q = parseQuestionEvidence('Which limit applies after three minutes?')!;
    expect(questionEvidenceOffset(q, 'a.ts', 'const age = now - start; return age > 180_000')).toBeGreaterThan(0);
    expect(questionEvidenceOffset(q, 'b.rs', 'let ttl = 180000;')).toBeGreaterThan(0);
    expect(questionEvidenceOffset(q, 'a.rs', 'let refund = 180000;')).toBe(-1);
    expect(questionEvidenceOffset(q, 'a.rs', 'let ttl = 1180000;')).toBe(-1);
    expect(questionEvidenceOffset(q, 'a.rs', 'let ttl = 180000.7;')).toBe(-1);
    expect(questionEvidenceOffset(q, 'a.md', 'duration = 180000')).toBe(-1);
    const text = 'const telegrams = 2500;'; // not grams
    const mass = parseQuestionEvidence('How are 2.5 kilograms handled?')!;
    expect(questionEvidenceOffset(mass, 'a.ts', text)).toBe(-1);
    expect(questionEvidenceOffset(mass, 'a.ts', 'Math.ceil(boxWeight / 2500)')).toBeGreaterThan(0);
  });

  it('requires a matching explicit source unit and sign, including acronym and snake case forms', () => {
    const q = parseQuestionEvidence('Which limit applies after three minutes?')!;
    for (const text of ['const timeoutSeconds = 180000;', 'const timeout_seconds = 180000;',
      'const TTLSeconds = 180000;', 'const timeoutSeconds =\n 180000;', 'let timeoutMinutes = 180000;',
      'const timeout = -180000;', 'const timeoutMs = - 180000;', 'const timeoutMs = -( 180000 );', 'const timeoutMicroseconds = 180000;', 'const timeoutMs = - /* negative */ 180000;',
      'const time = 180; // no units', 'const timeout = 180_000.5;']) {
      expect(questionEvidenceOffset(q, 'a.ts', text)).toBe(-1);
    }
    for (const text of ['const timeoutMs = 180_000;', 'const timeoutMilliseconds = 180000;',
      'const timeoutSeconds = 180;', 'const timeout_minutes = 3;']) {
      expect(questionEvidenceOffset(q, 'a.ts', text)).toBeGreaterThan(0);
    }
    const mass = parseQuestionEvidence('How are 2.5 kilograms handled?')!;
    expect(questionEvidenceOffset(mass, 'a.ts', 'const weightKg = 2500;')).toBe(-1);
    expect(questionEvidenceOffset(mass, 'a.ts', 'const weightMg = 2500;')).toBe(-1);
    expect(questionEvidenceOffset(mass, 'a.ts', 'const boxWeight = -2500;')).toBe(-1);
    expect(questionEvidenceOffset(mass, 'a.ts', 'const weightKg = 2.5;')).toBeGreaterThan(0);
    expect(questionEvidenceOffset(mass, 'a.ts', 'const boxWeightGrams = 2500;')).toBeGreaterThan(0);
  });

  it.each(['How long is twenty five minutes?', 'Where is the minus ten minute limit?',
    'When are 2-5 minute limits applied?', 'What happens after one and a half hours?',
    'Does it wait two to five minutes?', 'How does it handle three minutes and two seconds?',
    'What happens after 1 and a half hours?'])('does not quietly convert a trailing partial quantity: %s', q => {
    expect(parseQuestionEvidence(q)?.literal).toBeUndefined();
  });

  it('returns only an exact source-local anchor suitable for context clipping', () => {
    const q = parseQuestionEvidence('Which limit applies after three minutes?')!;
    const snippet = 'function leaseDeadline() {\n  const ttlMs = 180_000;\n}';
    const anchor = questionEvidenceAnchor(q, 'a.ts', snippet)!;
    expect(snippet.slice(anchor.start, anchor.start + anchor.length)).toBe('180_000');
    expect(questionEvidenceAnchor(q, 'a.ts', 'const ttlSeconds = 180_000;')).toBeUndefined();
    expect(questionEvidenceAnchor(q, 'a.ts', 'const ttlMs = -180_000;')).toBeUndefined();
    expect(questionEvidenceAnchor(q, 'a.ts', '180_000')).toBeUndefined();
  });

  it('finds executable zero-floor idioms without matching larger unrelated constants', () => {
    const q = parseQuestionEvidence('Where is the subtotal floored at zero?')!;
    expect(questionEvidenceOffset(q, 'a.py', 'return max(0, x-y)')).toBeGreaterThan(0);
    expect(questionEvidenceOffset(q, 'a.ts', 'return Math.max(10, x-y)')).toBe(-1);
  });
});
