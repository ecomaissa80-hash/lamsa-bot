// نشر البوت مع الأسرار: القيم تأتي من «Build variables and secrets» في كلاودفلير فقط (لا تُكتب في المستودع ولا تُطبع في السجل).
import { writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NAMES = ["ADMIN_TOKEN", "APP_SECRET", "PAGE_TOKEN", "PAGE_TOKENS"];
const secrets = {};
for (const n of NAMES) {
  let v = (process.env[n] || "").trim();
  if (n === "PAGE_TOKEN") { const m = v.match(/EAA[A-Za-z0-9]{40,}/); if (m) v = m[0]; }   // يقبل لصق السطر كله أو نص «معلومات التصحيح» ويستخرج الرمز وحده
  if (v) secrets[n] = v;
}

const args = ["wrangler", "deploy"];
let file = "";
if (Object.keys(secrets).length) {
  file = join(tmpdir(), "bot-secrets-" + process.pid + ".json");
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  args.push("--secrets-file", file);
}
console.log("أسرار مرفوعة مع النشر:", Object.keys(secrets).join(", ") || "لا شيء (تبقى الأسرار الحالية كما هي)");

if (process.env.DEPLOY_DRY === "1") { console.log("npx", args.join(" ")); if (file) rmSync(file, { force: true }); process.exit(0); }

const r = spawnSync("npx", args, { stdio: "inherit" });
if (file) rmSync(file, { force: true });
process.exit(r.status === null ? 1 : r.status);
