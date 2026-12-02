/** Teksten van de probleemhulp op de serverpagina. */
import type { ProblemCode } from "@panel/api";

export const problemHelpEn = {
  crashed: (at: string, code: number | null) => `The server crashed (${at}${code !== null ? `, exit code ${code}` : ""}).`,
  stopped: "The server stopped because of a problem.",
  unknown: "We do not recognise the cause. Look at the last lines in the console.",
  causes: {
    memory_limit: { title: "The server ran out of memory and the system stopped it.", fix: "Give the server more RAM, or use fewer plugins, mods or players." },
    out_of_memory: { title: "The program ran out of memory.", fix: "Give the server more RAM, or use fewer plugins or mods." },
    eula: { title: "The Minecraft EULA has not been accepted yet.", fix: "Open eula.txt under Files, set eula=true and start the server again." },
    disk_full: { title: "The disk is full.", fix: "Delete files you do not need, or ask for more disk space." },
    java_version: { title: "The Java version is too old.", fix: "Choose a newer Java version, or a plugin or mod that fits your version." },
    port_in_use: { title: "The port is already in use.", fix: "Use the port the panel gave this server. Do not change it in the game settings." },
    missing_jar: { title: "The start file is missing or damaged.", fix: "Check the file name under Settings. Otherwise reinstall the server; make a backup first." },
    missing_dependency: { title: "A plugin or mod needs something that is missing:", fix: "Install what is missing, or remove the plugin or mod." },
    mod_conflict: { title: "Some mods do not work together.", fix: "See in the console which mods these are. Update them or remove one." },
    plugin_error: { title: "A plugin cannot start:", fix: "Update the plugin, or remove it for now and start again." },
    world_damaged: { title: "The world cannot be loaded.", fix: "Restore a backup. Make a copy of the world first." },
    node_module: { title: "A file or package is missing:", fix: "Check that it is in package.json and reinstall the server; make a backup first." },
    database: { title: "The database cannot be reached or the password is wrong.", fix: "Compare the details in your configuration with those under Databases." },
    config_error: { title: "There is a mistake in a configuration file.", fix: "See in the console which file and line it is, and fix it." },
    permission: { title: "The server is not allowed to open a file.", fix: "See in the console which file it is. Upload it again or delete it." },
    hang: { title: "The server was stuck for too long.", fix: "Often a plugin or mod asks too much. Remove the one you added last or give it more CPU." },
  } satisfies Record<ProblemCode, { title: string; fix: string }>,
};
