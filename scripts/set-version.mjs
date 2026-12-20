// 用法: node scripts/set-version.mjs 0.2.0   (也接受 v0.2.0)
// 同步修改 package.json / package-lock.json / src-tauri/tauri.conf.json / src-tauri/Cargo.toml
import fs from "node:fs";

const v = (process.argv[2] || "").replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) {
  console.error("版本号格式不对，用法: node scripts/set-version.mjs 0.2.0");
  process.exit(1);
}

function setJson(path, fn) {
  if (!fs.existsSync(path)) return;
  const raw = fs.readFileSync(path, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const obj = JSON.parse(raw);
  fn(obj);
  fs.writeFileSync(path, JSON.stringify(obj, null, 2).replace(/\n/g, eol) + eol);
  console.log(`  ${path} -> ${v}`);
}

setJson("package.json", (o) => { o.version = v; });
setJson("package-lock.json", (o) => {
  o.version = v;
  if (o.packages && o.packages[""]) o.packages[""].version = v;
});
setJson("src-tauri/tauri.conf.json", (o) => { o.version = v; });

// Cargo.toml：只改 [package] 段里的 version
const cargo = "src-tauri/Cargo.toml";
const text = fs.readFileSync(cargo, "utf8");
const re = /(\[package\][\s\S]*?^version\s*=\s*")[^"]*(")/m;
if (!re.test(text)) {
  console.error(`${cargo} 里没找到 [package] 的 version`);
  process.exit(1);
}
fs.writeFileSync(cargo, text.replace(re, `$1${v}$2`));
console.log(`  ${cargo} -> ${v}`);

console.log(`版本号已设为 ${v}`);
