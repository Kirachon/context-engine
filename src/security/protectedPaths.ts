import { createHash } from 'node:crypto';
import { LEGACY_PROTECTED_ARTIFACT_BASENAMES } from '../mcp/indexStateStore.js';

// These basename patterns are case-insensitive, deny-only and apply at any depth.
// Keep the git pathspecs and the filesystem checks generated from the same set.
const names = ['.git', '.ssh', '.aws', '.gnupg', '.env', '.env.*', '*.pem', '*.key', '*.p12',
  '*.jks', '*.keystore', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '*.pfx', '.netrc',
  'credentials.json', 'credentials.yaml', 'credentials.yml', '*secrets*.json', '*secrets*.yaml', '*secrets*.yml',
  '.context-engine-plans', LEGACY_PROTECTED_ARTIFACT_BASENAMES.planStore, '.context-engine-memory-suggestions',
  '.context-engine-*cache*.json', LEGACY_PROTECTED_ARTIFACT_BASENAMES.cachePattern,
  '.context-engine-*index*', LEGACY_PROTECTED_ARTIFACT_BASENAMES.indexPattern,
  '.context-engine-graph', '.context-engine-graph*.json', '.context-engine-lancedb', '.context-engine-discovery-manifest*.json'];
const fixed = new Set(names.filter(name => !name.includes('*')));
// Names are fixed internal basename patterns, with only '*' as a wildcard.
// Compile these into one anchored regex; all candidates are already lowercased.
const escaped = (value: string) => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const wildcards = new RegExp('^(?:' + names.filter(name => name.includes('*'))
  .map(name => name.split('*').map(escaped).join('[\\s\\S]*')).join('|') + ')$');
const canon = (s: string): string => s.replace(/\\/g, '/').toLowerCase().split('/').map(n => n.replace(/[. ]+$/, '')).join('/');
const invalid = () => new Error('Invalid CE_PROTECTED_PATHS: expected a JSON array of literal workspace-relative paths. Source reads are blocked.');
let last: { raw?: string; paths: string[]; fingerprint: string } | undefined;
function policy() {
  const raw = process.env.CE_PROTECTED_PATHS;
  if (last && last.raw === raw) return last;
  let values: unknown;
  try { values = raw === undefined ? [] : JSON.parse(raw); } catch { throw invalid(); }
  if (!Array.isArray(values) || values.length > 256) throw invalid();
  const paths = ['private', '.context-engine/context-packs'];
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 1024 || value !== value.trim() ||
        /[:*?"<>|\x00-\x1f[\]]/.test(value)) throw invalid();
    const parts = value.replace(/\\/g, '/').replace(/\/$/, '').split('/');
    if (parts.some(s => !s || /[. ]$/.test(s))) throw invalid();
    paths.push(canon(parts.join('/')));
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(['read-policy-v1', names, paths])).digest('hex').slice(0,24);
  return last = { raw, paths, fingerprint };
}
export function protectedPathFingerprint(): string { return policy().fingerprint; }
export function isProtectedSourcePath(relative: string): boolean {
  const { paths } = policy();
  const normalized = canon(relative);
  return normalized.includes(':') || paths.some(p => normalized === p || normalized.startsWith(p + '/')) ||
    normalized.split('/').some(n => fixed.has(n) || wildcards.test(n));
}

/** Caller uses these for trusted Git status/show/diff commands only. */
export function protectedGitExclusions(): string[] {
  return [
    ...policy().paths.map(p => ':(exclude,top,icase,literal)' + p),
    ...names.flatMap(n => ['**/' + n, '**/' + n + '/**']).map(p => ':(exclude,top,icase,glob)' + p),
  ];
}
