#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cargoToml = readFileSync(resolve(root, "Cargo.toml"), "utf8");
const editorPkg = JSON.parse(
  readFileSync(resolve(root, "editor", "package.json"), "utf8"),
);

// Extract `version = "..."` from the `[package]` section of Cargo.toml.
const pkgStart = cargoToml.search(/^\[package\]\r?$/m);
const pkgBody = pkgStart >= 0 ? cargoToml.slice(pkgStart).replace(/^\[package\]\r?\n/, "") : "";
const nextSection = pkgBody.search(/^\[/m);
const pkgSection = nextSection >= 0 ? pkgBody.slice(0, nextSection) : pkgBody;
const cargoVersion = pkgSection.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
const editorVersion = editorPkg.version;

if (!cargoVersion) {
  console.error("ERROR: Could not read [package] version from Cargo.toml");
  process.exit(1);
}
if (!editorVersion) {
  console.error("ERROR: Could not read version from editor/package.json");
  process.exit(1);
}
if (cargoVersion !== editorVersion) {
  console.error(
    `ERROR: Version mismatch: Cargo.toml has ${cargoVersion} but editor/package.json has ${editorVersion}`,
  );
  process.exit(1);
}

const tagArg = process.argv[2];
if (tagArg !== undefined) {
  const expectedTag = `v${cargoVersion}`;
  if (tagArg !== expectedTag) {
    console.error(
      `ERROR: Tag ${tagArg} does not match expected ${expectedTag} (from Cargo.toml and editor/package.json)`,
    );
    process.exit(1);
  }
}

console.log(`OK: mc-replay-lib version ${cargoVersion}${tagArg ? ` matches tag ${tagArg}` : ""}`);
