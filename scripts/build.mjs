import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "src");
const distDir = path.join(root, "dist");

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

for (const name of fs.readdirSync(srcDir)) {
  if (!name.endsWith(".ts") || name === "extension.ts") continue;
  const raw = fs.readFileSync(path.join(srcDir, name), "utf8");
  const stripped = stripTypeScriptTypes(raw, { mode: "strip" })
    .replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/g, "$1.js$2");
  fs.writeFileSync(path.join(distDir, name.replace(/\.ts$/, ".js")), stripped);
}
