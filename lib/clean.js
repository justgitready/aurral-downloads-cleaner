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

// A file or folder changed this recently may still be part of a download slskd
// is finishing, or one Aurral is about to import, so it's left for a later run.
export const QUIET_MS = 30 * 60_000;

// A run with Dry run on writes the same lines as one without, each after
// "Dry run: ", and changes nothing. `gone` holds the paths it would have
// deleted, so the steps after see the folder as a run without Dry run would.
const say = (dryRun, message) => console.log(dryRun ? `Dry run: ${message}` : message);

const isLeftover = (entry) =>
  entry.isFile() && LEFTOVERS.has(path.extname(entry.name).toLowerCase());

const list = (names) =>
  `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;

// rmdir's the folder once its leftovers are deleted. A network share can list
// a deleted file for a moment after (or, over NFS, as a .nfs file while
// something holds it open), so a folder that only still lists what was just
// deleted is tried a few more times. One that still lists nothing yet won't go
// after a second try holds files an SMB share doesn't show (names that aren't
// UTF-8, or veto files), which waiting doesn't change.
// Answers why it was kept, or null.
async function removeFolder(folder, entries, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rmdir(folder);
      return null;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") return `${error.message}.`;
      const names = await fs.readdir(folder).catch(() => []);
      const arrived = names.filter(
        (name) => !name.startsWith(".nfs") && !entries.some((entry) => entry.name === name),
      );
      if (arrived.length)
        return `${list(arrived)} appeared in it while the plugin was removing it, likely a download slskd just finished.`;
      if (!names.length && attempt >= 2)
        return "it looks empty here, but the share won't remove it, so it holds files the share doesn't show. An SMB share leaves out names it can't turn into UTF-8, like Latin-1 names a download can come with (rename them on the server with convmv -f latin1 -t utf8), and Samba's veto files. Aurral can't see or import those files either.";
      if (names.length && attempt >= attempts)
        return `it still lists ${list(names)} after they were deleted. A network share, or another program holding them open, can do that.`;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

// Removes a folder left with only what slskd downloads beside audio, then its
// parents the same way, up to the downloads folder. Each leftover is deleted
// by name and the folder with a plain rmdir, which fails if anything arrived
// meanwhile, so a track slskd moves in at that moment is never lost. A folder
// with anything else in it, or a leftover changed in the last QUIET_MS, stays.
async function prune(root, directory, { now = Date.now(), dryRun = false, gone = new Set() } = {}) {
  const base = path.resolve(root);
  let removed = 0;
  for (let folder = path.resolve(directory); folder.startsWith(`${base}${path.sep}`);) {
    const entries = (await fs.readdir(folder, { withFileTypes: true }).catch(() => null))?.filter(
      (entry) => !gone.has(path.join(folder, entry.name)),
    );
    if (!entries || !entries.every(isLeftover)) break;
    const stats = await Promise.all(
      entries.map((entry) => path.join(folder, entry.name)).map((file) =>
        fs.stat(file).catch(() => null),
      ),
    );
    if (stats.some((stat) => !stat || now - stat.mtimeMs < QUIET_MS)) break;
    const relative = path.relative(base, folder);
    if (dryRun) {
      say(true, `Removed ${relative}${entries.length ? `, with ${entries.map((entry) => entry.name).join(", ")}` : ""}`);
      for (const entry of entries) gone.add(path.join(folder, entry.name));
      gone.add(folder);
      removed++;
      folder = path.dirname(folder);
      continue;
    }
    const deletedNames = [];
    const failures = [];
    for (const entry of entries) {
      try {
        await fs.unlink(path.join(folder, entry.name));
        deletedNames.push(entry.name);
      } catch (error) {
        if (error.code === "ENOENT") deletedNames.push(entry.name);
        else failures.push({ name: entry.name, error });
      }
    }
    const deleted = deletedNames.length
      ? ` Its ${list(deletedNames)} ${deletedNames.length === 1 ? "was" : "were"} deleted.`
      : "";
    if (failures.length) {
      const { error } = failures[0];
      const why =
        error.code === "EACCES" || error.code === "EPERM"
          ? "Aurral's user isn't allowed to delete files there, likely because slskd saved them as another user. Give Aurral's user write access to slskd's downloads folder"
          : error.message;
      console.warn(
        `Couldn't remove the folder ${relative}: couldn't delete ${list(failures.map((failure) => failure.name))}: ${why}.${deleted}`,
      );
      break;
    }
    const kept = await removeFolder(folder, entries);
    if (kept) {
      console.log(`Kept the folder ${relative}: ${kept}${deleted} A later run looks at it again.`);
      break;
    }
    console.log(
      `Removed ${relative}${entries.length ? `, with ${entries.map((entry) => entry.name).join(", ")}` : ""}`,
    );
    removed++;
    folder = path.dirname(folder);
  }
  return removed;
}

const sizeOf = (bytes) =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.round(bytes / 1e3)} KB`;

// Deletes the file Aurral took and its copies, except a copy that's still the
// track of a job Aurral is downloading or holding for review (`keep`), or that
// changed in the last QUIET_MS. Answers how many of them are left for a later run.
export async function clean({ root, dataFolder, files, used, profile, keep, dryRun, gone = new Set(), now = Date.now() }) {
  const doomed = copiesOf(files, used, profile);
  const removed = [];
  let freed = 0;
  let waiting = 0;
  for (const relative of doomed) {
    const absolute = inside(root, relative);
    if (!absolute || !AUDIO.has(path.extname(absolute).toLowerCase())) continue;
    const stat = await fs.stat(absolute).catch(() => null);
    if (stat && (keep.has(relative) || now - stat.mtimeMs < QUIET_MS)) {
      waiting++;
      continue;
    }
    if (gone.has(absolute)) continue;
    if (dryRun) {
      if (!stat) continue;
      gone.add(absolute);
      removed.push(relative);
      freed += files[relative]?.size ?? 0;
      say(true, `Deleted ${relative} (${sizeOf(files[relative]?.size ?? 0)})`);
      continue;
    }
    try {
      await fs.unlink(absolute);
      removed.push(relative);
      freed += files[relative]?.size ?? 0;
      console.log(`Deleted ${relative} (${sizeOf(files[relative]?.size ?? 0)})`);
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`Couldn't delete ${relative}: ${error.message}`);
        waiting++;
      } else {
        removed.push(relative);
        console.log(`${relative} was already gone`);
      }
    }
  }
  if (!dryRun) await forget(dataFolder, root, removed);
  const folders = new Set(removed.map((relative) => path.dirname(path.join(root, relative))));
  for (const folder of folders) await prune(root, folder, { now, dryRun, gone });
  if (removed.length)
    say(dryRun, `Freed ${sizeOf(freed)} from ${removed.length} ${removed.length === 1 ? "file" : "files"} in slskd's downloads`);
  return waiting;
}

// Removes the folders anywhere in the downloads folder that have no audio
// left, only what slskd downloads beside it, like the ones Aurral's own
// imports leave, for up to `budgetMs`. Each is removed as it's found, and its
// parents with it when they're left the same way. A run that runs out of time
// starts from the top again next time; the folders it removed are gone by then.
export async function sweep(root, budgetMs, { dryRun = false, gone = new Set() } = {}) {
  const started = Date.now();
  const base = path.resolve(root);
  const folders = [base];
  let removed = 0;
  while (folders.length) {
    if (Date.now() - started > budgetMs) return { removed, complete: false };
    const folder = folders.pop();
    if (gone.has(folder)) continue;
    const entries = (await fs.readdir(folder, { withFileTypes: true }).catch(() => null))?.filter(
      (entry) => !gone.has(path.join(folder, entry.name)),
    );
    if (!entries) continue;
    const children = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
    for (const child of children) folders.push(path.join(folder, child.name));
    if (folder !== base && !children.length && entries.every(isLeftover))
      removed += await prune(base, folder, { dryRun, gone });
  }
  return { removed, complete: true };
}

// Deletes files the Library already has at the same quality or better, each
// with the reason, and the folders that leaves with no audio. A file changed
// in the last QUIET_MS stays. Answers how many were deleted, or would be.
export async function dropRedundant({ root, dataFolder, doomed, dryRun, gone = new Set(), now = Date.now() }) {
  const removed = [];
  let freed = 0;
  let count = 0;
  for (const { relative, why } of doomed) {
    const absolute = inside(root, relative);
    if (!absolute || !AUDIO.has(path.extname(absolute).toLowerCase())) continue;
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat || now - stat.mtimeMs < QUIET_MS || gone.has(absolute)) continue;
    count++;
    if (dryRun) {
      gone.add(absolute);
      removed.push(relative);
      freed += stat.size;
      say(true, `Deleted ${relative} (${sizeOf(stat.size)}): ${why}`);
      continue;
    }
    try {
      await fs.unlink(absolute);
      removed.push(relative);
      freed += stat.size;
      console.log(`Deleted ${relative} (${sizeOf(stat.size)}): ${why}`);
    } catch (error) {
      count--;
      if (error.code !== "ENOENT") console.warn(`Couldn't delete ${relative}: ${error.message}`);
    }
  }
  if (!dryRun) await forget(dataFolder, root, removed);
  const folders = new Set(removed.map((relative) => path.dirname(path.join(root, relative))));
  for (const folder of folders) await prune(root, folder, { now, dryRun, gone });
  if (removed.length)
    say(dryRun, `Freed ${sizeOf(freed)} from ${removed.length} ${removed.length === 1 ? "file" : "files"} the Library already has`);
  return removed.length;
}
