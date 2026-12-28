/** Plan persistence and migration receipts are private state, not source. */
export function isPrivatePlanStorePath(value: string): boolean {
  return value.replace(/\\/g, '/').split('/').some(segment => {
    const normalized = segment.toLowerCase().replace(/[. ]+$/, '');
    return normalized === '.context-engine-plans' || normalized === '.augment-plans';
  });
}
