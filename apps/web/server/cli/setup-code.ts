/**
 * Setup-code van de installatiewizard. Draait in de panel-container met de omgeving van panel.env:
 *   docker exec panel-web node apps/web/setup-cli.mjs code [--if-setup]
 * (deploy/install.sh doet dit aan het eind en bij --reset-setup-code), of in de repo:
 *   pnpm --filter @panel/web exec tsx server/cli/setup-code.ts code
 *
 * `code`: maakt een nieuwe code (de vorige vervalt) en print alleen de code op stdout. Is de wizard al voorbij
 * de admin-stap, dan exit 3 (met `--if-setup`: exit 0 zonder uitvoer).
 */
import { closeDb } from "../db";
import { computeSetupState, newSetupCode } from "../setup/state";

async function main(): Promise<number> {
  const [cmd, ...flags] = process.argv.slice(2);
  if (cmd !== "code") {
    process.stderr.write("usage: setup-cli code [--if-setup]\n");
    return 2;
  }
  const state = await computeSetupState();
  if (state !== "needs_admin") {
    if (flags.includes("--if-setup")) return 0;
    process.stderr.write(`the panel is already set up (state: ${state}); no setup code needed\n`);
    return 3;
  }
  process.stdout.write(`${await newSetupCode()}\n`);
  return 0;
}

main()
  .then(async (code) => {
    await closeDb().catch(() => {});
    process.exit(code);
  })
  .catch(async (e) => {
    process.stderr.write(`setup-cli: ${e instanceof Error ? e.message : String(e)}\n`);
    await closeDb().catch(() => {});
    process.exit(1);
  });
