/** The script of the standalone data-product skill, for Node 18+ and Bun. */
import { runDataProductCli } from "./command.ts";

// `exitCode` instead of `exit()`, which can cut off output that is still on its way to a pipe.
process.exitCode = runDataProductCli(process.argv.slice(2), (line) => console.log(line));
