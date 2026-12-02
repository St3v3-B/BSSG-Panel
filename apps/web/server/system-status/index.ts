/**
 * Systeemstatus: registry + alle checks. Importeer checks hier (één regel per module), zodat ze geregistreerd zijn
 * voordat de router of de scheduler de registry gebruikt. Zie docs/system-status.md.
 */
import "./builtin";

export * from "./registry";
