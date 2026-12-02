#!/usr/bin/env node
// Bouwt de GitHub-wiki uit docs/*.md: node scripts/wiki-build.mjs <uitvoermap>. De docs blijven de bron; bewerk de wiki zelf niet.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = process.argv[2];
if (!out) throw new Error("usage: wiki-build.mjs <output dir>");
const REPO = "https://github.com/harbor-panel/Harbor-Panel";
const GROUPS = [
  ["Start", [["installation", "Installation"], ["user-guide", "User-Guide"], ["admin-guide", "Admin-Guide"], ["troubleshooting", "Troubleshooting"]]],
  ["Games", [["minecraft", "Minecraft"], ["steam-games", "Steam-Games"]]],
  ["Websites, DNS and mail", [["websites", "Websites"], ["dns", "DNS"], ["mail", "Mail"]]],
  ["Keep it safe", [["backups", "Backups"], ["disaster-recovery", "Disaster-Recovery"], ["monitoring", "Monitoring"], ["system-status", "System-Status"]]],
  ["Grow", [["multi-node", "Multi-Node"], ["billing", "Billing"]]],
];
const pages = new Map(GROUPS.flatMap(([, p]) => p.map(([f, n]) => [`docs/${f}.md`, n])));
const label = (n) => n.replaceAll("-", " ") + (["Mail", "System-Status"].includes(n) ? " (Dutch)" : "");

function link(target) {
  if (/^([a-z]+:|#|\/\/)/i.test(target)) return target;
  const [path, hash] = target.split("#");
  const rel = normalize(join("docs", path)).replaceAll("\\", "/");
  const h = hash ? `#${hash}` : "";
  const page = pages.get(rel);
  if (page) return `${REPO}/wiki/${page}${h}`;
  if (rel.startsWith("..") || !existsSync(join(root, rel))) throw new Error(`broken link: ${target}`);
  if (/\.(png|webp|svg|jpe?g|gif)$/i.test(rel)) return `https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/${rel}`;
  return `${REPO}/blob/main/${rel}${h}`;
}
/** Links buiten codeblokken en inline code omzetten. */
function convert(md) {
  let fence = false;
  return md.split("\n").map((l) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) return l;
    return l.split(/(`[^`]*`)/).map((p) => (p.startsWith("`") ? p : p.replace(/\]\(([^)\s]+)\)/g, (_m, t) => `](${link(t)})`).replace(/\b(src|srcset)="([^"]+)"/g, (_m, a, t) => `${a}="${link(t)}"`))).join("");
  }).join("\n");
}

mkdirSync(out, { recursive: true });
const write = (n, s) => writeFileSync(join(out, `${n}.md`), s.endsWith("\n") ? s : `${s}\n`);
for (const [file, name] of pages) write(name, convert(readFileSync(join(root, file), "utf8").replace(/^# .*\n+/, "")));
const list = GROUPS.map(([g, p]) => `### ${g}\n${p.map(([, n]) => `- [${label(n)}](${REPO}/wiki/${n})`).join("\n")}`).join("\n\n");
write("Home", `<img src="https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/docs/assets/banner.svg" alt="Harbor Panel" width="100%">

Run game servers, websites and mail from one panel, on your own hardware.

\`\`\`bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/harbor-panel/Harbor-Panel/main/get.sh)"
\`\`\`

New here? Start with [Installation](${REPO}/wiki/Installation).

${list}

---
[README](${REPO}) · [Changelog](${REPO}/blob/main/CHANGELOG.md) · [Report a problem](${REPO}/issues)
`);
write("_Sidebar", `**[Home](${REPO}/wiki)**\n\n${list}`);
write("_Footer", `Built from [docs/](${REPO}/tree/main/docs). Please change the docs, not the wiki: edits here are overwritten.`);
console.log(`${pages.size + 1} pages`);
