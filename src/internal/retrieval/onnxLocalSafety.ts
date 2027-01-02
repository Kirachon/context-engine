import * as fs from 'node:fs';

/**
 * Validate the ONNX protobuf containers which may carry TensorProto values.
 * Reject external-data tensors and training/functions (not needed by the
 * supported self-contained CPU feature-extraction bundles). ORT is then fed
 * in-memory model bytes with external data explicitly disabled. This is not a
 * general validator of model semantic quality or third-party code security.
 */
export function assertSelfContainedOnnx(file: string): void {
  const data = fs.readFileSync(file);
  type Container = 'model' | 'graph' | 'node' | 'attribute' | 'tensor' | 'sparse';
  let fields = 0;
  const malformed = () => new Error('Local ONNX model is malformed or exceeds validation limits.');
  const external = () => new Error('Local ONNX external data is not permitted.');
  function readVarint(offset: number, limit: number): { value: bigint; next: number } {
    let value = 0n;
    for (let i = 0; i < 10 && offset < limit; i++) {
      const byte = data[offset++];
      value |= BigInt(byte & 127) << BigInt(7 * i);
      if (!(byte & 128)) return { value, next: offset };
    }
    throw malformed();
  }
  function child(kind: Container, field: number): Container | undefined {
    if (kind === 'model') return field === 7 ? 'graph' : undefined;
    if (kind === 'graph') return field === 1 ? 'node' : field === 5 ? 'tensor' : field === 15 ? 'sparse' : undefined;
    if (kind === 'node') return field === 5 ? 'attribute' : undefined;
    if (kind === 'sparse') return field === 1 || field === 2 ? 'tensor' : undefined;
    if (kind === 'attribute') {
      if (field === 5 || field === 10) return 'tensor';
      if (field === 6 || field === 11) return 'graph';
      if (field === 22 || field === 23) return 'sparse';
    }
    return undefined;
  }
  let graphCount = 0;
  function inspect(kind: Container, start: number, end: number, depth: number): void {
    if (depth > 128) throw malformed();
    let offset = start;
    while (offset < end) {
      if (++fields > 2_000_000) throw malformed();
      const key = readVarint(offset, end);
      offset = key.next;
      if (key.value === 0n || key.value > 0xffffffffn) throw malformed();
      const wire = Number(key.value & 7n);
      const field = Number(key.value >> 3n);
      if (!field) throw malformed();
      if (kind === 'model' && (field === 20 || field === 25)) {
        throw new Error('Training and function models are outside the supported local embedding bundle.');
      }
      if (kind === 'tensor' && field === 13) throw external();
      if (kind === 'tensor' && field === 14 && wire !== 0) throw malformed();
      if (wire === 0) {
        const scalar = readVarint(offset, end);
        if (kind === 'tensor' && field === 14 && scalar.value !== 0n) throw external();
        if (child(kind, field)) throw malformed();
        offset = scalar.next;
      } else if (wire === 2) {
        const length = readVarint(offset, end);
        offset = length.next;
        if (length.value > BigInt(end - offset)) throw malformed();
        const next = offset + Number(length.value);
        const nested = child(kind, field);
        if (nested) {
          if (kind === 'model' && nested === 'graph') graphCount++;
          inspect(nested, offset, next, depth + 1);
        }
        offset = next;
      } else if (wire === 1 || wire === 5) {
        if (child(kind, field)) throw malformed();
        offset += wire === 1 ? 8 : 4;
      } else throw malformed();
      if (offset > end) throw malformed();
    }
    if (offset !== end) throw malformed();
  }
  inspect('model', 0, data.length, 0);
  if (graphCount !== 1) throw malformed();
}
