// Writes the PulseGate brand kit SVGs into <dir>/brand/
const fs = require("fs");
const path = require("path");
const dir = path.join(process.argv[2] || path.join(__dirname, ".."), "brand");
fs.mkdirSync(path.join(dir, "svg"), { recursive: true });

const C = { ink: "#0d1a13", cream: "#f6f3ea", green: "#0f5a35", emerald: "#1f8a55", deep: "#062f1d", mint: "#8ff0b8", night: "#07100b" };
const PULSE = "30,62 46,62 53,44 63,80 69,62 90,62";
const CHECK = "38,61 53,76 83,45";
const head = (w, h, label) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${label}">`;

const ring = (ringC, pulseC, sw = 12, pw = 9) =>
  `<circle cx="60" cy="60" r="46" fill="none" stroke="${ringC}" stroke-width="${sw}"/><polyline points="${PULSE}" fill="none" stroke="${pulseC}" stroke-width="${pw}" stroke-linecap="round" stroke-linejoin="round"/>`;

const files = {
  // Approval Ring, the primary mark (round 3)
  "ring-on-light.svg": head(120, 120, "PulseGate") + ring(C.green, C.ink) + "</svg>",
  "ring-on-dark.svg": head(120, 120, "PulseGate") + ring(C.mint, C.cream) + "</svg>",
  "ring-mono-black.svg": head(120, 120, "PulseGate") + ring(C.ink, C.ink) + "</svg>",
  "ring-mono-white.svg": head(120, 120, "PulseGate") + ring("#ffffff", "#ffffff") + "</svg>",
  // 16 to 32 px favicon: solid disc, a slightly larger pulse with a moderate stroke so the peaks stay sharp
  "ring-favicon.svg": head(120, 120, "PulseGate") + `<circle cx="60" cy="60" r="56" fill="${C.green}"/><polyline points="${PULSE}" transform="translate(60 62) scale(1.18) translate(-60 -62)" fill="none" stroke="${C.cream}" stroke-width="8.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "ring-state-approved.svg": head(120, 120, "Approved") + `<circle cx="60" cy="60" r="46" fill="${C.green}" stroke="${C.mint}" stroke-width="10"/><polyline points="${CHECK}" fill="none" stroke="${C.cream}" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "ring-state-rejected.svg": head(120, 120, "Rejected") + `<circle cx="60" cy="60" r="46" fill="none" stroke="#3a4a40" stroke-width="10"/><line x1="34" y1="60" x2="86" y2="60" stroke="#8a978e" stroke-width="7" stroke-linecap="round"/></svg>`,
  // Waiting state, animated with SMIL (no script); a static frame shows the full pulse.
  "ring-state-waiting-animated.svg": head(120, 120, "Waiting for approval") +
    `<style>.spin{transform-origin:60px 60px;animation:spin 1.6s linear infinite}.beat{stroke-dasharray:44 110;animation:beat 1.4s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}@keyframes beat{from{stroke-dashoffset:154}to{stroke-dashoffset:0}}@media (prefers-reduced-motion: reduce){.spin,.beat{animation:none}.beat{stroke-dasharray:none}}</style>` +
    `<circle cx="60" cy="60" r="46" fill="none" stroke="#ffffff1a" stroke-width="10"/>` +
    `<circle class="spin" cx="60" cy="60" r="46" fill="none" stroke="${C.mint}" stroke-width="10" stroke-linecap="round" stroke-dasharray="64 225"/>` +
    `<polyline points="${PULSE}" fill="none" stroke="#ffffff2e" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<polyline class="beat" points="${PULSE}" fill="none" stroke="${C.cream}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  // App icon: deep green gradient tile, glass highlight, cream ring, mint pulse
  "app-icon.svg": head(1024, 1024, "PulseGate") +
    `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.emerald}"/><stop offset=".5" stop-color="${C.green}"/><stop offset="1" stop-color="${C.deep}"/></linearGradient>` +
    `<linearGradient id="hl" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>` +
    `<rect width="1024" height="1024" rx="230" fill="url(#bg)"/><path d="M0 230A230 230 0 0 1 230 0h564a230 230 0 0 1 230 230v170Q512 560 0 400z" fill="url(#hl)"/>` +
    `<g transform="translate(104 104) scale(6.8)">${ring(C.cream, C.mint, 10, 8)}</g></svg>`,
};

// Lockups: ring + outlined wordmark.
// Wordmark: Geist 800 at -0.035 em (owner pick, 16 Dec 2026), outlined so the files look the same without the font.
// Outlined from the geist npm package 1.9.2 (Geist-Variable.ttf instanced at wght 800, OFL-1.1) at 64 px, baseline 82, x 150.
const WORD = { pulse: "M165.49 82L154.35 82L154.35 36.56L173.17 36.56Q181.55 36.56 186.32 40.62Q191.09 44.69 191.09 51.73Q191.09 56.40 188.94 59.82Q186.80 63.25 182.77 65.10Q178.74 66.96 173.17 66.96L165.49 66.96L165.49 82M165.49 45.65L165.49 57.81L172.40 57.81Q175.79 57.81 177.74 56.27Q179.70 54.74 179.70 51.73Q179.70 48.78 177.78 47.22Q175.86 45.65 172.40 45.65M205.04 82.77Q199.66 82.77 196.69 79.34Q193.71 75.92 193.71 69.78L193.71 47.57L204.72 47.57L204.72 67.22Q204.72 70.86 205.78 72.53Q206.83 74.19 209.14 74.19Q211.70 74.19 213.07 72.37Q214.45 70.54 214.45 66.64L214.45 47.57L225.46 47.57L225.46 82L215.54 82L215.22 71.63L216.50 71.82Q215.86 77.33 212.98 80.05Q210.10 82.77 205.04 82.77M247.09 82L240.75 82Q236.14 82 233.58 79.70Q231.02 77.39 231.02 72.21L231.02 36.56L242.03 36.56L242.03 70.99Q242.03 72.66 242.80 73.36Q243.57 74.06 244.98 74.06L247.09 74.06M264.50 82.77Q258.67 82.77 254.99 81.26Q251.31 79.76 249.46 77.14Q247.60 74.51 247.34 71.18L258.48 70.80Q258.86 73.10 260.27 74.26Q261.68 75.41 264.56 75.41Q266.80 75.41 267.98 74.64Q269.17 73.87 269.17 72.40Q269.17 71.44 268.69 70.80Q268.21 70.16 266.83 69.65Q265.46 69.14 262.83 68.69Q257.26 67.79 254.06 66.48Q250.86 65.17 249.58 63.12Q248.30 61.07 248.30 58Q248.30 52.94 252.30 49.87Q256.30 46.80 264.37 46.80Q269.81 46.80 273.26 48.34Q276.72 49.87 278.51 52.59Q280.30 55.31 280.50 58.90L269.55 59.28Q269.49 57.68 268.91 56.53Q268.34 55.38 267.18 54.77Q266.03 54.16 264.24 54.16Q262.13 54.16 260.88 55.09Q259.63 56.02 259.63 57.62Q259.63 58.70 260.14 59.44Q260.66 60.18 261.90 60.62Q263.15 61.07 265.33 61.39Q270.83 62.10 274.16 63.47Q277.49 64.85 278.99 66.99Q280.50 69.14 280.50 72.21Q280.50 77.33 276.24 80.05Q271.98 82.77 264.50 82.77M299.89 82.77Q294.51 82.77 290.48 80.53Q286.45 78.29 284.21 74.26Q281.97 70.22 281.97 64.78Q281.97 59.34 284.21 55.34Q286.45 51.34 290.45 49.07Q294.45 46.80 299.82 46.80Q305.20 46.80 309.14 49.07Q313.07 51.34 315.18 55.57Q317.30 59.79 317.30 65.62L317.30 67.66L293.36 67.66Q293.55 71.25 295.38 73.01Q297.20 74.77 300.08 74.77Q302.26 74.77 303.73 73.90Q305.20 73.04 305.84 71.06L316.85 71.70Q315.44 77.07 310.90 79.92Q306.35 82.77 299.89 82.77M293.36 61.39L306.16 61.39Q306.03 58 304.30 56.30Q302.58 54.61 299.82 54.61Q297.20 54.61 295.44 56.40Q293.68 58.19 293.36 61.39", gate: "M341.04 83.02Q334.45 83.02 329.71 80.02Q324.98 77.01 322.42 71.70Q319.86 66.38 319.86 59.34Q319.86 52.50 322.48 47.12Q325.10 41.74 330 38.64Q334.90 35.54 341.81 35.54Q347.89 35.54 352.02 37.49Q356.14 39.44 358.67 43.09Q361.20 46.74 362.22 51.79L350.70 52.30Q350.06 48.66 348.02 46.64Q345.97 44.62 341.94 44.62Q338.42 44.62 336.05 46.54Q333.68 48.46 332.50 51.76Q331.31 55.06 331.31 59.34Q331.31 63.63 332.46 66.93Q333.62 70.22 336.02 72.08Q338.42 73.94 342.13 73.94Q344.82 73.94 346.77 72.91Q348.72 71.89 349.87 70.06Q351.02 68.24 351.28 65.87L341.87 65.87L341.87 58.13L362.35 58.13L362.35 82L355.70 82L355.12 72.53L356.40 72.91Q355.76 75.92 353.62 78.19Q351.47 80.46 348.24 81.74Q345.01 83.02 341.04 83.02M377.78 82.77Q372.40 82.77 368.94 80.27Q365.49 77.78 365.49 73.36Q365.49 68.82 368.43 66.32Q371.38 63.82 377.01 62.67L387.70 60.50Q387.70 57.49 386.38 55.92Q385.07 54.35 382.64 54.35Q380.21 54.35 378.83 55.54Q377.46 56.72 377.07 58.90L366.06 58.51Q367.09 52.56 371.38 49.68Q375.66 46.80 382.64 46.80Q390.70 46.80 394.70 50.45Q398.70 54.10 398.70 61.33L398.70 72.21Q398.70 73.81 399.25 74.32Q399.79 74.83 400.75 74.83L401.58 74.83L401.58 82Q401.07 82.19 399.92 82.32Q398.77 82.45 397.68 82.45Q395.70 82.45 393.84 81.78Q391.98 81.10 390.77 79.34Q389.55 77.58 389.55 74.26L390.38 75.09Q389.74 77.39 388.11 79.15Q386.48 80.91 383.92 81.84Q381.36 82.77 377.78 82.77M380.66 75.60Q382.70 75.60 384.30 74.77Q385.90 73.94 386.80 72.34Q387.70 70.74 387.70 68.37L387.70 66.96L381.04 68.50Q379.06 68.94 377.94 69.87Q376.82 70.80 376.82 72.34Q376.82 73.87 377.78 74.74Q378.74 75.60 380.66 75.60M425.39 82L416.11 82Q410.54 82 407.95 79.41Q405.36 76.82 405.36 71.12L405.36 39.50L416.37 39.50L416.37 69.71Q416.37 72.21 417.42 73.14Q418.48 74.06 420.66 74.06L425.39 74.06L425.39 82M425.39 55.50L399.66 55.50L399.66 47.57L425.39 47.57M443.95 82.77Q438.58 82.77 434.54 80.53Q430.51 78.29 428.27 74.26Q426.03 70.22 426.03 64.78Q426.03 59.34 428.27 55.34Q430.51 51.34 434.51 49.07Q438.51 46.80 443.89 46.80Q449.26 46.80 453.20 49.07Q457.14 51.34 459.25 55.57Q461.36 59.79 461.36 65.62L461.36 67.66L437.42 67.66Q437.62 71.25 439.44 73.01Q441.26 74.77 444.14 74.77Q446.32 74.77 447.79 73.90Q449.26 73.04 449.90 71.06L460.91 71.70Q459.50 77.07 454.96 79.92Q450.42 82.77 443.95 82.77M437.42 61.39L450.22 61.39Q450.10 58 448.37 56.30Q446.64 54.61 443.89 54.61Q441.26 54.61 439.50 56.40Q437.74 58.19 437.42 61.39" };
const word = (text, accent) => `<g transform="translate(-20 0)"><path d="${WORD.pulse}" fill="${text}"/><path d="${WORD.gate}" fill="${accent}"/></g>`;
files["lockup-on-light.svg"] = head(458, 120, "PulseGate") + `<g transform="translate(8 8) scale(.87)">${ring(C.green, C.ink)}</g>` + word(C.ink, C.green) + "</svg>";
files["lockup-on-dark.svg"] = head(458, 120, "PulseGate") + `<g transform="translate(8 8) scale(.87)">${ring(C.mint, C.cream)}</g>` + word(C.cream, C.mint) + "</svg>";

// Monolith P, the secondary letter mark (round 2, G). Pulse cut out of a solid P with a mask.
const P = `<path d="M22 94V6h32a30 30 0 0 1 0 60H42v28z"/>`;
const PCUT = `<polyline points="8,36 30,36 37,22 46,52 52,36 74,36" fill="none" stroke="#000" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round"/>`;
const monolith = (fill, id) => `<defs><mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100"><rect width="100" height="100" fill="#fff"/>${PCUT}</mask></defs><g mask="url(#${id})" fill="${fill}">${P}</g>`;
files["monolith-p-on-light.svg"] = head(100, 100, "PulseGate") + monolith(C.green, "p") + "</svg>";
files["monolith-p-on-dark.svg"] = head(100, 100, "PulseGate") + monolith(C.cream, "p") + "</svg>";
// Adaptive files for the web: colours follow the reader's light or dark setting.
const adapt = `<style>.r{stroke:${C.green}}.p{stroke:${C.ink}}.t{fill:${C.ink}}.a{fill:${C.green}}@media (prefers-color-scheme: dark){.r{stroke:${C.mint}}.p{stroke:${C.cream}}.t{fill:${C.cream}}.a{fill:${C.mint}}}</style>`;
const ringA = `<circle class="r" cx="60" cy="60" r="46" fill="none" stroke-width="12"/><polyline class="p" points="${PULSE}" fill="none" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>`;
files["ring-adaptive.svg"] = head(120, 120, "PulseGate") + adapt + ringA + "</svg>";
files["lockup-adaptive.svg"] = head(458, 120, "PulseGate") + adapt + `<g transform="translate(8 8) scale(.87)">${ringA}</g>` +
  `<g transform="translate(-20 0)"><path class="t" d="${WORD.pulse}"/><path class="a" d="${WORD.gate}"/></g></svg>`;
files["monolith-p-app-icon.svg"] = head(1024, 1024, "PulseGate") +
  `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.emerald}"/><stop offset=".5" stop-color="${C.green}"/><stop offset="1" stop-color="${C.deep}"/></linearGradient></defs>` +
  `<rect width="1024" height="1024" rx="230" fill="url(#bg)"/><g transform="translate(174 174) scale(6.76)">${monolith(C.cream, "pi")}</g></svg>`;

// The Gateweave company mark, for the "by Gateweave" byline: the Gateweave site's public/favicon.svg, copied as is.
files["gateweave-mark.svg"] = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><title>Gateweave</title>` +
  `<rect width="32" height="32" rx="8" fill="#18181b"/>` +
  `<path d="M22.5 10.5A8.5 8.5 0 1 0 24.5 16" fill="none" stroke="#fafafa" stroke-width="3" stroke-linecap="round"/>` +
  `<path d="M16.5 16H24.5" stroke="#8b93ff" stroke-width="3" stroke-linecap="round"/>` +
  `<circle cx="16.5" cy="16" r="2.4" fill="#8b93ff"/></svg>`;

for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, "svg", name), body + "\n");
fs.copyFileSync(path.join(dir, "svg", "ring-adaptive.svg"), path.join(dir, "..", "logo-light.svg"));
console.log(Object.keys(files).length + " files");
