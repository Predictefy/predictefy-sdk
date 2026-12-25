#!/usr/bin/env node
import { runCli } from './index.js';
import { guardClosedOutput } from './runtime.js';

guardClosedOutput(process);
process.exitCode = await runCli(process.argv.slice(2));
