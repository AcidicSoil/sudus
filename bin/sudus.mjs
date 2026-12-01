#!/usr/bin/env node
// bin/sudus.mjs
import { main } from '../lib/commands/cli.mjs';
process.exitCode = await main(process.argv.slice(2));
