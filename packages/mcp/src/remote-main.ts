#!/usr/bin/env node
// remote-main.ts - entry point of the hosted remote MCP server, run by
// packages/mcp/Dockerfile.remote. The stdio bin (cli.ts) is separate and unchanged.
//
// Boot order, all fail-closed: refuse any forbidden env var, parse config, build one server as a
// self-check of the 46-tool surface, then listen. SIGTERM (Cloud Run's stop signal) and SIGINT
// drain requests in flight and exit 0.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { assertRemoteBootEnv, remoteConfigFromEnv } from './remote-env.js';
import {
  jsonLineLogger,
  startRemoteHttpServer,
  type RemoteHttpDeps,
  type RunningRemoteServer,
} from './remote-http.js';
import { HOSTED_REMOTE_TOOL_COUNT, createRemoteMcpServer } from './remote-tools.js';
import { VERSION } from './server.js';

/** Cloud Run allows 10 s after SIGTERM; drain for 8 s, then force-close the sockets. */
export const SHUTDOWN_GRACE_MS = 8_000;

/** Validate env, self-check the tool surface, and start listening. Throws on any bad config. */
export async function bootRemoteServer(
  env: NodeJS.ProcessEnv,
  deps: RemoteHttpDeps = {},
): Promise<RunningRemoteServer> {
  assertRemoteBootEnv(env);
  const config = remoteConfigFromEnv(env);
  // The placeholder key never leaves the process: building a server makes no upstream call.
  await createRemoteMcpServer('boot-self-check', { ...config, fetch: deps.fetch }).close();
  const running = await startRemoteHttpServer(config, deps);
  (deps.log ?? jsonLineLogger)({
    level: 'info',
    msg: 'predictefy-mcp-remote ready',
    version: VERSION,
    port: config.port,
    tools: HOSTED_REMOTE_TOOL_COUNT,
  });
  return running;
}

/** Drain and exit on the first SIGTERM or SIGINT. Later signals are absorbed by the guard, so
 * Node's default immediate termination never runs during the drain window. */
export function installShutdown(
  target: Pick<NodeJS.Process, 'on'>,
  running: RunningRemoteServer,
  exit: (code: number) => void,
  log = jsonLineLogger,
): void {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log({ level: 'info', msg: 'predictefy-mcp-remote stopping', signal });
    void running.close(SHUTDOWN_GRACE_MS).then(() => exit(0));
  };
  target.on('SIGTERM', () => stop('SIGTERM'));
  target.on('SIGINT', () => stop('SIGINT'));
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  bootRemoteServer(process.env)
    .then((running) => installShutdown(process, running, (code) => process.exit(code)))
    .catch((err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      jsonLineLogger({ level: 'error', msg: 'predictefy-mcp-remote failed to start', error });
      process.exit(1);
    });
}
