/**
 * R3a — canonical discovery ignore compiler.
 *
 * Compiles the full set of inputs that decide whether a workspace path is
 * eligible for indexing (default excluded directories, default excluded
 * file patterns, `.gitignore`, `.contextignore`/`.augment-ignore`, and any
 * caller-supplied overrides) into one deterministic, order-preserving rule
 * set with proper gitignore-style negation semantics.
 *
 * This module is intentionally standalone: it does not read from or write
 * to any existing consumer (service client, watcher, chunk/vector stores,
 * or the graph store). It exists so `discoveryManifest.ts` can produce one
 * canonical eligible-file manifest without those consumers being migrated
 * yet (see R3b1-3).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { LEGACY_PROTECTED_ARTIFACT_BASENAMES } from '../../mcp/indexStateStore.js';
import { isProtectedSourcePath, protectedPathFingerprint } from '../../security/protectedPaths.js';
import { Minimatch } from 'minimatch';
/** Existing compatibility boundary: these private plan stores are never source. */
export const PRIVATE_PLAN_STORE_DIRECTORY_NAMES: readonly string[] = Object.freeze([
  '.context-engine-plans', LEGACY_PROTECTED_ARTIFACT_BASENAMES.planStore,
]);

export function isPrivatePlanStorePath(value: string): boolean {
  return value.replace(/\\/g, '/').split('/').some(segment => {
    const normalized = segment.toLowerCase().replace(/[. ]+$/, '');
    return PRIVATE_PLAN_STORE_DIRECTORY_NAMES.includes(normalized);
  });
}

/**
 * Bump whenever the *semantics* of ignore-rule compilation or matching
 * change (not when the default lists below change -- those are covered by
 * the rule fingerprint itself). This feeds the manifest's schema
 * fingerprint so consumers can detect a behavior-affecting engine change
 * even when the on-disk ignore files are byte-identical.
 */
export const IGNORE_RULE_ENGINE_VERSION = 'discovery-ignore-v1';

/** Directories that are always excluded and can never be re-included via negation. */
export const DEFAULT_EXCLUDED_DIRECTORY_NAMES: readonly string[] = [
  // Dependency directories; packages/ can contain monorepo source.
  'node_modules', 'vendor', 'Pods', '.pub-cache',
  // Build output directories
  'dist', 'build', 'out', 'target', 'bin', 'obj', 'release', 'debug', '.output',
  // Version control
  '.git', '.svn', '.hg', '.fossil',
  // Python virtual environments & caches
  '__pycache__', 'venv', '.venv', 'env', '.env', '.tox', '.nox', '.pytest_cache',
  '.mypy_cache', '.ruff_cache', 'htmlcov', '.eggs',
  // Flutter/Dart
  '.dart_tool', '.flutter-plugins', '.flutter-plugins-dependencies', 'ephemeral', '.symlinks',
  // Gradle/Android
  '.gradle',
  // IDE & editor directories
  '.idea', '.vscode', '.vs', '.fleet', '.zed', '.cursor',
  // Test coverage & reports
  'coverage', '.nyc_output', 'test-results', 'reports',
  // Modern build tools
  '.next', '.nuxt', '.svelte-kit', '.astro', '.cache', '.parcel-cache', '.turbo',
  '.angular', '.webpack', '.esbuild', '.rollup.cache',
  // Context Engine own state
  '.context-engine-memory-suggestions', '.context-engine-graph', '.context-engine-lancedb', '.memories',
  ...PRIVATE_PLAN_STORE_DIRECTORY_NAMES,
  // Temporary & generated
  'tmp', 'temp', '.tmp', '.temp', 'logs',
];

/** File-name glob patterns that are always excluded by default (gitignore-style, negatable). */
export const DEFAULT_EXCLUDED_FILE_PATTERNS: readonly string[] = [
  '*.min.js', '*.min.css', '*.bundle.js', '*.chunk.js',
  '*.map', '*.js.map', '*.css.map',
  '*.lock', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock',
  'Gemfile.lock', 'poetry.lock', 'composer.lock', 'pubspec.lock', 'bun.lockb', 'shrinkwrap.yaml',
  '*.g.dart', '*.freezed.dart', '*.mocks.dart', '*.gr.dart', '*.pb.dart', '*.pbjson.dart', '*.pbserver.dart',
  '*.generated.ts', '*.generated.js', '*.pb.go', '*.pb.cc', '*.pb.h', '*_pb2.py', '*_pb2_grpc.py',
  '*.log', '*.tmp', '*.temp', '*.bak', '*.swp', '*.swo', '*~',
  '.context-engine-search-cache.json', '.augment-search-cache.json',
  '*.pyc', '*.pyo', '*.pyd',
  '*.class', '*.jar', '*.war', '*.ear',
  '*.dll', '*.exe', '*.so', '*.dylib', '*.a', '*.lib', '*.o', '*.obj', '*.wasm', '*.dill',
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.bmp', '*.webp', '*.ico', '*.icns', '*.tiff', '*.tif',
  '*.svg', '*.psd', '*.ai', '*.sketch',
  '*.ttf', '*.otf', '*.woff', '*.woff2', '*.eot',
  '*.mp3', '*.mp4', '*.wav', '*.ogg', '*.webm', '*.mov', '*.avi', '*.flv', '*.m4a', '*.m4v',
  '*.pdf', '*.doc', '*.docx', '*.xls', '*.xlsx', '*.ppt', '*.pptx', '*.zip', '*.tar', '*.gz', '*.rar', '*.7z',
  '.env', '.env.local', '.env.development', '.env.production', '.env.staging',
  '*.key', '*.pem', '*.p12', '*.jks', '*.keystore', 'secrets.yaml', 'secrets.json',
  '*.iml', '.project', '.classpath',
  '.DS_Store', 'Thumbs.db', 'desktop.ini',
  '*.stamp',
];

/** Hidden (dot-prefixed) entry names that remain eligible despite the default hidden-entry rule. */
export const HIDDEN_ENTRY_ALLOWLIST: readonly string[] = [
  '.gitignore', '.gitattributes', '.dockerignore', '.npmrc', '.nvmrc', '.npmignore',
  '.prettierrc', '.eslintrc', '.babelrc', '.browserslistrc', '.editorconfig',
  '.contextignore', '.augment-ignore',
];

export const GITIGNORE_FILE_NAME = '.gitignore';
export const CONTEXT_IGNORE_FILE_NAMES: readonly string[] = ['.contextignore', '.augment-ignore'];

export type IgnoreEntryKind = 'file' | 'directory';

export interface CompiledIgnoreRule {
  /** Original pattern line, unmodified (used for diagnostics/fingerprinting only). */
  readonly raw: string;
  readonly negated: boolean;
  readonly rootAnchored: boolean;
  readonly directoryOnly: boolean;
  /** Pattern with leading `!`, leading `/`, and trailing `/` stripped. */
  readonly pattern: string;
  readonly source: string;
}

export interface IgnoreCompilerOptions {
  readonly workspacePath: string;
  /**
   * Extra ignore-file names to read from the workspace root, evaluated
   * after `.gitignore` and the built-in context-ignore file names, in the
   * order given. Enables deterministic "custom ignore" fixtures without
   * relying on the two hard-coded default file names.
   */
  readonly extraIgnoreFileNames?: readonly string[];
  /** Additional literal ignore-pattern lines, applied after every file-based source. */
  readonly additionalPatterns?: readonly string[];
  /** Additional hard-excluded (non-negatable) directory names. */
  readonly additionalExcludedDirectoryNames?: readonly string[];
  /** Additional hidden-entry names to allow despite the default hidden-entry rule. */
  readonly additionalHiddenAllowlist?: readonly string[];
}

export interface CompiledIgnoreRules {
  readonly excludedDirectoryNames: ReadonlySet<string>;
  readonly hiddenAllowlist: ReadonlySet<string>;
  readonly rules: readonly CompiledIgnoreRule[];
  /**
   * Deterministic fingerprint of every rule input (defaults, ignore-file
   * contents, and programmatic overrides). Independent of the filesystem's
   * actual file list -- two workspaces with identical ignore configuration
   * but different files share this fingerprint.
   */
  readonly ruleFingerprint: string;
  /** True when `name` is a hard-excluded directory name (never negatable). */
  isDirectoryNameExcluded(name: string): boolean;
  /** True when `name` is a hidden (dot-prefixed) entry that is not allowlisted. */
  isHiddenEntryExcluded(name: string): boolean;
  /**
   * Evaluate the ordered rule list against one path segment (file or
   * directory), honoring gitignore-style "last match wins" negation.
   * `relativePath` must be POSIX-normalized and relative to the workspace.
   */
  matchesIgnoreRule(relativePath: string, kind: IgnoreEntryKind): boolean;
}

function parseIgnoreFileContent(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.replace(/\r$/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function readIgnoreFile(workspacePath: string, fileName: string, strict: boolean): string[] {
  const filePath = path.join(workspacePath, fileName);
  if (strict) {
    // An unreadable file is not equivalent to an intentional rule removal.
    const entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!entry) return [];
    if (!entry.isFile()) throw new Error('Expected a regular ignore file: ' + fileName);
    return parseIgnoreFileContent(fs.readFileSync(filePath, 'utf-8'));
  }
  try {
    if (!fs.existsSync(filePath)) return [];
    return parseIgnoreFileContent(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return [];
  }
}

function compileRule(raw: string, source: string): CompiledIgnoreRule | null {
  let pattern = raw;
  const negated = pattern.startsWith('!');
  if (negated) {
    pattern = pattern.slice(1);
  }
  if (pattern.length === 0) return null;

  const rootAnchored = pattern.startsWith('/');
  if (rootAnchored) {
    pattern = pattern.slice(1);
  }

  const directoryOnly = pattern.endsWith('/');
  if (directoryOnly) {
    pattern = pattern.slice(0, -1);
  }
  if (pattern.length === 0) return null;

  return { raw, negated, rootAnchored, directoryOnly, pattern, source };
}

// The built-in globs are literal suffixes. With dot + matchBase they test
// exactly the last path component, including for nested or hidden names.
// Do not apply this shortcut to anchored, compound, or arbitrary user globs.
const defaultSuffixes = new Map(
  DEFAULT_EXCLUDED_FILE_PATTERNS
    .filter(pattern => /^\*[A-Za-z0-9._~-]+$/.test(pattern))
    .map(pattern => [pattern, pattern.slice(1)])
);

// A simple positive glob cannot match without each of its literal runs.
// Keep one long run as a cheap rejection test only. Minimatch can remove
// segments before '..', expand alternatives or negate a match, so leave
// those patterns (and drive/UNC roots, escapes and classes) entirely to it.
function requiredGlobLiteral(pattern: string): string {
  if (!/^[A-Za-z0-9._~*?/-]+$/.test(pattern) ||
      pattern.split('/').some(part => !part || part === '.' || part === '..')) return '';
  let longest = '';
  for (const part of pattern.split(/[/*?]+/)) {
    if (part.length > longest.length) longest = part;
  }
  return longest;
}

/** Per-policy compiled glob cache. Never cache path decisions or file metadata. */
export class IgnoreGlobMatcher {
  private readonly matchers = new Map<string, { matcher: Minimatch; literal: string }>();

  private match(relativePath: string, pattern: string, matchBase = false): boolean {
    const key = (matchBase ? 'base:' : 'path:') + pattern;
    let compiled = this.matchers.get(key);
    if (!compiled) {
      const matcher = new Minimatch(pattern, { dot: true, matchBase });
      // Bound retained workspace rules and avoid keeping large brace expansions.
      if (this.matchers.size >= 512 || pattern.length > 512 || pattern.includes('{')) {
        return matcher.match(relativePath);
      }
      compiled = { matcher, literal: requiredGlobLiteral(pattern) };
      this.matchers.set(key, compiled);
    }
    return (!compiled.literal || relativePath.includes(compiled.literal)) && compiled.matcher.match(relativePath);
  }

  matches(relativePath: string, fileName: string, pattern: string, rootAnchored: boolean): boolean {
    try {
      if (rootAnchored) return this.match(relativePath, pattern);
      const suffix = defaultSuffixes.get(pattern);
      if (suffix !== undefined) return fileName.endsWith(suffix);
      return this.match(relativePath, pattern, !pattern.includes('/')) ||
        (!pattern.startsWith('**') && this.match(relativePath, `**/${pattern}`));
    } catch {
      return false;
    }
  }

  // Legacy (non-watched) rules are deny-only, unlike the ordered compiler.
  // Compile their immutable input array once, not once per directory entry.
  // Cache rule syntax, never a filesystem decision. Replacing the rules array
  // immediately creates another plan, including when a formerly ignored file
  // is re-enabled. Preserve legacy basename/anchoring and trailing-slash rules.
  private legacyPlans = new WeakMap<readonly string[], {
    literals: Set<string>; suffixes: Set<string>; trailingTilde: boolean;
    globs: { pattern: string; anchored: boolean }[];
  }>();

  matchesLegacy(relativePath: string, fileName: string, rules: readonly string[]): boolean {
    let plan = this.legacyPlans.get(rules);
    if (!plan) {
      plan = { literals: new Set(), suffixes: new Set(), trailingTilde: false, globs: [] };
      for (const raw of new Set(rules)) {
        if (raw.startsWith('!')) continue;
        const anchored = raw.startsWith('/');
        let pattern = anchored ? raw.slice(1) : raw;
        if (pattern.endsWith('/')) pattern = pattern.slice(0, -1);
        if (!/[/*?]/.test(pattern)) plan.literals.add(pattern);
        else if (!anchored && defaultSuffixes.has(pattern)) {
          const suffix = defaultSuffixes.get(pattern)!;
          // All built-in suffixes start with a dot except the backup suffix '~'.
          if (suffix === '~') plan.trailingTilde = true;
          else if (suffix.startsWith('.')) plan.suffixes.add(suffix);
          else plan.globs.push({ pattern, anchored });
        } else plan.globs.push({ pattern, anchored });
      }
      this.legacyPlans.set(rules, plan);
    }
    if (plan.literals.has(fileName) || plan.literals.has(relativePath) ||
        (plan.trailingTilde && fileName.endsWith('~'))) return true;
    for (let dot = fileName.indexOf('.'); dot >= 0; dot = fileName.indexOf('.', dot + 1)) {
      if (plan.suffixes.has(fileName.slice(dot))) return true;
    }
    return plan.globs.some(({ pattern, anchored }) => this.matches(relativePath, fileName, pattern, anchored));
  }

  clear(): void {
    this.matchers.clear();
    this.legacyPlans = new WeakMap();
  }
}

function matchesSinglePattern(
  relativePath: string, fileName: string, rule: CompiledIgnoreRule, globs: IgnoreGlobMatcher
): boolean {
  const { pattern, rootAnchored } = rule;
  if (!pattern.includes('/') && !pattern.includes('*') && !pattern.includes('?')) {
    return relativePath === pattern || (!rootAnchored && fileName === pattern);
  }
  return globs.matches(relativePath, fileName, pattern, rootAnchored);
}

/**
 * Stable JSON-based hash used across discovery modules. Callers must
 * construct payload objects with a fixed key order so the hash is
 * reproducible across runs and platforms.
 */
export function stableHash(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function normalizeDiscoveryPath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').trim();
}

export function compileIgnoreRules(
  options: IgnoreCompilerOptions,
  readMode: 'best-effort' | 'strict' = 'best-effort',
  verifiedInputs?: ReadonlyMap<string, string | null>
): CompiledIgnoreRules {
  const workspacePath = options.workspacePath;

  const excludedDirectoryNames = new Set<string>([
    ...DEFAULT_EXCLUDED_DIRECTORY_NAMES,
    ...(options.additionalExcludedDirectoryNames ?? []),
  ]);
  const hiddenAllowlist = new Set<string>([
    ...HIDDEN_ENTRY_ALLOWLIST,
    ...(options.additionalHiddenAllowlist ?? []),
  ]);

  const rules: CompiledIgnoreRule[] = [];
  const globs = new IgnoreGlobMatcher();
  const fileSources: Array<{ name: string; lines: string[] }> = [];

  for (const rawPattern of DEFAULT_EXCLUDED_FILE_PATTERNS) {
    const rule = compileRule(rawPattern, 'default');
    if (rule) rules.push(rule);
  }

  const linesFor = (name: string) => {
    if (!verifiedInputs) return readIgnoreFile(workspacePath, name, readMode === 'strict');
    if (readMode !== 'strict' || !verifiedInputs.has(name)) throw new Error('Incomplete verified ignore input.');
    return parseIgnoreFileContent(verifiedInputs.get(name) ?? '');
  };
  const gitignoreLines = linesFor(GITIGNORE_FILE_NAME);
  fileSources.push({ name: GITIGNORE_FILE_NAME, lines: gitignoreLines });
  for (const rawPattern of gitignoreLines) {
    const rule = compileRule(rawPattern, GITIGNORE_FILE_NAME);
    if (rule) rules.push(rule);
  }

  const contextIgnoreFileNames = [
    ...CONTEXT_IGNORE_FILE_NAMES,
    ...(options.extraIgnoreFileNames ?? []),
  ];
  for (const ignoreFileName of contextIgnoreFileNames) {
    const lines = linesFor(ignoreFileName);
    fileSources.push({ name: ignoreFileName, lines });
    for (const rawPattern of lines) {
      const rule = compileRule(rawPattern, ignoreFileName);
      if (rule) rules.push(rule);
    }
  }

  for (const rawPattern of options.additionalPatterns ?? []) {
    const rule = compileRule(rawPattern, 'custom');
    if (rule) rules.push(rule);
  }

  const ruleFingerprint = stableHash({
    ruleEngineVersion: IGNORE_RULE_ENGINE_VERSION,
    protectedSourcePolicy: protectedPathFingerprint(),
    excludedDirectoryNames: [...excludedDirectoryNames].sort(),
    hiddenAllowlist: [...hiddenAllowlist].sort(),
    defaultPatterns: [...DEFAULT_EXCLUDED_FILE_PATTERNS],
    fileSources: fileSources.map((source) => ({ name: source.name, lines: source.lines })),
    additionalPatterns: [...(options.additionalPatterns ?? [])],
  });

  return {
    excludedDirectoryNames,
    hiddenAllowlist,
    rules,
    ruleFingerprint,
    isDirectoryNameExcluded(name: string): boolean {
      return isPrivatePlanStorePath(name) || excludedDirectoryNames.has(name);
    },
    isHiddenEntryExcluded(name: string): boolean {
      if (!name.startsWith('.')) return false;
      return !hiddenAllowlist.has(name);
    },
    matchesIgnoreRule(relativePath: string, kind: IgnoreEntryKind): boolean {
      const normalized = normalizeDiscoveryPath(relativePath);
      if (isProtectedSourcePath(normalized)) return true;
      const fileName = path.basename(normalized);
      let ignored = false;
      for (const rule of rules) {
        if (rule.directoryOnly && kind !== 'directory') continue;
        if (matchesSinglePattern(normalized, fileName, rule, globs)) {
          ignored = !rule.negated;
        }
      }
      return ignored;
    },
  };
}
