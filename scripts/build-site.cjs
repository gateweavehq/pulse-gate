const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const site = path.join(root, "site");
const staging = path.join(root, "site-staging");

const styles = fs.readFileSync(path.join(root, "web/styles.css"), "utf8");
const [baseStyles] = styles.split("/* Marketing only */");
const sharedStyles = fs.readFileSync(path.join(root, "staging/fonts.css"), "utf8") + baseStyles
  + fs.readFileSync(path.join(root, "staging/review.css"), "utf8");
const publicFonts = [
  ["@fontsource-variable/inter", "inter", ["wght"]],
  ["@fontsource/plus-jakarta-sans", "plus-jakarta-sans", ["700", "800"]],
];
const stagingFonts = [
  ["@fontsource-variable/dm-sans", "dm-sans", ["wght"]],
  ["@fontsource-variable/fraunces", "fraunces", ["full"]],
];
for (const output of [site, staging]) {
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(path.join(output, "fonts"), { recursive: true });
  fs.writeFileSync(path.join(output, "styles.css"), output === site ? styles : sharedStyles);
  fs.copyFileSync(path.join(root, "logo-light.svg"), path.join(output, "logo-light.svg"));
  for (const [name, family, weights] of output === site ? publicFonts : stagingFonts) {
    const pkg = path.dirname(require.resolve(name + "/package.json"));
    for (const subset of output === site ? ["latin", "latin-ext"] : ["latin"]) {
      for (const weight of weights) {
        const file = `${family}-${subset}-${weight}-normal.woff2`;
        fs.copyFileSync(path.join(pkg, "files", file), path.join(output, "fonts", output === site ? file : family + ".woff2"));
      }
    }
    fs.copyFileSync(path.join(pkg, "LICENSE"), path.join(output, "fonts", family + "-LICENSE.txt"));
  }
}

for (const file of ["index.html", "beta.html", "beta.js", "privacy.html", "404.html", "example.js", "_headers", "_redirects", "robots.txt", "sitemap.xml"]) {
  fs.copyFileSync(path.join(root, "web", file), path.join(site, file));
}
fs.copyFileSync(path.join(root, "logo-wordmark.svg"), path.join(site, "logo-wordmark.svg"));
fs.copyFileSync(path.join(root, "brand/svg/gateweave-mark.svg"), path.join(site, "gateweave-mark.svg"));
fs.copyFileSync(path.join(root, "brand/svg/lockup-adaptive.svg"), path.join(site, "logo-lockup.svg"));
fs.copyFileSync(path.join(root, "brand/svg/ring-favicon.svg"), path.join(site, "favicon.svg"));
fs.cpSync(path.join(root, "staging/assets"), staging, { recursive: true });

const vision = path.join(root, "node_modules/@mediapipe/tasks-vision");
for (const file of ["vision_bundle.mjs", "wasm/vision_wasm_internal.js", "wasm/vision_wasm_internal.wasm",
  "wasm/vision_wasm_nosimd_internal.js", "wasm/vision_wasm_nosimd_internal.wasm"]) {
  fs.copyFileSync(path.join(vision, file), path.join(staging, "vision", path.basename(file)));
}

// Bundle the same consent copy into the existing offline shell script.
const { consentSummary, consentText } = require("../shared/consent.cjs");
const page = path.join(staging, "index.html");
const manifest = JSON.parse(fs.readFileSync(path.join(staging, "manifest.webmanifest"), "utf8"));
fs.writeFileSync(
  path.join(staging, "manifest-dark.webmanifest"),
  JSON.stringify({ ...manifest, theme_color: "#181c19", background_color: "#181c19" }),
);
const rejectReasons = JSON.stringify(require("../shared/reject-reasons.cjs"));
// Include the companion crop logic in the offline shell and its cache key.
const crop = require("./esbuild.cjs").buildSync({
  entryPoints: [path.join(root, "src/crop.ts")], bundle: true, write: false,
  platform: "browser", format: "iife", globalName: "cameraCrop",
}).outputFiles[0].text;
const buildId = require("node:crypto")
  .createHash("sha256")
  .update(sharedStyles)
  .update(crop)
  .update(consentText)
  .update(rejectReasons)
  .update(fs.readFileSync(page))
  .update(fs.readFileSync(path.join(root, "shared/hold.js")))
  .update(fs.readFileSync(path.join(staging, "app.js")))
  .update(fs.readFileSync(path.join(staging, "sw.js")))
  .digest("hex")
  .slice(0, 8);
const bullets = consentSummary
  .map((line) => `<li>${line.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</li>`)
  .join("");
fs.writeFileSync(
  page,
  fs
    .readFileSync(page, "utf8")
    .replace("{{build}}", buildId)
    .replace("<!-- consent summary -->", () => bullets),
);
const gesture = fs.readFileSync(path.join(root, "shared/hold.js"), "utf8");
const app = path.join(staging, "app.js");
fs.writeFileSync(
  app,
  `const rejectReasons = ${rejectReasons};\nconst ruleLimits = ${JSON.stringify(require("../shared/rule-limits.cjs"))};\nconst consentText = ${JSON.stringify(consentText)};\n` +
    crop + gesture +
    fs.readFileSync(app, "utf8"),
);
