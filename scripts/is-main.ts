import { pathToFileURL } from "node:url";

/** True when the module at `metaUrl` is the script node was started with. Works on Windows and with spaces in paths. */
export const isMain = (metaUrl: string, argv1 = process.argv[1]) => Boolean(argv1) && metaUrl === pathToFileURL(argv1).href;
