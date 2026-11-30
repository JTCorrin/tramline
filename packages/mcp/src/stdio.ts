#!/usr/bin/env -S npx tsx
/**
 * The Tramline MCP server over stdio, for local agents:
 *
 *   TRAMLINE_URL=https://tramline.example.com TRAMLINE_TOKEN=tl_… tramline-mcp
 *
 * e.g. `claude mcp add tramline -e TRAMLINE_URL=… -e TRAMLINE_TOKEN=… -- npx tsx packages/mcp/src/stdio.ts`
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createClient } from '@tramline/client';
import { createTramlineServer } from './index';

const rawUrl = process.env.TRAMLINE_URL;
const token = process.env.TRAMLINE_TOKEN;
if (!rawUrl || !token) {
	console.error('Set TRAMLINE_URL and TRAMLINE_TOKEN (an API token from Settings → API tokens).');
	process.exit(1);
}

let parsed: URL;
try {
	parsed = new URL(rawUrl);
} catch {
	console.error('TRAMLINE_URL must be a valid URL.');
	process.exit(1);
}
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
	console.error('TRAMLINE_URL must use https:// (http:// is only allowed for localhost).');
	process.exit(1);
}
if (parsed.username || parsed.password) {
	console.error('TRAMLINE_URL must not contain credentials.');
	process.exit(1);
}

const client = createClient({ baseUrl: `${rawUrl.replace(/\/+$/, '')}/api/v1`, token });
await createTramlineServer(client).connect(new StdioServerTransport());
