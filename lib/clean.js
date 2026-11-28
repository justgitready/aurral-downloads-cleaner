import fs from "node:fs/promises";
import path from "node:path";
import { sameTrack } from "./match.js";
import { AUDIO, forget, inside, sameName } from "./scan.js";

// What slskd leaves beside the audio of a folder it downloaded.
const LEFTOVERS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".bmp",
  ".txt",
  ".nfo",
  ".sfv",
  ".md5",
  ".m3u",
  ".m3u8",
  ".cue",
  ".log",
  ".accurip",
  ".url",
  ".ini",
  ".db",
  ".lrc",
]);

// The used file and every other copy of it: slskd's numbered copies of the same file, and the
// same track from other downloads when it isn't better than the one Aurral took.
export function copiesOf(files, used, profile) {
  const rank = (tier) => profile.order.indexOf(tier);
  const file = files[used];
  if (!file) return [used];
  return Object.entries(files)
    .filter(
      ([relative, other]) =>
        relative === used ||
        sameName(relative, used) ||
        (rank(file.tier) >= 0 && rank(other.tier) >= rank(file.tier) && sameTrack(file, other)),
    )
    .map(([relative]) => relative);
}

// Removes a folder whose audio is all gone, with what slskd left beside it, and then its
// parents the same way, up to the downloads folder.
async function prune(root, directory) {
  const base = path.resolve(root);
  for (let folder = path.resolve(directory); folder.startsWith(`${base}${path.sep}`);) {
    const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    const left = entries.filter(
      (entry) => !(entry.isFile() && LEFTOVERS.has(path.extname(entry.name).toLowerCase())),
    );
    if (left.length) return;
    await fs.rm(folder, { recursive: true });
    for (const entry of entries)
      console.log(`Deleted ${path.relative(base, path.join(folder, entry.name))}, left beside the audio`);
    console.log(`Removed the emptied folder ${path.relative(base, folder)}`);
    folder = path.dirname(folder);
  }
}

const sizeOf = (bytes) =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.round(bytes / 1e3)} KB`;

export async function clean({ root, dataFolder, files, used, profile, dryRun }) {
  const doomed = copiesOf(files, used, profile);
  const removed = [];
  let freed = 0;
  for (const relative of doomed) {
    const absolute = inside(root, relative);
    if (!absolute || !AUDIO.has(path.extname(absolute).toLowerCase())) continue;
    if (dryRun) {
      console.log(`Dry run: would delete ${relative}`);
      continue;
    }
    try {
      await fs.unlink(absolute);
      removed.push(relative);
      freed += files[relative]?.size ?? 0;
      console.log(`Deleted ${relative} (${sizeOf(files[relative]?.size ?? 0)})`);
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`Couldn't delete ${relative}: ${error.message}`);
      else {
        removed.push(relative);
        console.log(`${relative} was already gone`);
      }
    }
  }
  if (dryRun) return doomed.length;
  await forget(dataFolder, root, removed);
  const folders = new Set(removed.map((relative) => path.dirname(path.join(root, relative))));
  for (const folder of folders) await prune(root, folder);
  console.log(
    `Freed ${sizeOf(freed)} from ${removed.length} ${removed.length === 1 ? "file" : "files"} in slskd's downloads`,
  );
  return removed.length;
}
