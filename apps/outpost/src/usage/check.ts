#!/usr/bin/env tsx
/**
 * One survey, printed as the JSON HQ would get: `tsx apps/outpost/src/usage/check.ts` on any device, to see what its
 * probes find. Prints only what the protocol allows, so it is safe in a task's log. Sends nothing to HQ.
 */
import { survey } from "./index.js";

console.log(JSON.stringify(await survey(), null, 1));
