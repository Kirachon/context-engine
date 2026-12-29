/**
 * Layer 3: MCP Interface Layer - Memory Tool
 *
 * Provides persistent cross-session memory storage using markdown files.
 * Memories are stored separately under .memories/ and matched locally for
 * context bundles, never inserted into the source-code index.
 *
 * Responsibilities:
 * - Add memories to appropriate category files
 * - Make approved memories available without reindexing source code
 * - Provide memory listing and management
 */

import { scanContentForSecrets } from '../../security/secretScanner.js';
import { decisionHealthReport, decisionReviewByteBudget, isDecisionKey, isUtcReviewDay } from '../decisionHealth.js';
import { ContextServiceClient } from '../serviceClient.js';
import { validateMaxLength, validateNonEmptyString, validateOneOf } from '../tooling/validation.js';

// ============================================================================
// Type Definitions
// ============================================================================

export type MemoryCategory = 'preferences' | 'decisions' | 'facts';
export type MemoryPriority = 'critical' | 'helpful' | 'archive';

export interface AddMemoryArgs {
  category: MemoryCategory;
  content: string;
  title?: string;
  subtype?: string;
  tags?: string[];
  priority?: MemoryPriority;
  source?: string;
  linked_files?: string[];
  linked_plans?: string[];
  evidence?: string;
  created_at?: string;
  updated_at?: string;
  owner?: string;
  decision_key?: string;
  review_on?: string;
}

export interface ListMemoriesArgs {
  category?: MemoryCategory;
  view?: 'preview' | 'decision_health';
  byte_budget?: number;
}

export interface PersistMemoryResult {
  relativePath: string;
  /** Always false: approved memories are not source-code index entries. */
  indexed: false;
  contextAvailable: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const MEMORIES_DIR = '.memories';

const CATEGORY_FILES: Record<MemoryCategory, string> = {
  preferences: 'preferences.md',
  decisions: 'decisions.md',
  facts: 'facts.md',
};

const CATEGORY_DESCRIPTIONS: Record<MemoryCategory, string> = {
  preferences: 'coding style, tool preferences, and personal workflow choices',
  decisions: 'architecture decisions, technology choices, and design rationale',
  facts: 'project facts, environment info, and codebase structure',
};

const VALID_PRIORITIES: MemoryPriority[] = ['critical', 'helpful', 'archive'];

// ============================================================================
// Helper Functions
// ============================================================================

function normalizeStringArray(values?: string[]): string[] | undefined {
  if (!values) return undefined;
  const normalized = values
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return normalized.length > 0 ? normalized : undefined;
}

export function formatMemoryEntry(content: string, title: string | undefined, metadata: AddMemoryArgs): string {
  const now = new Date().toISOString();
  const createdAt = metadata.created_at || now;
  const updatedAt = metadata.updated_at || createdAt;
  const headingDate = createdAt.split('T')[0]; // YYYY-MM-DD
  let entry = '\n';

  if (title) {
    entry += `### [${headingDate}] ${title}\n`;
  }

  // Ensure content starts with a bullet or proper formatting
  const lines = content.trim().split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:###\s+\[|-\s+\[meta\]\s+)/iu.test(trimmed)) {
      // A note's literal text must not impersonate record boundaries or metadata.
      entry += `- ${trimmed.replace('[', '\\[')}\n`;
    } else if (trimmed && !trimmed.startsWith('-') && !trimmed.startsWith('*') && !trimmed.startsWith('#')) {
      entry += `- ${trimmed}\n`;
    } else {
      entry += `${line}\n`;
    }
  }

  const tags = normalizeStringArray(metadata.tags);
  const linkedFiles = normalizeStringArray(metadata.linked_files);
  const linkedPlans = normalizeStringArray(metadata.linked_plans);
  const metadataLines: string[] = [];
  if (metadata.subtype) metadataLines.push(`- [meta] subtype: ${metadata.subtype}`);
  if (metadata.priority) metadataLines.push(`- [meta] priority: ${metadata.priority}`);
  if (tags) metadataLines.push(`- [meta] tags: ${tags.join(', ')}`);
  if (metadata.source) metadataLines.push(`- [meta] source: ${metadata.source}`);
  if (linkedFiles) metadataLines.push(`- [meta] linked_files: ${linkedFiles.join(', ')}`);
  if (linkedPlans) metadataLines.push(`- [meta] linked_plans: ${linkedPlans.join(', ')}`);
  if (metadata.evidence) metadataLines.push(`- [meta] evidence: ${metadata.evidence}`);
  if (metadata.decision_key) metadataLines.push(`- [meta] decision_key: ${metadata.decision_key}`);
  if (metadata.review_on) metadataLines.push(`- [meta] review_on: ${metadata.review_on}`);
  if (metadata.owner) metadataLines.push(`- [meta] owner: ${metadata.owner}`);
  metadataLines.push(`- [meta] created_at: ${createdAt}`);
  metadataLines.push(`- [meta] updated_at: ${updatedAt}`);

  entry += '\n';
  entry += metadataLines.join('\n');
  entry += '\n';

  return entry;
}

export function validateAddMemoryArgs(args: AddMemoryArgs): AddMemoryArgs {
  const validContent = validateNonEmptyString(
    args.content,
    'Content is required and must be a non-empty string'
  );

  if (!args.category || !Object.hasOwn(CATEGORY_FILES, args.category)) {
    validateOneOf(
      args.category,
      Object.keys(CATEGORY_FILES) as MemoryCategory[],
      `Invalid category. Must be one of: ${Object.keys(CATEGORY_FILES).join(', ')}`
    );
  }
  validateMaxLength(validContent, 5000, 'Content too long: maximum 5000 characters per memory');
  if (args.priority) {
    validateOneOf(args.priority, VALID_PRIORITIES, 'Priority must be one of: critical, helpful, archive');
  }
  if ((args.decision_key !== undefined || args.review_on !== undefined) && args.category !== 'decisions') {
    throw new Error('decision_key and review_on apply only to decisions.');
  }
  if (args.decision_key !== undefined && !isDecisionKey(args.decision_key)) {
    throw new Error('decision_key must be a lowercase topic identifier (1–64 characters).');
  }
  if (args.review_on !== undefined && !isUtcReviewDay(args.review_on)) throw new Error('review_on must be a valid UTC date (YYYY-MM-DD).');
  if (args.title) validateMaxLength(args.title, 200, 'Title too long: maximum 200 characters');
  if (args.subtype) validateMaxLength(args.subtype, 100, 'Subtype too long: maximum 100 characters');
  if (args.source) validateMaxLength(args.source, 500, 'Source too long: maximum 500 characters');
  if (args.evidence) validateMaxLength(args.evidence, 1000, 'Evidence too long: maximum 1000 characters');
  if (args.owner) validateMaxLength(args.owner, 120, 'Owner too long: maximum 120 characters');
  if (args.created_at && Number.isNaN(Date.parse(args.created_at))) {
    throw new Error('created_at must be a valid ISO timestamp');
  }
  if (args.updated_at && Number.isNaN(Date.parse(args.updated_at))) {
    throw new Error('updated_at must be a valid ISO timestamp');
  }
  const metadataFields = [args.title, args.subtype, args.source, args.evidence, args.owner,
    args.created_at, args.updated_at, ...(args.tags ?? []), ...(args.linked_files ?? []), ...(args.linked_plans ?? [])];
  if (metadataFields.some(value => value && /[\r\n\0]/u.test(value))) {
    throw new Error('Memory metadata fields must be single-line text.');
  }
  for (const value of args.tags ?? []) {
    validateMaxLength(value, 50, 'Tag too long: maximum 50 characters');
  }
  for (const value of args.linked_files ?? []) {
    validateMaxLength(value, 300, 'linked_files entry too long: maximum 300 characters');
  }
  for (const value of args.linked_plans ?? []) {
    validateMaxLength(value, 120, 'linked_plans entry too long: maximum 120 characters');
  }

  return {
    ...args,
    category: args.category,
    content: validContent,
  };
}

/** The local write is synchronous so review can hold the draft's commit lock. */
export function persistMemoryEntrySync(
  args: AddMemoryArgs,
  serviceClient: ContextServiceClient
): PersistMemoryResult {
  const validated = validateAddMemoryArgs(args);
  const relativePath = `${MEMORIES_DIR}/${CATEGORY_FILES[validated.category]}`;
  const formattedEntry = formatMemoryEntry(validated.content, validated.title, validated);
  const header = `# ${validated.category.charAt(0).toUpperCase() + validated.category.slice(1)}\n\n` +
    `This file stores ${CATEGORY_DESCRIPTIONS[validated.category]}.\n`;
  serviceClient.appendApprovedMemoryFile(relativePath, header, formattedEntry);
  // The write succeeded, but report context availability only when a bounded
  // policy-checked readback actually observes the stored entry.
  const contextAvailable = serviceClient.readApprovedMemoryFile(relativePath)?.content.includes(formattedEntry) === true;
  return { relativePath, indexed: false, contextAvailable };

}

export async function persistMemoryEntry(args: AddMemoryArgs, serviceClient: ContextServiceClient): Promise<PersistMemoryResult> {
  return persistMemoryEntrySync(args, serviceClient);
}

// ============================================================================
// Tool Handlers
// ============================================================================

/**
 * Add a new memory to the specified category
 */
export async function handleAddMemory(
  args: AddMemoryArgs,
  serviceClient: ContextServiceClient
): Promise<string> {
  const validated = validateAddMemoryArgs(args);
  const persistResult = await persistMemoryEntry(validated, serviceClient);

  const timestamp = new Date().toISOString();
  const metadataSummary = [
    validated.subtype ? `subtype=${validated.subtype}` : null,
    validated.priority ? `priority=${validated.priority}` : null,
    validated.tags && validated.tags.length > 0 ? `tags=${validated.tags.join(',')}` : null,
  ].filter(Boolean);

  return `# ✅ Memory Added\n\n` +
    `| Property | Value |\n` +
    `|----------|-------|\n` +
    `| **Category** | ${validated.category} |\n` +
    `| **File** | \`${persistResult.relativePath}\` |\n` +
    `| **Title** | ${validated.title || '(none)'} |\n` +
    `| **Timestamp** | ${timestamp} |\n` +
    `| **Metadata** | ${metadataSummary.length > 0 ? metadataSummary.join('; ') : '(none)'} |\n` +
    `| **Available in context** | ${persistResult.contextAvailable ? (validated.priority === 'archive' ? 'Archive (explicit listing only)' : 'Yes, when relevant') : 'Saved; not verified readable'} |\n` +
    `| **Source-code indexed** | No (separate approved memory category) |\n\n` +
    `**Content:**\n\`\`\`\n${validated.content.trim()}\n\`\`\`\n\n` +
    `_Use \`get_context_for_prompt\` for relevant approved memories, or \`list_memories\` for explicit listing._`;
}

/**
 * List all memories, optionally filtered by category
 */
export async function handleListMemories(
  args: ListMemoriesArgs,
  serviceClient: ContextServiceClient
): Promise<string> {
  const { category } = args;
  if (category && !Object.hasOwn(CATEGORY_FILES, category)) throw new Error('Invalid memory category.');
  if (args.view !== undefined && args.view !== 'preview' && args.view !== 'decision_health') throw new Error('Invalid memory view.');
  if (args.view === 'decision_health') {
    if (category !== undefined && category !== 'decisions') throw new Error('decision_health applies only to decisions.');
    const budget = decisionReviewByteBudget(args.byte_budget);
    const data = serviceClient.readApprovedMemoryFile('.memories/decisions.md');
    if (!data || scanContentForSecrets(data.content).contentHasSecrets) return JSON.stringify({ status: 'unavailable_or_missing' });
    return decisionHealthReport(data.content, budget);
  }
  if (args.byte_budget !== undefined) throw new Error('byte_budget is supported only for decision_health.');
  if (!serviceClient.hasApprovedMemoryState()) {
    return `# 📚 Memories\n\n_No available memories yet._\n\nUse the \`add_memory\` tool to start storing memories.`;
  }

  const categories = category ? [category] : (Object.keys(CATEGORY_FILES) as MemoryCategory[]);
  let output = `# 📚 Memories\n\n`;

  let totalMemories = 0;

  for (const cat of categories) {
    const relativePath = `${MEMORIES_DIR}/${CATEGORY_FILES[cat]}`;
    const data = serviceClient.readApprovedMemoryFile(relativePath);
    if (!data || scanContentForSecrets(data.content).contentHasSecrets) {
      output += `## ${cat.charAt(0).toUpperCase() + cat.slice(1)}\n\n_No available memories in this category (missing, unsafe, ignored, or outside current roots)._\n\n`;
      continue;
    }
    const content = data.content;
    const lines = content.split('\n').filter(l => l.trim());
    const memoryCount = lines.filter(l => l.trim().startsWith('-') || l.trim().startsWith('###')).length;
    totalMemories += memoryCount;
    const lastModified = data.lastModified;
    output += `## ${cat.charAt(0).toUpperCase() + cat.slice(1)}\n\n`;
    output += `| Property | Value |\n`;
    output += `|----------|-------|\n`;
    output += `| **File** | \`${relativePath}\` |\n`;
    output += `| **Size** | ${data.size} bytes |\n`;
    output += `| **Last Modified** | ${lastModified} |\n`;
    output += `| **Entries** | ~${memoryCount} |\n\n`;

    // Show preview of content (first 500 chars)
    const preview = content.length > 500 ? content.substring(0, 500) + '\n...' : content;
    output += `**Preview:**\n\`\`\`markdown\n${preview}\n\`\`\`\n\n`;
  }

  output += `---\n\n`;
  output += `**Total:** ~${totalMemories} memory entries across ${categories.length} categories.\n\n`;
  output += `_Use \`add_memory\` to add new memories or edit files directly._`;

  return output;
}

// ============================================================================
// Tool Definitions
// ============================================================================

export const addMemoryTool = {
  name: 'add_memory',
  description: `Store a memory for future sessions. Memories are persisted as Markdown files and matched locally when relevant to get_context_for_prompt. Ordinary semantic_search searches source code, not hidden memories.

**Categories:**
- \`preferences\`: Coding style, tool preferences, personal workflow choices
- \`decisions\`: Architecture decisions, technology choices, design rationale
- \`facts\`: Project facts, environment info, codebase structure

**Examples:**
- Add preference: "Prefers TypeScript strict mode"
- Add decision: "Chose JWT for authentication because..."
- Add fact: "API runs on port 3000"

Optional metadata fields improve ranking and traceability across sessions:
- \`subtype\`: finer-grained label such as \`review_finding\` or \`failed_attempt\`
- \`priority\`: \`critical\`, \`helpful\`, or \`archive\`
- \`tags\`, \`source\`, \`linked_files\`, \`linked_plans\`, \`evidence\`, \`owner\`, timestamps

Memories are stored only in the approved categories of \`.memories/\`; they are not source-code index entries. Current access and ignore rules apply.`,
  inputSchema: {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: ['preferences', 'decisions', 'facts'],
        description: 'Category of memory: preferences (coding style), decisions (architecture), or facts (project info)',
      },
      content: {
        type: 'string',
        description: 'The memory content to store (max 5000 characters)',
      },
      title: {
        type: 'string',
        description: 'Optional title for the memory (useful for decisions)',
      },
      decision_key: {
        type: 'string', pattern: '^[a-z][a-z0-9._-]{0,63}$',
        description: 'Optional stable decision topic for manual review; scope the key to one project decision.',
      },
      review_on: {
        type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$',
        description: 'Optional UTC date to flag a decision for review; never automatically expires or approves it.',
      },
      subtype: {
        type: 'string',
        description: 'Optional subtype label (for example: review_finding, failed_attempt, incident)',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional tags to support filtering and ranking',
      },
      priority: {
        type: 'string',
        enum: ['critical', 'helpful', 'archive'],
        description: 'Optional priority used for memory ranking',
      },
      source: {
        type: 'string',
        description: 'Optional source path or identifier',
      },
      linked_files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional file paths related to this memory',
      },
      linked_plans: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional plan identifiers related to this memory',
      },
      evidence: {
        type: 'string',
        description: 'Optional evidence reference (commands, receipts, or docs)',
      },
      created_at: {
        type: 'string',
        description: 'Optional ISO timestamp for when this memory was first created',
      },
      updated_at: {
        type: 'string',
        description: 'Optional ISO timestamp for the most recent update',
      },
      owner: {
        type: 'string',
        description: 'Optional owner for memory maintenance',
      },
    },
    required: ['category', 'content'],
  },
};

export const listMemoriesTool = {
  name: 'list_memories',
  description: `List all stored memories, optionally filtered by category.

Default: category stats and preview. For a read-only, bounded decision review, set view to decision_health. It returns entry numbers, not note text; differently worded guidance is a review signal, not proof of a contradiction.`,
  inputSchema: {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: ['preferences', 'decisions', 'facts'],
        description: 'Optional: Filter to a specific category',
      },
      view: { type: 'string', enum: ['preview', 'decision_health'], description: 'Read-only decision health or legacy preview.' },
      byte_budget: { type: 'integer', minimum: 384, maximum: 8192, description: 'Maximum UTF-8 report bytes (decision_health only, default 2048).' },
    },
    required: [],
  },
};
