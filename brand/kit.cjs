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
  // 16 px favicon: solid disc, pulse knocked out, thicker strokes
  "ring-favicon.svg": head(120, 120, "PulseGate") + `<circle cx="60" cy="60" r="56" fill="${C.green}"/><polyline points="${PULSE}" fill="none" stroke="${C.cream}" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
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
    `<g transform="translate(212 212) scale(5)">${ring(C.cream, C.mint, 10, 8)}</g></svg>`,
};

// Lockups: ring + wordmark. The wordmark is live text in the brand typeface; outline it before print.
const word = (text, accent, font) => `<text x="150" y="82" font-family="${font}" font-weight="800" font-size="64" letter-spacing="-2.56" fill="${text}">Pulse<tspan fill="${accent}">Gate</tspan></text>`;
const FONT = "'Plus Jakarta Sans', Inter, sans-serif";
files["lockup-on-light.svg"] = head(540, 120, "PulseGate") + `<g transform="translate(8 8) scale(.87)">${ring(C.green, C.ink)}</g>` + word(C.ink, C.green, FONT) + "</svg>";
files["lockup-on-dark.svg"] = head(540, 120, "PulseGate") + `<g transform="translate(8 8) scale(.87)">${ring(C.mint, C.cream)}</g>` + word(C.cream, C.mint, FONT) + "</svg>";

// Monolith P, the secondary letter mark (round 2, G). Pulse cut out of a solid P with a mask.
const P = `<path d="M22 94V6h32a30 30 0 0 1 0 60H42v28z"/>`;
const PCUT = `<polyline points="8,36 30,36 37,22 46,52 52,36 74,36" fill="none" stroke="#000" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round"/>`;
const monolith = (fill, id) => `<defs><mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100"><rect width="100" height="100" fill="#fff"/>${PCUT}</mask></defs><g mask="url(#${id})" fill="${fill}">${P}</g>`;
files["monolith-p-on-light.svg"] = head(100, 100, "PulseGate") + monolith(C.green, "p") + "</svg>";
files["monolith-p-on-dark.svg"] = head(100, 100, "PulseGate") + monolith(C.cream, "p") + "</svg>";
files["monolith-p-app-icon.svg"] = head(1024, 1024, "PulseGate") +
  `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.emerald}"/><stop offset=".5" stop-color="${C.green}"/><stop offset="1" stop-color="${C.deep}"/></linearGradient></defs>` +
  `<rect width="1024" height="1024" rx="230" fill="url(#bg)"/><g transform="translate(174 174) scale(6.76)">${monolith(C.cream, "pi")}</g></svg>`;

for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, "svg", name), body + "\n");
console.log(Object.keys(files).length + " files");
