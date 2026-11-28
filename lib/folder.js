// Finds slskd's downloads folder the way Aurral does: slskd reports it, and
// Aurral's remote path mappings for slskd turn that into a path Aurral sees.
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const trimSlashes = (value) =>
  String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");

// Mirrors Aurral's resolveLocalPath: the first mapping whose remote path
// starts the reported one swaps that part for its local path.
export function mapPath(reported, mappings = []) {
  const remote = reported.replace(/\\/g, "/");
  for (const mapping of mappings) {
    const source = String(mapping?.source || "all").toLowerCase();
    if (source !== "all" && source !== "slskd") continue;
    const prefix = trimSlashes(mapping.remote);
    const local = String(mapping.local || "").trim();
    if (!prefix || !local) continue;
    const lower = remote.toLowerCase();
    if (lower !== prefix.toLowerCase() && !lower.startsWith(`${prefix.toLowerCase()}/`)) continue;
    const rest = remote.slice(prefix.length).replace(/^\//, "");
    return rest ? path.resolve(local, ...rest.split("/")) : path.resolve(local);
  }
  return null;
}

async function isFolder(candidate) {
  try {
    if (!(await fs.stat(candidate)).isDirectory()) return false;
    await fs.access(candidate, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function reportedBySlskd(slskd) {
  const url = trimSlashes(slskd?.url);
  if (!url) throw new Error("slskd isn't set up in Aurral's Settings > Downloads");
  const headers = { Accept: "application/json" };
  if (slskd.apiKey) headers["X-API-KEY"] = String(slskd.apiKey).trim();
  const response = await fetch(`${url}/api/v0/options`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403)
    throw new Error(
      "slskd won't tell Aurral its downloads folder. Give Aurral's slskd API key the administrator role in slskd",
    );
  if (!response.ok) throw new Error(`slskd answered ${response.status}`);
  const downloads = (await response.json())?.directories?.downloads;
  if (!String(downloads || "").trim())
    throw new Error("slskd has no downloads folder set in its options");
  return String(downloads).trim();
}

// Answers { folder, reported } for the folder slskd saves finished downloads
// in, as Aurral sees it, or throws saying why it can't be found.
export async function findSlskdFolder(settings) {
  const reported = await reportedBySlskd(settings?.integrations?.slskd);
  const mapped = mapPath(reported, settings?.pathMappings);
  for (const candidate of [path.resolve(reported), mapped].filter(Boolean))
    if (await isFolder(candidate)) return { folder: candidate, reported };
  throw new Error(
    mapped
      ? `slskd saves downloads in ${reported}, which Aurral's slskd path mapping makes ${mapped}, but Aurral can't open either`
      : `slskd saves downloads in ${reported}, which Aurral can't open. Add an slskd mapping for it under Settings > Downloads > Remote path mappings, or enter the folder here`,
  );
}
