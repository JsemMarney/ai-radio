// Generuje PNG ikony + favicon.ico + OG z public/brand/logo.svg (Miss) a public/brand/barz/logo.svg (BARZ) přes sharp.
// Spuštění: node scripts/gen-icons.mjs
// Logo SVG = <defs>, zaoblený <rect> pozadí (první) a znak. Ikony: pozadí jako čtverec (bez zaoblení a průhlednosti),
// maskable = znak zmenšený na 80 % (bezpečná zóna) na plném pozadí.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve(import.meta.dirname, "..");
const pub = path.join(root, "public");

async function split(file) {
  const svg = await readFile(file, "utf8");
  const defs = svg.match(/<defs>[\s\S]*?<\/defs>/)?.[0] ?? "";
  const rect = svg.match(/<rect width="512" height="512"[^>]*\/>/)?.[0];
  if (!rect) throw new Error(file + ": chybí pozadí <rect width=512>");
  const bg = rect.replace(/\s+rx="\d+"/, "");
  const mark = svg.replace(/^[\s\S]*?<\/defs>/, "").replace(rect, "").replace("</svg>", "").trim();
  const solid = rect.match(/fill="(#[0-9a-fA-F]{3,6})"/)?.[1];
  return { defs, bg, mark, flat: solid ?? "#000" };
}

function variant(p, scale) {
  const t = (1 - scale) * 256;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="none">${p.defs}${p.bg}<g transform="translate(${t} ${t}) scale(${scale})">${p.mark}</g></svg>`;
}

async function png(p, file, size, scale = 1) {
  const buf = await sharp(Buffer.from(variant(p, scale)), { density: 384 })
    .resize(size, size)
    .flatten({ background: "#000" })
    .png({ compressionLevel: 9, effort: 10 })
    .toBuffer();
  await writeFile(file, buf);
  console.log(path.relative(root, file), size, buf.length + " B");
  return buf;
}

async function stationIcons(p, dir, prefix, withTouchSizes) {
  await mkdir(dir, { recursive: true });
  if (withTouchSizes) for (const s of [120, 152, 167]) await png(p, path.join(dir, `apple-touch-icon-${s}.png`), s);
  await png(p, path.join(dir, "apple-touch-icon.png"), 180);
  if (withTouchSizes) await png(p, path.join(dir, "apple-touch-icon-180.png"), 180);
  await png(p, path.join(dir, `${prefix}icon-192.png`), 192);
  await png(p, path.join(dir, `${prefix}icon-512.png`), 512);
  if (withTouchSizes) await png(p, path.join(dir, "maskable-192.png"), 192, 0.8);
  await png(p, path.join(dir, "maskable-512.png"), 512, 0.8);
  await png(p, path.join(dir, `${prefix}icon-32.png`), 32);
  if (withTouchSizes) await png(p, path.join(dir, "icon-16.png"), 16);
}

// ---- Miss Radio
const miss = await split(path.join(pub, "brand", "logo.svg"));
await stationIcons(miss, path.join(pub, "icons"), "", true);
await png(miss, path.join(pub, "apple-touch-icon.png"), 180);
await png(miss, path.join(pub, "apple-touch-icon-precomposed.png"), 180);

// favicon.ico (PNG v ICO: 16/32/48)
const ico = [];
for (const s of [16, 32, 48]) ico.push([s, await sharp(Buffer.from(variant(miss, 1)), { density: 384 }).resize(s, s).png().toBuffer()]);
const head = Buffer.alloc(6 + 16 * ico.length);
head.writeUInt16LE(1, 2);
head.writeUInt16LE(ico.length, 4);
let off = head.length;
ico.forEach(([s, b], i) => {
  const o = 6 + 16 * i;
  head[o] = s; head[o + 1] = s; head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
  head.writeUInt32LE(b.length, o + 8); head.writeUInt32LE(off, o + 12);
  off += b.length;
});
await writeFile(path.join(pub, "favicon.ico"), Buffer.concat([head, ...ico.map(([, b]) => b)]));
console.log("public/favicon.ico");

// ---- BARZ
const barzSrc = path.join(pub, "brand", "barz", "logo.svg");
const barz = await split(barzSrc);
await stationIcons(barz, path.join(pub, "brand", "barz"), "", false);
// logo-mark.svg: jen vinyl bez zaobleného pozadí
await writeFile(
  path.join(pub, "brand", "barz", "logo-mark.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="none">\n<!-- BARZ znak: vinyl s limetkovým štítkem a „B“ (bez pozadí). -->\n${barz.defs}\n${barz.mark}\n</svg>\n`,
);

// ---- OG 1200×630
const uri = (f) => "data:image/svg+xml;base64," + Buffer.from(f).toString("base64");
async function og(file, { bg, glow, accent, logo, title, sub, tag }) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<defs><radialGradient id="g" cx="0.85" cy="0.1" r="0.9"><stop offset="0" stop-color="${glow}" stop-opacity="0.75"/><stop offset="0.6" stop-color="${glow}" stop-opacity="0.12"/><stop offset="1" stop-color="${glow}" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="630" fill="${bg}"/><rect width="1200" height="630" fill="url(#g)"/>
<image href="${uri(await readFile(logo, "utf8"))}" x="90" y="145" width="340" height="340"/>
<g font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900">
<text x="490" y="310" font-size="${title.size}" fill="#ffffff">${title.text}</text>
<text x="494" y="385" font-size="44" font-weight="700" fill="${accent}" font-family="Arial, Helvetica, sans-serif">${sub}</text></g>
<rect x="494" y="430" width="120" height="8" rx="4" fill="${accent}"/><rect x="630" y="430" width="80" height="8" rx="4" fill="${accent}" opacity=".6"/><rect x="726" y="430" width="50" height="8" rx="4" fill="${accent}" opacity=".3"/>
<text x="494" y="500" font-size="28" fill="#ffffff" fill-opacity=".6" font-family="Arial, Helvetica, sans-serif">${tag}</text></svg>`;
  await sharp(Buffer.from(svg)).png().toFile(file);
  console.log(path.relative(root, file), "1200x630");
}
await og(path.join(pub, "brand", "og.png"), { bg: "#0d0b0b", glow: "#e5202e", accent: "#ff7a7f", logo: path.join(pub, "brand", "logo.svg"), title: { text: "Miss Radio", size: 104 }, sub: "Hraje, co si přeješ", tag: "Živé internetové rádio" });
await og(path.join(pub, "brand", "barz", "og.png"), { bg: "#0a0a0f", glow: "#8b5cf6", accent: "#c6ff3d", logo: path.join(pub, "brand", "barz", "logo.svg"), title: { text: "BARZ", size: 150 }, sub: "Bars. No brakes.", tag: "Rap and hip-hop radio, non-stop" });
