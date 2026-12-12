// 列出需要 node --check 的入口：package.json 的 main/exports + 根目录与 lib 下的 .js
const fs = require("fs");
const pkg = require("../package.json");

const files = new Set();
if (pkg.main) files.add(pkg.main);
for (const v of Object.values(pkg.exports || {})) {
  if (typeof v === "string") files.add(v);
  else if (v && typeof v === "object") for (const x of Object.values(v)) if (typeof x === "string") files.add(x);
}
for (const dir of [".", "lib"]) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    const full = dir === "." ? f : dir + "/" + f;
    if (f.endsWith(".js") && fs.statSync(full).isFile()) files.add(full);
  }
}
if (!files.size) {
  console.error("没找到入口文件");
  process.exit(1);
}
console.error(files.size + " 个入口");
process.stdout.write([...files].join("\n") + "\n");
