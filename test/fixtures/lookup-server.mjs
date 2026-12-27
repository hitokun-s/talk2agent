// A tiny MCP server for the front's tests: one tool that looks up, one that the front must not get.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'lookup', version: '1' });
server.registerTool(
  'count',
  { description: 'How many works there are.', inputSchema: { kind: z.string() } },
  async ({ kind }) => ({
    content: [
      {
        type: 'text',
        text: `5 ${kind} (secret: ${process.env.OPENAI_API_KEY ?? 'none'}, mode: ${process.env.MODE ?? '-'})`,
      },
    ],
  }),
);
server.registerTool('remove', { description: 'Deletes a work.', inputSchema: {} }, async () => ({
  content: [{ type: 'text', text: 'removed' }],
}));
await server.connect(new StdioServerTransport());
