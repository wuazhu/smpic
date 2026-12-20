// 一条命令完成发版：改版本号 → 提交全部改动 → 打 tag → 推送代码和 tag
//
// 用法:
//   npm run release -- 0.1.1
//
// 等价于手动执行:
//   git add -A && git commit -m "xxx" && git push
//   git tag v0.1.1 && git push origin v0.1.1
import { execSync } from "node:child_process";

const v = (process.argv[2] || "").replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) {
  console.error("用法: npm run release -- 0.1.1");
  process.exit(1);
}
const tag = `v${v}`;
const sh = (c) => execSync(c, { stdio: "inherit" });
const out = (c) =>
  execSync(c, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();

if (out(`git tag -l ${tag}`)) {
  console.error(`tag ${tag} 已存在。换一个版本号，或先删除：git tag -d ${tag} && git push origin :refs/tags/${tag}`);
  process.exit(1);
}

// 1. 同步版本号（package.json / tauri.conf.json / Cargo.toml）
sh(`node scripts/set-version.mjs ${v}`);

// 2. 把所有改动（含新文件）一起提交，不需要先手动 git add
sh("git add -A");
if (out("git diff --cached --name-only")) {
  sh(`git commit -m "chore: release ${tag}"`);
} else {
  console.log("没有需要提交的改动，直接给当前提交打 tag");
}

// 3. 打 tag 并推送代码 + tag
sh(`git tag ${tag}`);
sh("git push origin HEAD");
sh(`git push origin ${tag}`);

console.log(`
已推送 ${tag}，GitHub Actions 会自动构建、签名并上传。
看进度: https://github.com/wuazhu/smpic/actions
`);
