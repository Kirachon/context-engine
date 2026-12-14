// Frozen, one-based inclusive labels. Changes to the corpus require a fresh review of these lines.
export interface Question {
  id: string;
  kind: 'definition' | 'exact' | 'behavior' | 'usage' | 'ambiguous' | 'cross-file';
  query: string;
  evidence: [file: string, start: number, end: number][];
}

export const checksums: Record<string, string> = {
  'orders/dispatch.ts': 'c67ccda6dc60d2e7b3357ae49d875d8c9449b4d3abb3025da52779f5b4e630d9',
  'orders/seats.ts': '05cb33eb9c6023e5399daa8a37c844dd77ce5ea9d167b41f2ceaf4ab20ceb21b',
  'orders/delivery.js': '6ed5c25760748f4d5b57af4cd9b4fbc9fd8d857671f3ec77a4a14e09a04af136',
  'orders/history.js': 'ee553915024eabf421a339fcac9e0cd73cf6710fbfe8c7de83b6f25536abadf9',
  'polyglot/python/sample.py': '9a0ee295b63cd2ba63a7c416bab7b405fc9978a0704d796b77cd5c1f4a3a3f08',
  'polyglot/rust/sample.rs': '280cc5655196a4d519b760a35fb9d9184e8c4294b575fd6938f422bde63427cb',
  'polyglot/java/Sample.java': '1863092dc3553c87e9c7c1452f202281a2eee783d6df075ba484841805cc0df4',
  'polyglot/csharp/Sample.cs': '101efeabe595f102a41aa2b18e6f3e12720167ca408281e1093671b3e07e9120',
  'polyglot/go/sample.go': 'eb2ef163b3de0199a890be8d738479a0b25e56c16aa0154128dfc0e8888075ea',
};

const dispatch = 'orders/dispatch.ts';
const delivery = 'orders/delivery.js';
const seats = 'orders/seats.ts';
const history = 'orders/history.js';
const python = 'polyglot/python/sample.py';
const rust = 'polyglot/rust/sample.rs';
const java = 'polyglot/java/Sample.java';
const csharp = 'polyglot/csharp/Sample.cs';
const go = 'polyglot/go/sample.go';

export const questions: Question[] = [
  { id: 'ts-previous-use', kind: 'definition', query: 'prepareReceipt', evidence: [[dispatch, 16, 29]] },
  { id: 'ts-imported', kind: 'definition', query: 'reserveSeats', evidence: [[seats, 1, 13]] },
  { id: 'ts-short', kind: 'definition', query: 'normalizeContact', evidence: [[dispatch, 31, 33]] },
  { id: 'js-previous-use', kind: 'definition', query: 'formatEnvelope', evidence: [[delivery, 8, 18]] },
  { id: 'js-loop', kind: 'definition', query: 'retryInterval', evidence: [[delivery, 20, 29]] },
  { id: 'js-short', kind: 'definition', query: 'describeLast', evidence: [[history, 13, 15]] },
  { id: 'literal', kind: 'exact', query: 'payment missing', evidence: [[dispatch, 18, 18]] },
  { id: 'java-call', kind: 'exact', query: 'getOrDefault', evidence: [[java, 10, 11]] },
  { id: 'usage-queue', kind: 'usage', query: 'queue.push', evidence: [[delivery, 2, 2]] },
  { id: 'usage-caller', kind: 'usage', query: 'order.displayLabel()', evidence: [[history, 14, 14]] },
  { id: 'duplicate-seat', kind: 'behavior', query: 'How are repeated seat numbers rejected?', evidence: [[seats, 7, 9]] },
  { id: 'delay-cap', kind: 'behavior', query: 'Where is the retry delay capped?', evidence: [[delivery, 23, 26]] },
  { id: 'python-tax', kind: 'behavior', query: 'How is tax added to the Python subtotal?', evidence: [[python, 16, 17]] },
  { id: 'same-method', kind: 'ambiguous', query: 'displayLabel', evidence: [[history, 2, 4], [history, 8, 10]] },
  { id: 'same-function', kind: 'ambiguous', query: 'compute_total', evidence: [[python, 4, 8], [rust, 6, 12]] },
  { id: 'seat-flow', kind: 'cross-file', query: 'Where does prepareReceipt call reserveSeats and check for a repeated seat?', evidence: [[dispatch, 23, 23], [seats, 7, 9]] },
  { id: 'quantity', kind: 'cross-file', query: 'Compare ComputeTotal in Go and C# for item quantity', evidence: [[go, 8, 14], [csharp, 7, 15]] },
];
