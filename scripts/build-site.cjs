const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const site = path.join(root, "site");
const staging = path.join(root, "site-staging");

const styles = fs.readFileSync(path.join(root, "web/styles.css"), "utf8");
const [sharedStyles] = styles.split("/* Marketing only */");
for (const output of [site, staging]) {
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(path.join(output, "fonts"), { recursive: true });
  fs.writeFileSync(path.join(output, "styles.css"), output === site ? styles : sharedStyles);
  fs.copyFileSync(path.join(root, "logo-light.svg"), path.join(output, "logo-light.svg"));
  for (const [family, variant] of [["dm-sans", "wght"], ["fraunces", "full"]]) {
    const pkg = path.dirname(require.resolve(`@fontsource-variable/${family}/package.json`));
    fs.copyFileSync(path.join(pkg, "files", `${family}-latin-${variant}-normal.woff2`), path.join(output, "fonts", family + ".woff2"));
    fs.copyFileSync(path.join(pkg, "LICENSE"), path.join(output, "fonts", family + "-LICENSE.txt"));
  }
}

for (const file of ["index.html", "privacy.html", "example.js", "_headers", "robots.txt", "sitemap.xml"]) {
  fs.copyFileSync(path.join(root, "web", file), path.join(site, file));
}
fs.copyFileSync(path.join(root, "logo-wordmark.svg"), path.join(site, "logo-wordmark.svg"));
fs.cpSync(path.join(root, "staging/assets"), staging, { recursive: true });

// Bundle the same consent copy into the existing offline shell script.
const { consentSummary, consentText } = require("../shared/consent.cjs");
const page = path.join(staging, "index.html");
const bullets = consentSummary.map(line => `<li>${line.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</li>`).join("");
fs.writeFileSync(page, fs.readFileSync(page, "utf8").replace("<!-- consent summary -->", () => bullets));
const gesture = fs.readFileSync(path.join(root, "shared/hold.js"), "utf8");
const example = path.join(site, "example.js");
fs.writeFileSync(example, gesture + fs.readFileSync(example, "utf8"));
const app = path.join(staging, "app.js");
fs.writeFileSync(app, `const consentText = ${JSON.stringify(consentText)};\n` + gesture + fs.readFileSync(app, "utf8"));
