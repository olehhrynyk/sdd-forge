#!/usr/bin/env bun
/** The same program as a script of its own, for repositories without anything else of ours. */
import { runReconcileCli } from "./command.ts";

process.exitCode = runReconcileCli(process.argv.slice(2), (line) => console.log(line));
