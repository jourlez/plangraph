#!/usr/bin/env node
// plangraph-mcp: the read-only MCP server (stdio) of plangraph. The plugin bundles it in mcp/servers.json (declared in plugin.json), off by default, switched on by the plugin option `mcp` (PLANGRAPH_MCP_OPTION or CLAUDE_PLUGIN_OPTION_MCP is `on`) or by a PLANGRAPH_MCP=on variable;
// without the plugin an owner adds it by hand (docs/MCP.md). Tools: ticket, status, graph, check, forecast, try (dry run only), flow; the protocol is in src/mcp.ts.
// The repository is PLANGRAPH_PROJECT_DIR when the plugin's mcp/servers.json set it from ${CLAUDE_PROJECT_DIR} and that directory holds a plan, else the working directory the client starts the server in; the plan dir follows the CLI rules (PLANGRAPH_DIR, .plangraphrc).
// With no graph directory, or with the option off, `initialize` succeeds, tools/list is empty, tools/call gives one fixed error result; exit 0 and nothing on stderr.
// stdout carries only JSON-RPC lines; nothing is logged. It exits when stdin closes, after answering what it already read.
import fs from 'node:fs';
import path from 'node:path';
import { nodeSupported, floorMessage } from '../src/floor.js';

export interface McpHost {
  version: string; // process.version, with the leading v
  versions: string; // process.versions.node
  env: Record<string, string | undefined>;
  cwd: string;
  stdin: AsyncIterable<Uint8Array | string>;
  stdout: { write(chunk: string): unknown; on(event: 'error', listener: () => void): unknown };
  stderr: { write(chunk: string): unknown };
}

/** The directory the server runs the CLI rules in: PLANGRAPH_PROJECT_DIR (mcp/servers.json passes ${CLAUDE_PROJECT_DIR}) when it is an absolute path whose plan
 *  directory exists, else the process working directory. The graph directory is resolved the way the CLI does (PLANGRAPH_DIR, .plangraphrc, .plangraph). Never throws. */
export async function projectCwd(env: Record<string, string | undefined>, cwd: string): Promise<string> {
  const p = String(env.PLANGRAPH_PROJECT_DIR ?? '').trim();
  if (p === '' || !path.isAbsolute(p)) return cwd;
  try {
    const { makeContext } = await import('../src/context.ts');
    const silent = { out() { /* nothing printed */ }, err() { /* nothing printed */ } };
    const ctx = makeContext({ cwd: p, env, io: silent as never, stdin: { isTTY: false, read: () => '' } as never });
    return fs.statSync(ctx.dir).isDirectory() ? p : cwd;
  } catch { return cwd; }
}

/** Runs the server on the given streams and returns the exit code: 3 below the Node floor, otherwise 0 once stdin is drained. */
export async function main(host: McpHost): Promise<number> {
  if (!nodeSupported(host.versions)) {
    host.stderr.write(`${floorMessage(host.version)}\n`);
    return 3;
  }
  const { createServer, serve } = await import('../src/mcp.ts');
  let open = true;
  host.stdout.on('error', () => { open = false; }); // the client went away (EPIPE): stop writing, finish reading
  const write = (line: string) => { if (open) host.stdout.write(`${line}\n`); };
  await serve(host.stdin, write, createServer({ env: host.env, cwd: await projectCwd(host.env, host.cwd) }));
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main({ version: process.version, versions: process.versions.node, env: process.env, cwd: process.cwd(), stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
}
