// Writes known-versions.txt for preflight-readonly.ps1: the SHA-256 of every
// release file (line endings ignored) and the versions that contain it.
//   node scripts/release/combined-pricing/make-known-versions.mjs <commit>...
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PATHS = ["app", "components", "hooks", "lib", "types", "public", "prisma", "instrumentation.ts", "proxy.ts", "middleware.ts", "next.config.ts", "package.json", "package-lock.json", "postcss.config.mjs", "tsconfig.json"];
const git = (args, input) => execFileSync("git", args, { input, maxBuffer: 1 << 30 });
const commits = process.argv.slice(2).map((c) => git(["rev-parse", `${c}^{commit}`]).toString().trim());
if (!commits.length || commits.length > 9) throw new Error("Name 1 to 9 commits.");
const files = new Map(); // "path\tblob" -> version digits
commits.forEach((c, i) => {
  for (const row of git(["ls-tree", "-r", "-z", c, "--", ...PATHS]).toString().split("\0").filter(Boolean)) {
    const [meta, path] = row.split("\t");
    const key = `${path}\t${meta.split(" ")[2]}`;
    files.set(key, (files.get(key) ?? "") + (i + 1));
  }
});
const blobs = [...new Set([...files.keys()].map((k) => k.split("\t")[1]))];
const out = git(["cat-file", "--batch"], blobs.join("\n") + "\n");
const hash = new Map();
for (let at = 0; at < out.length; ) {
  const end = out.indexOf(10, at);
  const [blob, , size] = out.subarray(at, end).toString().split(" ");
  const body = out.subarray(end + 1, end + 1 + Number(size));
  hash.set(blob, createHash("sha256").update(body.filter((b) => b !== 13)).digest("hex"));
  at = end + 2 + Number(size);
}
const rows = [...files].map(([k, v]) => { const [path, blob] = k.split("\t"); return `${hash.get(blob)} ${v} ${path}`; }).sort((a, b) => (a.slice(65) < b.slice(65) ? -1 : 1));
writeFileSync(fileURLToPath(new URL("known-versions.txt", import.meta.url)), [...commits.map((c, i) => `# ${i + 1} ${c}`), ...rows].join("\n") + "\n");
console.log(`${commits.length} versions, ${rows.length} rows`);
