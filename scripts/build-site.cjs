const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const site = path.join(root, "site");
fs.rmSync(site, { recursive: true, force: true });
fs.mkdirSync(path.join(site, "fonts"), { recursive: true });
fs.mkdirSync(path.join(site, "staging"), { recursive: true });
for (const file of ["_headers", "staging/index.html", "staging/app.js"]) {
  fs.copyFileSync(path.join(root, "staging/assets", file), path.join(site, file));
}

for (const file of ["index.html", "styles.css", "example.js"]) {
  fs.copyFileSync(path.join(root, "web", file), path.join(site, file));
}
for (const file of ["logo-light.svg", "logo-wordmark.svg"]) {
  fs.copyFileSync(path.join(root, file), path.join(site, file));
}
for (const [family, variant] of [["dm-sans", "wght"], ["fraunces", "full"]]) {
  const pkg = path.dirname(require.resolve(`@fontsource-variable/${family}/package.json`));
  fs.copyFileSync(path.join(pkg, "files", `${family}-latin-${variant}-normal.woff2`), path.join(site, "fonts", family + ".woff2"));
  fs.copyFileSync(path.join(pkg, "LICENSE"), path.join(site, "fonts", family + "-LICENSE.txt"));
}
