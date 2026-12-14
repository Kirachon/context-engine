export function reserveSeats(ids: number[]) {
  const unique = new Set<number>();
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new RangeError('invalid seat number');
    }
    if (unique.has(id)) {
      throw new Error('seat repeated');
    }
    unique.add(id);
  }
  return [...unique].sort((a, b) => a - b);
}

export function aisleLabel(id: number) {
  return id % 2 === 0 ? 'east' : 'west';
}
