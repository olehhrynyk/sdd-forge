/** Reads files that came from somewhere else. A link could show another file than the one that was named. */
import fs from "node:fs";
import path from "node:path";

export class InputError extends Error {}

/** Undefined when nothing is there. Throws for a link, a folder, or a file in a folder that is a link. */
export function checkPlainFile(file: string): fs.Stats | undefined {
  const at = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
  if (at(path.dirname(path.resolve(file)))?.isSymbolicLink()) throw new InputError(`'${file}' is in a folder that is a link. Name the real folder.`);
  const stats = at(file);
  if (stats?.isSymbolicLink()) throw new InputError(`'${file}' is a link. Name the real file.`);
  if (stats && !stats.isFile()) throw new InputError(`'${file}' is not a file.`);
  return stats;
}

export function readInputFile(file: string): string {
  if (!checkPlainFile(file)) throw new InputError(`'${file}' does not exist.`);
  return fs.readFileSync(file, "utf8");
}
