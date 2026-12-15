import { readFileSync } from "node:fs";

const css = readFileSync("web/styles.css", "utf8");
const blocks = [...css.matchAll(/(?:^|\s)\.approve-app\s*\{([^{}]*)\}/g)];
const tokens = (block) =>
  Object.fromEntries([...block.matchAll(/--([\w-]+):\s*#([\da-f]{3,6})\s*;/gi)].map(([, name, hex]) => [name, hex]));
function luminance(hex) {
  const rgb = hex.length === 3 ? [...hex].map((x) => x + x) : hex.match(/../g);
  return rgb.reduce((sum, x, i) => {
    const c = parseInt(x, 16) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
}
const palette = tokens(css.match(/:root\s*\{([^}]*)/)[1]);
for (const [i, scheme] of ["Light", "Dark"].entries()) {
  Object.assign(palette, tokens(blocks[i][1]));
  for (const [fg, backgrounds, minimum = 4.5] of [
    ["ink", ["surface", "paper", "tint"]],
    ["muted", ["surface", "paper", "tint"]],
    ["accent", ["surface", "paper", "tint"]],
    ["on-accent", ["accent"]],
    ["danger", ["paper", "surface", "error"]],
    ["amber", ["badge", "surface"]],
    ["control", ["paper", "surface"], 3],
    ["focus", ["paper", "surface", "tint"], 3],
    ["accent", ["border"], 3],
    ["amber", ["border"], 3],
  ]) {
    const ratios = backgrounds.map((bg) => {
      const a = luminance(palette[fg]) + 0.05,
        b = luminance(palette[bg]) + 0.05;
      const ratio = Math.max(a / b, b / a);
      if (ratio < minimum) process.exitCode = 1;
      return ratio.toFixed(2);
    });
    console.log(`| ${scheme} | ${fg} | ${backgrounds.join(", ")} | ${ratios.join(", ")} | ${minimum} |`);
  }
}
