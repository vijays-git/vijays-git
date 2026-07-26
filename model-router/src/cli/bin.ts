#!/usr/bin/env node
/** Executable entrypoint. All logic lives in `./index.ts` so it stays testable. */
import { main } from './index.js';

process.exitCode = main();
