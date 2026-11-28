import fs from "node:fs/promises";
import path from "node:path";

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

// Copies through a hidden name in the same folder, so Aurral never sees half a file.
async function copyInto(source, target) {
  const temporary = path.join(path.dirname(target), `.downloads-cleaner-${process.pid}.part`);
  await fs.copyFile(source, temporary);
  await fs.rename(temporary, target).catch(async (error) => {
    await fs.rm(temporary, { force: true });
    throw error;
  });
}

async function moveFile(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.rename(from, to).catch(async (error) => {
    if (error.code !== "EXDEV") throw error;
    await fs.copyFile(from, to);
    await fs.unlink(from);
  });
}

// A missing track: the file goes where Aurral's retry finds it.
export async function placeMissing(libraryFolder, job, source) {
  const target = path.join(
    expectedFolder(libraryFolder, job),
    `${trackFileBase(job)}${path.extname(source).toLowerCase()}`,
  );
  await fs.mkdir(path.dirname(target), { recursive: true });
  await copyInto(source, target);
  return target;
}

// A cutoff-unmet track: the new file takes the old one's name, with its own extension. The old
// file waits in the plugin's data folder until Aurral has taken the new one.
export async function replaceFile({ dataFolder, jobId, finalPath, source }) {
  const target = path.join(
    path.dirname(finalPath),
    `${path.basename(finalPath, path.extname(finalPath))}${path.extname(source).toLowerCase()}`,
  );
  if (target !== finalPath && (await fs.stat(target).catch(() => null)))
    throw new Error(`${target} already exists`);
  const backup = path.join(dataFolder, "backup", String(jobId), path.basename(finalPath));
  await moveFile(finalPath, backup);
  try {
    await copyInto(source, target);
  } catch (error) {
    await moveFile(backup, finalPath);
    throw error;
  }
  return { target, backup };
}

export async function undoReplace({ finalPath, target, backup }) {
  await fs.rm(target, { force: true });
  await moveFile(backup, finalPath);
}

export async function dropBackup(backup) {
  await fs.rm(path.dirname(backup), { recursive: true, force: true });
}
