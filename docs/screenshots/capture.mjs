// Screenshots (and the hero animation) for the README, taken against the built-in mock.
//
//   1. Start the panel against the mock on a free port (not 3000):
//        node apps/web/copy-monaco.mjs
//        PANEL_MOCK=1 NEXT_PUBLIC_PANEL_MOCK=1 MOCK_ROLE=admin pnpm --filter @panel/web exec next dev -p 3947
//   2. Install Chromium once (tests/e2e/run.sh shows how), then run from the repository root:
//        PLAYWRIGHT_BROWSERS_PATH=tests/e2e/.browsers LD_LIBRARY_PATH=tests/e2e/.libs/usr/lib/x86_64-linux-gnu \
//          BASE_URL=http://localhost:3947 node docs/screenshots/capture.mjs [name ...]
//   3. HERO=1 also records docs/screenshots/hero.webp (needs ffmpeg with libwebp); HERO_WEBM=<file> keeps the raw video.
//   4. Shrink the PNGs before committing (about 50% smaller):
//        pngquant --force --ext .png --skip-if-larger --quality 70-92 --speed 1 --strip docs/screenshots/*.png
//
// The mock only contains sample data (.test / .example domains, documentation IP ranges).
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../tests/e2e/package.json"));
const { chromium } = require("@playwright/test");

const BASE = process.env.BASE_URL ?? "http://localhost:3947";
const GAME = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";
const WEB = "c0ffee00-1234-4abc-8def-0123456789ab";

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const BOTH = ["dark", "light"];

// name -> [path, viewports ("d" desktop, "m" mobile), themes, optional action before the shot]
const SHOTS = {
  home: ["/", "dm", BOTH],
  console: [`/servers/${GAME}`, "dm", BOTH],
  files: [`/servers/${GAME}/files`, "dm", BOTH],
  website: [`/servers/${WEB}/domains`, "d", BOTH],
  backups: [`/servers/${GAME}/backups`, "d", BOTH],
  admin: ["/admin", "dm", BOTH],
  "admin-servers": ["/admin/servers", "d", BOTH],
  developers: ["/developers#docs", "dm", BOTH],
  mail: ["/admin/mail", "d", BOTH],
  "mail-security": ["/admin/mail/security", "d", BOTH],
  "disaster-recovery": ["/admin/backups/disaster-recovery", "d", BOTH],
  usage: ["/usage", "d", BOTH],
  palette: ["/", "d", BOTH, openPalette],
  "home-menu": ["/", "m", ["dark"], openMenu],
  "admin-menu": ["/admin", "m", ["dark"], openMenu],
};

async function openPalette(page) {
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(500);
  await page.keyboard.type("s", { delay: 60 });
  await page.waitForTimeout(1500);
}

async function openMenu(page) {
  await page.getByRole("button", { name: /menu/i }).first().click();
  await page.waitForTimeout(600);
}

async function settle(page) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(1200);
  // Hide the Next.js dev indicator.
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  // The sign-in question (link Discord / create a password) is not part of the product shots: don't ask again.
  const prompt = page.getByTestId("login-prompt");
  if (await prompt.isVisible().catch(() => false)) {
    await page.getByTestId("login-prompt-never").click().catch(() => {});
    await page.waitForTimeout(400);
  }
  // The first-run tour would cover the page: skip it (it is stored, so it stays away).
  for (let i = 0; i < 2; i++) {
    const tour = page.getByTestId("tour");
    if (!(await tour.isVisible().catch(() => false))) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
  }
}

async function shoot(browser, name, [path, vps, themes, action]) {
  for (const vp of vps) {
    for (const theme of themes) {
      const mobile = vp === "m";
      const ctx = await browser.newContext({
        viewport: mobile ? MOBILE : DESKTOP,
        deviceScaleFactor: 1,
        hasTouch: mobile,
        isMobile: mobile,
        locale: "en-US",
        colorScheme: theme,
        reducedMotion: "reduce",
      });
      await ctx.addInitScript((t) => localStorage.setItem("panel_theme", t), theme);
      const page = await ctx.newPage();
      await page.goto(BASE + path, { waitUntil: "domcontentloaded" });
      await settle(page);
      if (action) await action(page);
      const file = join(here, `${name}.${vp}.${theme}.png`);
      await page.screenshot({ path: file });
      console.log(`${name}.${vp}.${theme}.png ${statSync(file).size} B`);
      await ctx.close();
    }
  }
}

// Hero: live stats on a server, the command palette, and switching between the Panel and Admin workspaces.
async function hero(browser) {
  const dir = mkdtempSync(join(tmpdir(), "panel-hero-"));
  const size = { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport: size, locale: "en-US", colorScheme: "dark", recordVideo: { dir, size } });
  await ctx.addInitScript(() => localStorage.setItem("panel_theme", "dark"));
  const page = await ctx.newPage();
  const mark = Date.now();
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page);
  const start = (Date.now() - mark) / 1000;
  await page.waitForTimeout(1800);
  await page.goto(BASE + `/servers/${GAME}`, { waitUntil: "domcontentloaded" });
  await settle(page);
  await page.waitForTimeout(3000);
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(500);
  await page.keyboard.type("mail", { delay: 110 });
  await page.waitForTimeout(1400);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  if (await page.getByRole("dialog").count()) await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await page.getByTestId("workspace-admin").first().click();
  await settle(page);
  await page.waitForTimeout(2200);
  await page.goto(BASE + "/admin/servers", { waitUntil: "domcontentloaded" });
  await settle(page);
  await page.waitForTimeout(1800);
  await page.getByTestId("workspace-panel").first().click();
  await settle(page);
  await page.waitForTimeout(1500);
  await ctx.close();
  const webm = join(dir, readdirSync(dir).find((f) => f.endsWith(".webm")));
  const out = join(here, "hero.webp");
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error", "-ss", String(start), "-i", webm,
    "-vf", "fps=10,scale=960:-1:flags=lanczos", "-c:v", "libwebp_anim", "-lossless", "0",
    "-q:v", "70", "-compression_level", "6", "-loop", "0", "-an", out,
  ]);
  if (process.env.HERO_WEBM) copyFileSync(webm, process.env.HERO_WEBM); // raw recording, for checking frames
  rmSync(dir, { recursive: true, force: true });
  console.log(`start ${start.toFixed(1)} s, hero.webp ${statSync(out).size} B`);
}

const only = process.argv.slice(2);
const browser = await chromium.launch();
try {
  for (const [name, spec] of Object.entries(SHOTS)) if (!only.length || only.includes(name)) await shoot(browser, name, spec);
  if (process.env.HERO === "1") await hero(browser);
} finally {
  await browser.close();
}
