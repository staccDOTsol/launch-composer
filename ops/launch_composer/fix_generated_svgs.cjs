#!/usr/bin/env node
/** Regenerate legacy placeholder .svg metadata images with clean text-free vector art. */
const fs = require('fs'), path = require('path');
const BASE = __dirname;
const dirs = [path.join(BASE, 'ui', 'metadata'), path.join(BASE, 'state', 'generated_metadata')];
const pal = ['#c8ff3d', '#5ce1e6', '#ff5c7a', '#ffd166', '#b49cff', '#3ce08a'];
function cleanSvg(seedStr) {
  let h = 2166136261;
  for (const c of String(seedStr || 'TOKEN')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h ^= h >>> 13;
  const pick = (n) => pal[((h >>> n) & 0xffff) % pal.length];
  const c1 = pick(0), c2 = pick(4), c3 = pick(8), c4 = pick(12);
  const rnd = (n, mod) => ((h >>> n) & 0xffff) % mod;
  let rings = '';
  for (let i = 0; i < 7; i++) {
    const cx = 120 + rnd(i * 3 + 1, 560), cy = 60 + rnd(i * 3 + 2, 290), r = 26 + rnd(i * 4 + 3, 118);
    rings += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${i % 2 ? c2 : c1}" stroke-width="${1 + (i % 2)}" opacity="${0.10 + (i % 3) * 0.05}"/>`;
  }
  let bars = '';
  for (let i = 0; i < 14; i++) {
    const bh = 14 + rnd(i * 2 + 5, 86), y = 431 - bh;
    bars += `<rect x="${42 + i * 26}" y="${y}" width="12" height="${bh}" rx="3" fill="${i % 2 ? c2 : c1}" opacity="${0.22 + (rnd(i + 40, 4)) * 0.06}"/>`;
  }
  const hy = 128 + rnd(28, 34);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="470" viewBox="0 0 800 470"><defs>` +
    `<radialGradient id="g" cx="18%" cy="8%"><stop offset="0" stop-color="${c1}" stop-opacity=".52"/><stop offset="1" stop-color="#07080b"/></radialGradient>` +
    `<radialGradient id="g2" cx="86%" cy="96%"><stop offset="0" stop-color="${c2}" stop-opacity=".42"/><stop offset="1" stop-color="#07080b" stop-opacity="0"/></radialGradient>` +
    `<linearGradient id="gl" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c3}" stop-opacity=".38"/><stop offset="1" stop-color="${c1}" stop-opacity="0"/></linearGradient>` +
    `<linearGradient id="horn" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset=".55" stop-color="${c2}"/><stop offset="1" stop-color="${c4}"/></linearGradient></defs>` +
    `<rect width="800" height="470" fill="#07080b"/><rect width="800" height="470" fill="url(#g)"/><rect width="800" height="470" fill="url(#g2)"/>` +
    `<path d="M0 370 L210 265 L430 315 L800 165 L800 470 L0 470 Z" fill="url(#gl)" opacity=".55"/>${rings}` +
    `<g transform="translate(555 ${hy + 70})" fill="none" stroke="url(#horn)" stroke-linecap="round">` +
    `<path d="M-118 18 C-156 -58 -90 -118 0 -122 C90 -118 156 -58 118 18" stroke-width="18" opacity=".72"/>` +
    `<path d="M-84 34 C-112 -20 -58 -74 0 -78 C58 -74 112 -20 84 34" stroke-width="9" opacity=".5"/>` +
    `<path d="M0 -76 L-46 54 L0 28 L46 54 Z" fill="${c1}" fill-opacity=".16" stroke-width="5"/></g>` +
    `<path d="M0 0 L0 470" stroke="${c1}" opacity=".04"/><g opacity=".5">${bars}</g>` +
    `<circle cx="${52 + rnd(60, 80)}" cy="424" r="4" fill="${c1}"/></svg>`;
}
let n = 0;
for (const d of dirs) {
  if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d)) {
    if (!f.endsWith('.svg')) continue;
    const svg = cleanSvg(f.replace(/\.svg$/, ''));
    fs.writeFileSync(path.join(d, f), svg);
    n++;
  }
}
console.log('regenerated clean svgs:', n);
