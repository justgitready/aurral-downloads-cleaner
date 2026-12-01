import fs from "node:fs/promises";
import path from "node:path";
import { warn } from "./log.js";

// Aurral's own file naming (downloadUtils.ts), so a placed file sits exactly where Aurral looks
// for a track before it searches any download source.
export function sanitizePathPart(value, fallback = "Unknown") {
  const text = String(value || "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  return text || fallback;
}

const positive = (value) => {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? number : null;
};

function trackFileBase(job) {
  const title = sanitizePathPart(job.trackName, "Unknown Track");
  const track = positive(job.trackNumber);
  const disc = positive(job.discNumber);
  const position = track
    ? `${disc !== null && disc > 1 ? `${disc}-` : ""}${String(track).padStart(2, "0")} - `
    : "";
  return `${position}${title}`;
}

// Where Aurral checks for a Library track's file before it downloads one.
export function expectedFolder(libraryFolder, job) {
  return path.join(
    libraryFolder,
    sanitizePathPart(job.artistName, "Unknown Artist"),
    sanitizePathPart(job.albumName, "Unknown Album"),
  );
}

// The name Aurral accepts there: "Title", "07 - Title", or "2-07 - Title", any audio extension.
function isTrackFile(name, job) {
  const base = path.basename(name, path.extname(name));
  const title = sanitizePathPart(job.trackName, "Unknown Track");
  if (base === title) return true;
  const position =
    base.endsWith(` - ${title}`) && /^(?:(\d+)-)?(\d{2,3}) - $/.exec(base.slice(0, -title.length));
  const track = positive(job.trackNumber);
  return (
    Boolean(position) &&
    (!track || Number(position[2]) === track) &&
    Number(position[1] || 1) === (positive(job.discNumber) || 1)
  );
}

export async function existingTrackFile(libraryFolder, job) {
  const folder = expectedFolder(libraryFolder, job);
  const names = await fs.readdir(folder).catch(() => []);
  const name = names.find((entry) => !entry.startsWith(".") && isTrackFile(entry, job));
  return name ? path.join(folder, name) : null;
}

// A hard link where the two folders share a filesystem, so a file goes in
// instantly and takes no more space; a copy where they don't, as with separate
// Docker mounts. The link or copy is made under a hidden name in the same
// folder and renamed, so Aurral never sees half a file.
const NO_LINK = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"]);
let warnedCopy = false;

async function linkInto(source, target) {
  const temporary = path.join(path.dirname(target), `.downloads-cleaner-${process.pid}.part`);
  await fs.rm(temporary, { force: true });
  let how = "linked";
  try {
    await fs.link(source, temporary);
  } catch (error) {
    if (!NO_LINK.has(error.code)) throw error;
    if (!warnedCopy) {
      warnedCopy = true;
      warn(
        `Couldn't hard link into the Library (${error.code}), so files are copied. Mount slskd's downloads folder and the Library from one shared folder for instant moves.`,
      );
    }
    await fs.copyFile(source, temporary);
    how = "copied";
  }
  await fs.rename(temporary, target).catch(async (error) => {
    await fs.rm(temporary, { force: true });
    throw error;
  });
  return how;
}

async function moveFile(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.rename(from, to).catch(async (error) => {
    if (error.code !== "EXDEV") throw error;
    await fs.copyFile(from, to);
    await fs.unlink(from);
  });
}

const exists = (file) =>
  fs.stat(file).then(
    () => true,
    () => false,
  );

// slskd's lyrics beside a track go with it, named as Aurral names a track's lyrics.
async function bringLyrics(source, target) {
  const lyrics = path.join(path.dirname(source), `${path.basename(source, path.extname(source))}.lrc`);
  const beside = path.join(path.dirname(target), `${path.basename(target, path.extname(target))}.lrc`);
  if (!(await exists(lyrics)) || (await exists(beside))) return;
  await linkInto(lyrics, beside).catch((error) =>
    warn(`Couldn't bring ${path.basename(lyrics)} along: ${error.message}`),
  );
}

// A missing track: the file goes where Aurral's retry finds it.
export async function placeMissing(libraryFolder, job, source) {
  const target = path.join(
    expectedFolder(libraryFolder, job),
    `${trackFileBase(job)}${path.extname(source).toLowerCase()}`,
  );
  await fs.mkdir(path.dirname(target), { recursive: true });
  const how = await linkInto(source, target);
  await bringLyrics(source, target);
  return { target, how };
}

// Where a cutoff-unmet track's old file waits while Aurral reads the new one:
// beside it, hidden and without an audio extension, so Aurral's scan skips it
// and setting it aside is an instant rename on the same filesystem.
export const backupOf = (finalPath) =>
  path.join(path.dirname(finalPath), `.${path.basename(finalPath)}.downloads-cleaner-backup`);

// Where the new file of a cutoff-unmet track goes: the old one's name, with its own extension.
export const replacementOf = (finalPath, source) =>
  path.join(
    path.dirname(finalPath),
    `${path.basename(finalPath, path.extname(finalPath))}${path.extname(source).toLowerCase()}`,
  );

// A cutoff-unmet track: the old file is set aside and the new one takes its
// place. The caller saves `swap` first, so a run stopped halfway is undone by
// the next one.
export async function replaceFile({ finalPath, source }) {
  const target = replacementOf(finalPath, source);
  const backup = backupOf(finalPath);
  if (target !== finalPath && (await exists(target))) throw new Error(`${target} already exists`);
  await moveFile(finalPath, backup);
  try {
    const how = await linkInto(source, target);
    return { target, backup, how };
  } catch (error) {
    await moveFile(backup, finalPath);
    throw error;
  }
}

// Puts a cutoff-unmet track's old file back. Without a backup the old file never moved.
export async function undoReplace({ finalPath, target, backup }) {
  if (!backup || !(await exists(backup))) return false;
  if (target) await fs.rm(target, { force: true });
  await moveFile(backup, finalPath);
  return true;
}

export async function dropBackup(backup) {
  await fs.rm(backup, { force: true });
  // Earlier versions kept it in the plugin's data folder, one folder per track.
  if (path.basename(path.dirname(path.dirname(backup))) === "backup")
    await fs.rmdir(path.dirname(backup)).catch(() => {});
}
