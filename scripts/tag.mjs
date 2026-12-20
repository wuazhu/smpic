// 已经提交过、只差打 tag 和推送时用这个
//
// 用法:
//   npm run tag -- 0.1.1
import { execSync } from "node:child_process";

const v = (process.argv[2] || "").replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) {
  console.error("用法: npm run tag -- 0.1.1");
  process.exit(1);
}
const tag = `v${v}`;
const sh = (c) => execSync(c, { stdio: "inherit" });
const out = (c) =>
  execSync(c, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();

if (out(`git tag -l ${tag}`)) {
  console.error(`tag ${tag} 已存在`);
  process.exit(1);
}
if (out("git status --porcelain")) {
  console.warn("注意：还有未提交的改动，这些改动不会包含在这次的包里");
}

sh(`git tag ${tag}`);
sh("git push origin HEAD");
sh(`git push origin ${tag}`);
console.log(`\n已推送 ${tag}`);
