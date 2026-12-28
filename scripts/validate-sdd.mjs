#!/usr/bin/env node
/**
 * Deterministic SDD Framework validator (zero external dependencies).
 * Checks:
 *  1. Required canonical .sdd/ files exist
 *  2. JSON schemas under schemas/ parse cleanly
 *  3. Portable SKILL.md frontmatter (name, description, folder match, line budget, Exit Criteria)
 *  4. Runtime adapters, Spec Engine adapters, and Domain Pack manifests contain required keys
 *  5. Cross-file path references in .sdd/config.yaml and .sdd/skills.yaml resolve on disk
 */

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const errors = [];
const warnings = [];

function checkExists(relPath, label = relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required file: ${label} (${relPath})`);
    return false;
  }
  return true;
}

function walkFiles(dir, predicate, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, acc);
    } else if (predicate(full, entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function parseSimpleFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const fm = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (kv) {
      fm[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
    }
  }
  return fm;
}

function checkYamlKeys(relPath, requiredKeys) {
  if (!checkExists(relPath)) return;
  const text = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  for (const key of requiredKeys) {
    const re = new RegExp(`^${key}:`, "m");
    if (!re.test(text)) {
      errors.push(`${relPath}: missing required top-level key '${key}:'`);
    }
  }
  return text;
}

// 1. Canonical .sdd/ files: of the framework itself at the root, and of the active project in .sdd/workspace.yaml
const projectRoots = [];
if (fs.existsSync(path.join(ROOT, ".sdd/config.yaml"))) projectRoots.push(ROOT);
const wsFile = path.join(ROOT, ".sdd/workspace.yaml");
if (fs.existsSync(wsFile)) {
  const m = fs.readFileSync(wsFile, "utf8").match(/^active_project:\s*"?([^"\r\n]+)"?/m);
  if (m && m[1]) projectRoots.push(path.resolve(ROOT, m[1].trim()));
}
if (projectRoots.length === 0) projectRoots.push(ROOT);

function checkProjectExists(projectRoot, relPath, label = relPath) {
  const full = path.resolve(projectRoot, relPath);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required file: ${label} (${path.relative(ROOT, full)})`);
    return false;
  }
  return true;
}

function checkProjectYamlKeys(projectRoot, relPath, requiredKeys) {
  if (!checkProjectExists(projectRoot, relPath)) return;
  const full = path.resolve(projectRoot, relPath);
  const text = fs.readFileSync(full, "utf8");
  for (const key of requiredKeys) {
    const re = new RegExp(`^${key}:`, "m");
    if (!re.test(text)) {
      errors.push(`${path.relative(ROOT, full)}: missing required top-level key '${key}:'`);
    }
  }
  return text;
}

const requiredSddFiles = [
  ".sdd/config.yaml",
  ".sdd/context.yaml",
  ".sdd/skills.yaml",
  ".sdd/tools.yaml",
  ".sdd/constitution.md",
  ".sdd/glossary.md",
];
const projects = [...new Set(projectRoots)].map((projectRoot) => {
  for (const f of requiredSddFiles) checkProjectExists(projectRoot, f);
  const configText = checkProjectYamlKeys(projectRoot, ".sdd/config.yaml", [
    "version",
    "project",
    "governance",
    "domain_packs",
    "adapters",
    "model_policy",
  ]);
  checkProjectYamlKeys(projectRoot, ".sdd/context.yaml", [
    "schema_version",
    "initiative",
    "stage",
    "decisions",
    "gates",
    "checks",
    "tasks",
  ]);
  const skillsRegistryText = checkProjectYamlKeys(projectRoot, ".sdd/skills.yaml", [
    "version",
    "skill_roots",
    "stages",
  ]);
  checkProjectYamlKeys(projectRoot, ".sdd/tools.yaml", ["version", "capabilities"]);
  return { projectRoot, configText, skillsRegistryText };
});

// 2. JSON Schemas
const schemaFiles = walkFiles(path.join(ROOT, "schemas"), (_, name) => name.endsWith(".json") && name !== "SOURCES.json");
if (schemaFiles.length === 0) {
  errors.push("No JSON schemas found under schemas/");
}
for (const file of schemaFiles) {
  const rel = path.relative(ROOT, file);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed.$schema || !parsed.title) {
      warnings.push(`${rel}: missing $schema or title`);
    }
  } catch (err) {
    errors.push(`${rel}: invalid JSON (${err.message})`);
  }
}

// 3. Portable SKILL.md checks
const skillFiles = walkFiles(path.join(ROOT, "skills"), (_, name) => name === "SKILL.md");
if (skillFiles.length === 0) {
  errors.push("No SKILL.md files found under skills/");
}
const discoveredSkills = new Set();
for (const file of skillFiles) {
  const rel = path.relative(ROOT, file);
  const content = fs.readFileSync(file, "utf8");
  const lines = content.split(/\r?\n/).length;
  const fm = parseSimpleFrontmatter(content);
  const dirName = path.basename(path.dirname(file));

  if (!fm) {
    errors.push(`${rel}: missing YAML frontmatter`);
    continue;
  }
  if (!fm.name) errors.push(`${rel}: frontmatter missing 'name'`);
  if (!fm.description) errors.push(`${rel}: frontmatter missing 'description'`);
  if (fm.name && fm.name !== dirName) {
    errors.push(`${rel}: frontmatter name '${fm.name}' does not match directory '${dirName}'`);
  }
  if (fm.name) discoveredSkills.add(fm.name);

  const isUpstream = rel.startsWith("skills/upstream/");
  if (!isUpstream) {
    if (lines > 250) {
      warnings.push(`${rel}: ${lines} lines exceeds progressive-disclosure target of 250 lines`);
    }
    if (!content.includes("## Exit Criteria")) {
      errors.push(`${rel}: missing '## Exit Criteria' section`);
    }
  }
  if (rel.startsWith("skills/standalone/")) {
    const bundleDir = path.dirname(file);
    if (!fs.existsSync(path.join(bundleDir, "README.md"))) {
      errors.push(`${rel}: standalone skill bundle must include a co-located README.md adaptation guide`);
    }
    if (/\bbun run qa\b/.test(content)) {
      errors.push(`${rel}: standalone skill SKILL.md must not depend on SDD Forge repo script 'bun run qa'`);
    }
  }
}

// 4. Adapter & Domain Pack manifests
const runtimeAdapters = walkFiles(path.join(ROOT, "adapters/runtimes"), (_, n) => n.endsWith(".yaml"));
for (const file of runtimeAdapters) {
  checkYamlKeys(path.relative(ROOT, file), [
    "id",
    "discovery",
    "invocation",
    "tool_map",
    "model_tiers",
    "hooks",
    "obligations",
  ]);
}

const specAdapters = walkFiles(path.join(ROOT, "adapters/spec-engines"), (_, n) => n.endsWith(".yaml"));
for (const file of specAdapters) {
  checkYamlKeys(path.relative(ROOT, file), [
    "id",
    "layout",
    "format_rules",
    "command_map",
    "sync",
    "change_tiers",
  ]);
}

const packManifests = walkFiles(path.join(ROOT, "skills/packs"), (_, n) => n === "pack.yaml");
for (const file of packManifests) {
  checkYamlKeys(path.relative(ROOT, file), [
    "id",
    "applies_to",
    "stage_hooks",
    "gate_escalations",
  ]);
}

// 5. Cross-file reference validation from each project's .sdd/config.yaml and .sdd/skills.yaml
for (const { projectRoot, configText, skillsRegistryText } of projects) {
  if (configText) {
    const pathRefs = [...configText.matchAll(/(?:path|adapter_spec):\s*"([^"]+)"/g)].map((m) => m[1]);
    for (const ref of pathRefs) {
      checkProjectExists(projectRoot, ref, `.sdd/config.yaml reference '${ref}'`);
    }
  }

  if (skillsRegistryText) {
    const checklistRefs = [...skillsRegistryText.matchAll(/- "([^"]*skills\/[^"]+\.md)"/g)].map((m) => m[1]);
    for (const ref of checklistRefs) {
      checkProjectExists(projectRoot, ref, `.sdd/skills.yaml checklist '${ref}'`);
    }
    const primaryRefs = [...skillsRegistryText.matchAll(/primary:\s*"([^"]+)"/g)].map((m) => m[1]);
    for (const skillName of primaryRefs) {
      if (!discoveredSkills.has(skillName)) {
        errors.push(`${path.relative(ROOT, path.join(projectRoot, ".sdd/skills.yaml"))} references unknown primary skill '${skillName}'`);
      }
    }
  }
}

// Summary output
console.log(
  `SDD Validator: checked ${schemaFiles.length} schemas, ${skillFiles.length} skills, ${runtimeAdapters.length} runtime adapters, ${specAdapters.length} spec-engine adapters, ${packManifests.length} domain packs.`
);

if (warnings.length > 0) {
  console.warn("\nWarnings:");
  for (const w of warnings) console.warn(`  - ${w}`);
}

if (errors.length > 0) {
  console.error("\nErrors:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log("PASS: All SDD framework checks succeeded.");
