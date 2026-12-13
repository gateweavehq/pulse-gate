const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const site = path.join(root, "site");
const staging = path.join(root, "site-staging");

for (const output of [site, staging]) {
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(path.join(output, "fonts"), { recursive: true });
  fs.copyFileSync(path.join(root, "web/styles.css"), path.join(output, "styles.css"));
  fs.copyFileSync(path.join(root, "logo-light.svg"), path.join(output, "logo-light.svg"));
  for (const [family, variant] of [["dm-sans", "wght"], ["fraunces", "full"]]) {
    const pkg = path.dirname(require.resolve(`@fontsource-variable/${family}/package.json`));
    fs.copyFileSync(path.join(pkg, "files", `${family}-latin-${variant}-normal.woff2`), path.join(output, "fonts", family + ".woff2"));
    fs.copyFileSync(path.join(pkg, "LICENSE"), path.join(output, "fonts", family + "-LICENSE.txt"));
  }
}

for (const file of ["index.html", "example.js", "_headers"]) {
  fs.copyFileSync(path.join(root, "web", file), path.join(site, file));
}
fs.copyFileSync(path.join(root, "logo-wordmark.svg"), path.join(site, "logo-wordmark.svg"));
fs.cpSync(path.join(root, "staging/assets"), staging, { recursive: true });
