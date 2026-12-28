# Architecture Documentation

Detailed architecture documentation for the Context Engine MCP Server.

> Historical note: some older sections below are archival. The current active runtime is `local_native`, and legacy provider SDKs are not part of the live provider path.

> Current doc status:
> - Governance contract: `config/ci/governance-contract.json`
> - Architecture reference: `ARCHITECTURE.md`
> - Sole active delivery plan: `context-engine-remediation-plan-2026-07-14.md`
> - Immutable completed execution ledgers: `context-engine-next-tranche-swarm-plan.md` and `context-engine-improvement-swarm-plan.md`
> - Planning-only reference: `docs/advanced-mcp-ux-and-hosted-maturity-plan.md`
> - An `active_delivery_plan` value of `null` in the governance contract explicitly means there is no active delivery plan.
> - Older roadmap and modernization docs under `docs/` are scoped reference artifacts and cannot replace the governance-contract pointer through prose alone.
> - Source-of-truth hierarchy: runtime code + `config/ci/*` contracts > `ARCHITECTURE.md` > active delivery plan > execution ledger.

## Overview

This project implements a **local-first, agent-agnostic context engine** using the Model Context Protocol (MCP) as the interface layer and a local-native retrieval runtime as the core engine.

## 5-Layer Architecture

### Layer 1: Core Context Engine (Local-Native Runtime)

**Location**: `src/retrieval/`, `src/mcp/serviceClient.ts`, `src/internal/retrieval/`

**Purpose**: The brain of the system. Handles all low-level context operations.

**Responsibilities**:
- File ingestion and scanning
- Code chunking with language awareness
- Embedding generation
- Semantic retrieval via vector search
- Metadata management

**What it does NOT do**:
- ❌ Serve HTTP
- ❌ Know about prompts or agents
- ❌ Generate LLM answers

**Interface**: MCP tools and internal provider boundary (`index_workspace`, `semantic_search`, `codebase_retrieval`)

### Layer 2: Context Service Layer

**Location**: `src/mcp/serviceClient.ts`, `src/mcp/services/`

**Purpose**: Adapts raw retrieval into agent-friendly context and provides planning capabilities.

**Responsibilities**:
- Decide how much context to return
- Format snippets for readability
- Deduplicate results by file
- Enforce limits (max files, max tokens)
- Apply heuristics (importance, recency)
- Generate and manage implementation plans (v1.4.0+)
- Track plan execution and versioning (v1.4.0+)

**What it does NOT do**:
- ❌ Index files
- ❌ Store vectors
- ❌ Talk to agents directly

**Key Services**:

#### ContextServiceClient (`serviceClient.ts`)
```typescript
semanticSearch(query, topK): SearchResult[]
getFile(path): string
getContextForPrompt(query, maxFiles): ContextBundle
```

#### PlanningService (`services/planningService.ts`) - v1.4.0+
```typescript
generatePlan(task, options): PlanResult
refinePlan(currentPlan, feedback): PlanResult
analyzeDependencies(steps): DependencyGraph
```

#### PlanPersistenceService (`services/planPersistenceService.ts`) - v1.4.0+
```typescript
savePlan(plan, options): SaveResult
loadPlan(planId): EnhancedPlanOutput
listPlans(filters): PlanMetadata[]
deletePlan(planId): boolean
```

#### ExecutionTrackingService (`services/executionTrackingService.ts`) - v1.4.0+
```typescript
initializeExecution(plan): PlanExecutionState
startStep(planId, stepNumber): StepExecutionState
completeStep(planId, stepNumber, options): StepExecutionState
failStep(planId, stepNumber, options): StepExecutionState
getProgress(planId): ExecutionProgress
```

#### ApprovalWorkflowService (`services/approvalWorkflowService.ts`) - v1.4.0+
```typescript
createPlanApprovalRequest(plan): ApprovalRequest
createStepApprovalRequest(plan, stepNumber): ApprovalRequest
respondToApproval(requestId, action, comments): ApprovalResult
```

#### PlanHistoryService (`services/planHistoryService.ts`) - v1.4.0+
```typescript
recordVersion(plan, changeType, description): void
getHistory(planId, options): PlanHistory
generateDiff(planId, fromVersion, toVersion): PlanDiff
rollback(planId, version, reason): EnhancedPlanOutput
```

#### ReactiveReviewService (`ReactiveReviewService.ts`) - v1.7.1+
```typescript
createReviewSession(metadata): string
startReview(sessionId): void
getReviewStatus(sessionId): ReviewStatus
pauseReview(sessionId): void
resumeReview(sessionId): void
```

#### CodeReviewService (`services/CodeReviewService.ts`) - v1.7.0+
```typescript
reviewChanges(diff, options): ReviewResult
reviewGitDiff(options): ReviewResult
```


**Context Bundle Format**:
```typescript
  files: Array<{
    path: string;
    snippets: Array<{
      text: string;
      lines: string;
    }>;
  }>;
  hints: string[];
}
```

### Layer 2.5: Internal Shared Handlers

**Location**: `src/internal/handlers/`

**Purpose**: Provide shared internal logic used by multiple MCP tools while preserving
tool-specific formatting in Layer 3.

**Responsibilities**:
- Wrap retrieval pipeline with consistent timing and caching hooks
- Provide shared context assembly helpers (bundles + snippets)
- Provide prompt enhancement helpers used by AI tools
- Offer disabled-by-default performance hooks (cache/batching/embedding reuse)

**What it does NOT do**:
- ❌ Expose MCP tools directly
- ❌ Change tool schemas or outputs
- ❌ Apply tool-specific formatting

**Key Handlers**:
```typescript
internalRetrieveCode(query, serviceClient, options): InternalRetrieveResult
internalContextBundle(query, serviceClient, options): ContextBundle
internalContextSnippet(results, maxFiles, maxChars): string | null
internalPromptEnhancer(prompt, serviceClient): string
```

### Layer 3: MCP Interface Layer

**Location**: `src/mcp/server.ts`, `src/mcp/tools/`

**Purpose**: Protocol adapter that lets agents communicate with the service layer.

**Responsibilities**:
- Expose tools via MCP protocol
- Validate input/output
- Map tool calls to service layer methods
- Stay stateless

**What it does NOT do**:
- ❌ Business logic
- ❌ Retrieval logic
- ❌ Formatting decisions

**Selected tool families** (historical enumeration; see the live `tool_manifest` / `tools/list` for the current inventory):

#### Core Context Tools
1. **index_workspace** - Index workspace files
2. **codebase_retrieval** - Semantic search (JSON output)
3. **semantic_search** - Semantic search (markdown output)
4. **get_file** - Retrieve file contents
5. **get_context_for_prompt** - Get context bundle
6. **enhance_prompt** - AI-powered prompt enhancement
7. **tool_manifest** - List available tools

#### Index Management Tools
8. **index_status** - View index health
9. **reindex_workspace** - Rebuild index
10. **clear_index** - Clear index state

#### Memory Tools (v1.4.1)
11. **add_memory** - Store persistent memory
12. **list_memories** - List stored memories

#### Planning Tools (v1.4.0+)
13. **create_plan** - Generate implementation plans
14. **refine_plan** - Refine existing plans
15. **visualize_plan** - Generate diagrams
16. **execute_plan** - Execute plan steps (automated)

#### Plan Persistence Tools (v1.4.0+)
17. **save_plan** - Save plans to storage
18. **load_plan** - Load saved plans
19. **list_plans** - List plans with filters
20. **delete_plan** - Delete plans

#### Approval Workflow Tools (v1.4.0+)
21. **request_approval** - Create approval requests
22. **respond_approval** - Respond to approvals

#### Execution Tracking Tools (v1.4.0+)
23. **start_step** - Mark step as in-progress
24. **complete_step** - Mark step as completed
25. **fail_step** - Mark step as failed
26. **view_progress** - View execution progress

#### History & Versioning Tools (v1.4.0+)
27. **view_history** - View plan version history
28. **compare_plan_versions** - Compare versions
29. **rollback_plan** - Rollback to previous version

#### Code Review Tools (v1.7.0+)
30. **review_changes** - AI-powered code review from diff
31. **review_git_diff** - Automatic git review

#### Reactive Review Tools (v1.7.1 - v1.8.0)
32. **reactive_review_pr** - Start reactive review session
33. **get_review_status** - Track reactive progress
34. **pause_review** - Pause active session
35. **resume_review** - Resume session
36. **get_review_telemetry** - Performance metrics
37. **scrub_secrets** - Remove secrets from content
38. **validate_content** - Multi-tier content validation

**Example Tool Definitions**:

1. **semantic_search**
   - Input: `{ query: string, top_k?: number }`
   - Output: Formatted search results
   - Use case: Find specific code patterns

2. **get_file**
   - Input: `{ path: string }`
   - Output: Complete file contents
   - Use case: Retrieve full file after search

3. **create_plan** (v1.4.0+)
   - Input: `{ task: string, max_context_files?: number, generate_diagrams?: boolean }`
   - Output: Structured plan with steps, dependencies, diagrams
   - Use case: Generate implementation plans

4. **get_context_for_prompt**
   - Input: `{ query: string, max_files?: number }`
   - Output: Rich context bundle
   - Use case: Primary tool for prompt enhancement

### Layer 4: Agent Clients

**Location**: External (Codex CLI, Cursor, etc.)

**Purpose**: Consume context and generate responses.

**Agent Responsibilities**:
- Decide when to call tools
- Decide how to use context
- Generate final answers

**What the system does NOT do**:
- ❌ Generate answers
- ❌ Make decisions for agents
- ❌ Interpret results

### Layer 5: Storage Backend

**Location**: Local workspace state and runtime persistence files

**Purpose**: Persist embeddings and metadata.

**Responsibilities**:
- Store vector embeddings
- Store file metadata
- Support fast vector similarity search

**Storage Options** (historical reference):
- Qdrant (recommended)
- SQLite (simple)
- Hybrid (future)

## Data Flow

### Indexing Flow

```
File System
    ↓
Scanner (Layer 1)
    ↓
Chunker (Layer 1)
    ↓
Embedder (Layer 1)
    ↓
Vector Store (Layer 5)
```

### Prompt Enhancement Flow

```
Agent Prompt
    ↓
MCP Tool Call (Layer 3)
    ↓
Internal Handlers (Layer 2.5)
    ↓
Context Service (Layer 2)
    ↓
Engine Retrieval (Layer 1)
    ↓
Context Bundle (Layer 2)
    ↓
Agent Final Prompt (Layer 4)
```

## Design Principles

### 1. Separation of Concerns

Each layer has **one responsibility only**. Never collapse layers.

### 2. Clean Contracts

Interfaces between layers are well-defined and stable:
- Layer 1 ↔ Layer 2: CLI commands and JSON output
- Layer 2 ↔ Layer 3: TypeScript interfaces
- Layer 3 ↔ Layer 4: MCP protocol

### 3. Stateless MCP Layer

Layer 3 maintains no state. Each tool call is independent.

### 4. Agent-Agnostic

Local retrieval is exposed through the agent-agnostic MCP interface. Model-assisted server workflows are a separate provider boundary; the current provider is OpenAI session via Codex CLI. Clients need working MCP/tool support.

### 5. Local-First

- Local-native indexing, retrieval and symbol navigation use workspace-local state.
- The default stdio transport does not open an HTTP listener; HTTP is an explicit transport option.
- Provider-backed operations can launch Codex CLI and send context to its service. External source grounding is an explicit optional network operation. The client can independently send results to its own model.
- See [provider privacy and network boundaries](docs/providers/privacy-boundary.md); use offline mode, avoid external grounding, and apply OS network policy when a hard egress boundary is required.

## Planning Mode Architecture (v1.4.0+)

The planning system adds a complete workflow for AI-assisted software planning and execution tracking.

### Planning Services Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    MCP Tools Layer                          │
│  create_plan | refine_plan | visualize_plan                 │
│  save_plan | load_plan | list_plans | delete_plan           │
│  request_approval | respond_approval                        │
│  start_step | complete_step | fail_step | view_progress     │
│  view_history | compare_plan_versions | rollback_plan       │
└────────────────────┬────────────────────────────────────────┘
                     │
┌────────────────────┴────────────────────────────────────────┐
│                 Planning Services Layer                     │
│                                                              │
│  ┌──────────────────┐  ┌──────────────────────┐            │
│  │ PlanningService  │  │ PlanPersistenceService│            │
│  │ - generatePlan() │  │ - savePlan()          │            │
│  │ - refinePlan()   │  │ - loadPlan()          │            │
│  │ - analyzeDeps()  │  │ - listPlans()         │            │
│  └──────────────────┘  └──────────────────────┘            │
│                                                              │
│  ┌──────────────────┐  ┌──────────────────────┐            │
│  │ExecutionTracking │  │ApprovalWorkflow      │            │
│  │ - startStep()    │  │ - createRequest()    │            │
│  │ - completeStep() │  │ - respondApproval()  │            │
│  │ - getProgress()  │  │ - trackHistory()     │            │
│  └──────────────────┘  └──────────────────────┘            │
│                                                              │
│  ┌──────────────────┐                                       │
│  │ PlanHistory      │                                       │
│  │ - recordVersion()│                                       │
│  │ - generateDiff() │                                       │
│  │ - rollback()     │                                       │
│  └──────────────────┘                                       │
└─────────────────────────────────────────────────────────────┘
                     │
┌────────────────────┴────────────────────────────────────────┐
│                  Storage Layer                              │
│  .context-engine/plans/                                     │
│  ├── index.json (plan metadata)                             │
│  ├── plan_abc123.json (plan data)                           │
│  └── history/                                               │
│      └── plan_abc123.json (version history)                 │
└─────────────────────────────────────────────────────────────┘
```

### Planning Workflow

1. **Plan Generation**
   - User provides task description
   - `PlanningService` retrieves relevant codebase context
   - AI generates structured plan with steps, dependencies, diagrams
   - Plan includes DAG analysis (topological sort, critical path, parallel groups)

2. **Plan Persistence**
   - Plans saved to `.context-engine/plans/` directory
   - Metadata tracked in `index.json`
   - Each plan has unique ID and version number

3. **Approval Workflow** (Optional)
   - Create approval requests for full plans or specific steps
   - Track approval status and comments
   - Support approve/reject/request_changes actions

4. **Execution Tracking**
   - Initialize execution state from saved plan
   - Track step states: pending → ready → in_progress → completed/failed/skipped
   - Automatically unlock dependent steps when prerequisites complete
   - Calculate real-time progress percentage

5. **Version History**
   - Every plan modification creates new version
   - Track changes with timestamps and descriptions
   - Generate diffs between versions
   - Support rollback to previous versions

### Key Data Structures

**EnhancedPlanOutput**:
```typescript
{
  id: string;
  version: number;
  goal: string;
  scope: { included, excluded, assumptions, constraints };
  mvp_features: string[];
  nice_to_have_features: string[];
  architecture: { notes, patterns_used, diagrams };
  risks: Array<{ issue, mitigation, likelihood }>;
  milestones: Array<{ name, steps_included, estimated_time }>;
  steps: Array<{
    step_number: number;
    title: string;
    description: string;
    files_to_modify: string[];
    files_to_create: string[];
    depends_on: number[];
    blocks: number[];
    can_parallel_with: number[];
    priority: 'high' | 'medium' | 'low';
    estimated_effort: string;
    acceptance_criteria: string[];
  }>;
  dependency_graph: {
    nodes, edges, critical_path, parallel_groups, execution_order
  };
  testing_strategy: { unit, integration, coverage_target };
  confidence_score: number;
  questions_for_clarification: string[];
}
```

**PlanExecutionState**:
```typescript
{
  plan_id: string;
  status: 'ready' | 'executing' | 'completed' | 'failed';
  steps: Array<{
    step_number: number;
    status: 'pending' | 'ready' | 'in_progress' | 'completed' | 'failed' | 'skipped';
    started_at?: string;
    completed_at?: string;
    duration_ms?: number;
    error?: string;
    notes?: string;
  }>;
  current_steps: number[];
  ready_steps: number[];
  blocked_steps: number[];
}
```

## Extension Points

### Adding New Tools

1. Create tool handler in `src/mcp/tools/`
2. Define input schema
3. Implement handler function
4. Register in `src/mcp/server.ts`

Example:
```typescript
// src/mcp/tools/myTool.ts
export const myTool = {
  name: 'my_tool',
  description: 'Does something useful',
  inputSchema: { /* ... */ }
};

export async function handleMyTool(args, serviceClient) {
  // Implementation
}
```

### Adding Service Methods

Add methods to `ContextServiceClient` in `src/mcp/serviceClient.ts`:

```typescript
async myServiceMethod(params): Promise<Result> {
  // Call retrieval/runtime layer or process data
  // Apply Layer 2 logic (formatting, deduplication, etc.)
  return result;
}
```

### Future Enhancements

These can be added **without architectural changes**:

- File watchers (Layer 1)
- Incremental indexing (Layer 1)
- Multi-repo support (Layer 2)
- Role-based filtering (Layer 2)
- Hybrid search (Layer 1)
- Caching (Layer 2)
- Custom context strategies (Layer 2)

## Security Considerations

### Authentication

- Local retrieval does not require an internal AI provider login.
- AI-assisted workflows use the configured OpenAI session provider through the Codex CLI; the separately installed provider handles its own session/authentication.
- Do not place credentials in code or indexable files.

### Data Privacy

- The active local-native retrieval path does not depend on the legacy provider.
- The distinction between local and provider-backed tools is described in [the privacy boundary](docs/providers/privacy-boundary.md).
- Optional telemetry/observability settings and the MCP client's own model transport must be considered separately; no absolute no-egress guarantee is implied.

### Input Validation

- All tool inputs validated in Layer 3
- Path traversal prevention in file access
- Query sanitization before CLI execution

## Performance Considerations

### Indexing

- Initial indexing can be slow for large codebases
- Incremental updates are faster
- Respects `.gitignore` and `.augmentignore`

### Search

- Vector search is fast (< 100ms typically)
- Results limited by `top_k` parameter
- Deduplication adds minimal overhead

### Context Bundling

- Limited by `max_files` parameter
- Snippet extraction is fast
- Formatting is lightweight

## Monitoring and Debugging

### Logs

- Server logs to stderr
- Codex CLI: Check `~/.codex/config.toml` and use `codex mcp list`
- Provider logs: check the configured client/runtime documentation

### Debugging Tools

- MCP Inspector for interactive testing
- Direct runtime testing with `node dist/index.js --workspace ... --index`
- TypeScript source maps for stack traces

## Testing Strategy

See [docs/archive/TESTING.md](docs/archive/TESTING.md) for comprehensive testing guide.

## References

- [docs/archive/plan.md](docs/archive/plan.md) - Original architecture plan
- [MCP Documentation](https://modelcontextprotocol.io/)
- [Context Engine docs index](docs/archive/INDEX.md)
