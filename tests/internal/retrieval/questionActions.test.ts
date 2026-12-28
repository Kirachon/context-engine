import { describe, expect, it } from '@jest/globals';
import { parseFreshnessQuestion, parseQuestion, questionPassage } from '../../../src/internal/retrieval/questionPassage.js';
import { actionPassage } from '../../../src/internal/retrieval/questionActions.js';

const withActions = (query: string) => parseQuestion(query, true);

describe('offline action vocabulary in the question passage pilot', () => {
  it.each([
    ['How do we remove expired tickets?', 'function deleteExpiredTicket()', 'function listExpiredTicket()'],
    ['How do we combine dispatch manifests?', 'func mergeDispatchManifest()', 'func printDispatchManifest()'],
    ['How do we verify voucher signatures?', 'function validateVoucherSignature($v)', 'function printVoucherSignature($v)'],
    ['Where do we save receipts?', 'fn persist_receipt()', 'fn show_receipt()'],
    ['Where do we cancel shipments?', '$queue->abortShipment();', '$queue->displayShipment();'],
  ])('ranks nearby identifier action and subject evidence for %s', (question, source, decoy) => {
    const q = withActions(question)!;
    const hit = questionPassage(q, 'm.ts', source)!;
    const other = questionPassage(q, 'm.ts', decoy)!;
    expect(hit.__score).toBeGreaterThan(other.__score);
    expect(hit.content).toBe(source);
    expect(hit.lines).toBe('1-1');
  });
  it('does not promote a synonym alone, a substring, literal names, or a distant action', () => {
    const q = withActions('Where do we persist parcel receipts?')!;
    for (const text of ['store config', 'bookstore(parcel_receipt)', 'storefront(parcel_receipt)',
      'store\n' + 'padding '.repeat(100) + 'parcel_receipt',
      'store(transportation)', 'ignore(redis)']) {
      expect(actionPassage(q.action!,text)).toBeUndefined();
    }
    expect(actionPassage(withActions('Where do we save port?')!.action!, 'storePortfolio()')).toBeUndefined();
    expect(withActions('Where do we call ParcelReceiptStore?')?.action).toBeUndefined();
    expect(withActions('Where is a parcel saved or removed?')?.action).toBeUndefined();
    expect(withActions('Where is a parcel not saved?')).toBeUndefined();
    expect(parseFreshnessQuestion('When is a saved parcel out of date?')?.action).toBeUndefined();
  });
  it('keeps UTF-16 offsets across CRLF/astral and limits alias work', () => {
    const q = withActions('How do we cancel a shipment?')!;
    const source = '// 😀 Î\r\n'.repeat(170) + 'function abortShipment() {}\r\n';
    const hit = questionPassage(q,'z.ts',source)!;
    expect(source).toContain(hit.content);
    expect(hit.lines.split('-')[1]).toBe('171');
    expect(actionPassage(q.action!, 'abort\n'.repeat(80) + ' '.repeat(400) + 'abortShipment()')).toBeUndefined();
  });
});
