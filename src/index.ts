#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createSharedRuntime } from './protocol/runtime.js';
import { createMcpServer } from './server.js';

const transport = process.argv.includes('--transport')
  ? process.argv[process.argv.indexOf('--transport') + 1]
  : 'http';

if (transport !== 'http' && transport !== 'stdio') {
  console.error('Usage: mcp-demo [--transport stdio|http]');
  process.exit(1);
}

const runtime = await createSharedRuntime();

if (transport === 'stdio') {
  const handle = serveStdio((context) => createMcpServer(runtime, { era: context.era }));
  console.error('MCP Demo is ready on stdio. Logs stay on stderr; stdout is the MCP channel.');
  const shutdown = async () => {
    await handle.close();
    runtime.close();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
} else {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? '127.0.0.1';
  const handler = createMcpHandler((context) =>
    createMcpServer(runtime, {
      era: context.era,
      statelessHttp: true,
      publishResourceUpdated: (uri) => handler.notify.resourceUpdated(uri),
    }),
  );
  const nodeHandler = toNodeHandler(handler);
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const dashboard = await readFile(runtime.appHtmlPath, 'utf8');
  const server = createServer((request, response) => {
    if (!validateHost(request, response) || !validateOrigin(request, response)) return;
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (pathname === '/mcp') {
      // The SDK's duck type uses required optional properties, unlike Node's IncomingMessage.
      void nodeHandler(request as unknown as Parameters<typeof nodeHandler>[0], response);
      return;
    }
    if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(dashboard);
      return;
    }
    if (request.method === 'GET' && pathname === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', transport: 'streamable-http' }));
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Not found. Use /mcp for MCP or / for the Release Dashboard.');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  console.error(`MCP Demo: http://localhost:${port}/mcp`);
  console.error(`Release Dashboard: http://localhost:${port}/`);

  const shutdown = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handler.close();
    runtime.close();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}
