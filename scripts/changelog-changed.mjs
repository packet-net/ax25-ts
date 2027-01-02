// Add a line to CHANGELOG.md under [Unreleased] / Changed: node scripts/changelog-changed.mjs "- text"
import { readFileSync, writeFileSync } from "node:fs";

const file = "CHANGELOG.md";
const text = readFileSync(file, "utf8");
const start = text.indexOf("## [Unreleased]\n");
if (start < 0) throw new Error(`${file} has no [Unreleased] section`);
const end = text.indexOf("\n## [", start + 1);
const section = text.slice(start, end);
const line = process.argv[2];
const heading = "### Changed\n\n";
const next = section.includes(heading)
  ? section.replace(heading, () => `${heading}${line}\n`)
  : `${section.trimEnd()}\n\n${heading}${line}\n`;
writeFileSync(file, text.slice(0, start) + next + text.slice(end));
