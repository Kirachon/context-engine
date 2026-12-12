import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'node:fs';

// Independent tools/list baseline. Review intentional public contract changes
// in the fixture; never rebuild the expectation from the live tool definitions.
const baseline = JSON.parse(
  readFileSync(new URL('../fixtures/default-retrieval-schemas.json', import.meta.url), 'utf8')
) as Record<string, unknown>;

function contract({ inputSchema, outputSchema }: Tool): unknown {
  // Ignore wording and set ordering, not nested field names (even a property
  // called "description"), defaults, required fields or validation constraints.
  return JSON.parse(JSON.stringify({ inputSchema, outputSchema }, (key, value: unknown) => {
    if ((key === 'description' || key === 'title') && typeof value === 'string') return undefined;
    if (['required', 'type', 'enum'].includes(key) && Array.isArray(value)) return [...value].sort();
    return value;
  }));
}

async function listDefaultTools(): Promise<Tool[]> {
  const client = new Client({ name: 'schema-test', version: '1.0.0' });
  const server = new Server(
    { name: 'schema-test-server', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  // Registration can read feature flags at import time. Exercise the default
  // surface even if a developer has opted into an experiment in their shell.
  const defaults: NodeJS.ProcessEnv = { ...process.env, CONTEXT_ENGINE_OFFLINE_ONLY: '1' };
  for (const key of Object.keys(defaults)) {
    if (key.startsWith('CE_')) delete defaults[key];
  }
  const env = jest.replaceProperty(process, 'env', defaults);
  try {
    const { attachMcpHandlers } = await import('../../src/mcp/attachMcpHandlers.js');
    attachMcpHandlers(server, {} as never); // Listing tools never calls a service.
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools: Tool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        if (seen.has(cursor)) throw new Error('MCP tools/list repeated a cursor');
        seen.add(cursor);
      }
    } while (cursor !== undefined);
    return tools;
  } finally {
    env.restore();
    await Promise.all([client.close(), server.close()]);
  }
}

describe('default retrieval contracts advertised by MCP tools/list', () => {
  let tools: Tool[];
  beforeAll(async () => {
    tools = await listDefaultTools();
  });

  it.each([
    'codebase_retrieval',
    'semantic_search',
    'symbol_search',
    'symbol_definition',
    'symbol_references',
  ])('%s advertises the reviewed input and output schemas', (name) => {
    const matches = tools.filter((tool) => tool.name === name);
    expect(matches).toHaveLength(1);
    expect(contract(matches[0])).toEqual(baseline[name]);
  });
});
