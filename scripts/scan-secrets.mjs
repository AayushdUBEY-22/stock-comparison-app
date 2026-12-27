// Secret scan for CI/local: high-confidence patterns over tracked files.
// Exits 1 on findings. Test fixtures with disposable passwords are allowlisted by path.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
const files = execSync("git ls-files", { encoding: "utf8" }).trim().split("\n")
  .filter((f) => !f.includes("/test/") && !f.endsWith("scan-secrets.mjs") && !f.endsWith("package-lock.json"));
const patterns = [
  /AKIA[0-9A-Z]{16}/, /ghp_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-[A-Za-z0-9]{32,}/, /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/, /AIza[0-9A-Za-z_-]{30,}/,
];
let bad = 0;
for (const f of files) {
  let text; try { text = readFileSync(f, "utf8"); } catch { continue; }
  for (const re of patterns) if (re.test(text)) { console.error(`secret pattern in ${f}: ${re}`); bad++; }
}
console.log(bad ? `FAIL: ${bad} finding(s)` : `secret scan clean (${files.length} files)`);
process.exit(bad ? 1 : 0);
