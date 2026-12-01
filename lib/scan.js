import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import taglib from "../vendor/taglib.js";

const { File, ReadStyle } = taglib;

export const AUDIO = new Set([".flac", ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".opus"]);
const INDEX_FILE = "index.json";
// Anything smaller is a broken or partial download, not a track.
const MIN_BYTES = 64 * 1024;

// slskd saves a file it already has under a new name with `_<ticks>` before the extension:
// `01 - Song.flac`, `01 - Song_639012345678901234.flac`. These share one name.
const SLSKD_COPY = /_\d{15,}$/;
export function baseName(file) {
  const extension = path.extname(file);
  return path.basename(file, extension).replace(SLSKD_COPY, "") + extension.toLowerCase();
}

export const sameName = (left, right) =>
  path.dirname(left) === path.dirname(right) && baseName(left) === baseName(right);

// Aurral's quality tiers, best first, as its default lossless profile orders them.
export const TIERS = [
  "flac-hires",
  "flac-standard",
  "mp3-320",
  "m4a-320",
  "mp3-256",
  "m4a-256",
  "mp3-192",
  "m4a-192",
  "mp3-128",
  "m4a-128",
];

function lossyTier(family, kbps) {
  if (!kbps || kbps < 128) return null;
  if (kbps >= 320) return `${family}-320`;
  if (kbps >= 256) return `${family}-256`;
  if (kbps >= 192) return `${family}-192`;
  return `${family}-128`;
}

function quality(extension, properties) {
  const kbps = properties?.audioBitrate || null;
  // Bit depth and sample rate of a lossless file, to compare it with FLAC.
  const depth = { bitDepth: properties?.bitsPerSample || null, sampleRate: properties?.audioSampleRate || null };
  if (extension === ".flac") {
    const hires = properties?.bitsPerSample > 16 || properties?.audioSampleRate > 48000;
    return {
      tier: hires ? "flac-hires" : "flac-standard",
      // Aurral reads the bit depth and sample rate from the format, as it does a file name.
      format: hires
        ? `flac ${properties.bitsPerSample}bit ${properties.audioSampleRate / 1000}kHz`
        : "flac",
      bitrate: kbps,
      lossless: true,
      ...depth,
    };
  }
  if (extension === ".mp3") return { tier: lossyTier("mp3", kbps), format: "mp3", bitrate: kbps, lossless: false };
  if (extension === ".ogg" || extension === ".oga" || extension === ".opus")
    return { tier: null, format: extension.slice(1), bitrate: kbps, lossless: false };
  const codecs = (properties?.codecs ?? []).map((codec) => codec?.description ?? "").join(" ");
  if (extension === ".m4a" || extension === ".aac") {
    // Without the file's properties, it may be AAC or ALAC.
    if (!properties) return { tier: null, format: "m4a", bitrate: null, lossless: null };
    if (/alac|lossless/i.test(codecs)) return { tier: null, format: "alac", bitrate: kbps, lossless: true, ...depth };
    return { tier: lossyTier("m4a", kbps), format: "m4a", bitrate: kbps, lossless: false };
  }
  return { tier: null, format: extension.slice(1), bitrate: kbps, lossless: null };
}

// Without tags, slskd's folders usually read `Artist - Album (Year)/01 - Title.flac`
// or `01 - Artist - Title.flac`.
function fromNames(relative) {
  const stem = path.basename(baseName(relative), path.extname(relative));
  const folder = path.basename(path.dirname(relative));
  const parts = stem
    .replace(/^\s*\d{1,3}\s*[-.)_]?\s*/, "")
    .split(/\s+-\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const [folderArtist, ...folderAlbum] = folder.split(/\s+-\s+/);
  return {
    title: parts.at(-1) || stem,
    artist: parts.length > 1 ? parts[0] : folderAlbum.length ? folderArtist.trim() : "",
    album: folderAlbum.length ? folderAlbum.join(" - ").replace(/\s*[[(]\d{4}[\])]\s*$/, "") : "",
  };
}

function readTags(absolute, relative) {
  const extension = path.extname(absolute).toLowerCase();
  let file;
  try {
    file = File.createFromPath(absolute, undefined, ReadStyle.Average | ReadStyle.PictureLazy);
  } catch {
    return { ...fromNames(relative), ...quality(extension, null), tagged: false };
  }
  try {
    const { tag, properties } = file;
    const guess = fromNames(relative);
    const title = tag.title?.trim();
    const artist = tag.performers?.[0]?.trim() || tag.albumArtists?.[0]?.trim();
    return {
      title: title || guess.title,
      artist: artist || guess.artist,
      album: tag.album?.trim() || guess.album,
      albumArtist: tag.albumArtists?.[0]?.trim() || "",
      trackNumber: tag.track || null,
      discNumber: tag.disc || null,
      mbid: tag.musicBrainzTrackId || "",
      releaseMbid: tag.musicBrainzReleaseId || "",
      releaseGroupMbid: tag.musicBrainzReleaseGroupId || "",
      durationMs: properties?.durationMilliseconds || null,
      ...quality(extension, properties),
      tagged: Boolean(title && artist),
    };
  } finally {
    file.dispose();
  }
}

// Each audio file in the folder with its size and time. A folder at a time is
// read with plain synchronous calls, about 30 times faster than awaiting each
// file's stat, then the walk yields so timers (like Test's limit) still run.
async function* walk(root) {
  const folders = [root];
  while (folders.length) {
    const directory = folders.pop();
    let entries;
    try {
      entries = fsSync.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    const found = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) folders.push(absolute);
      else if (entry.isFile() && AUDIO.has(path.extname(entry.name).toLowerCase())) {
        let stat = null;
        try {
          stat = fsSync.statSync(absolute);
        } catch {}
        found.push([path.relative(root, absolute), stat]);
      }
    }
    yield* found;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function inside(root, relative) {
  const absolute = path.resolve(root, String(relative ?? ""));
  const base = path.resolve(root);
  return absolute.startsWith(`${base}${path.sep}`) ? absolute : null;
}

// What the plugin knows about each audio file in the folder, by its path in the folder.
// Tags are read once and again only when a file's size or time changes.
const SAVE_EVERY_MS = 10_000;
const YIELD_EVERY = 20;
let index = null;
let refreshing = null;

async function load(dataFolder, root) {
  if (index?.root === root) return index;
  const saved = await fs
    .readFile(path.join(dataFolder, INDEX_FILE), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  index = saved?.root === root ? saved : { root, files: {}, complete: false };
  return index;
}

async function save(dataFolder) {
  const target = path.join(dataFolder, INDEX_FILE);
  await fs.writeFile(`${target}.tmp`, JSON.stringify(index));
  await fs.rename(`${target}.tmp`, target);
}

async function refreshFor(dataFolder, root, budgetMs, stopMs) {
  const started = Date.now();
  const current = await load(dataFolder, root);
  const seen = new Set();
  let read = 0;
  let complete = true;
  let walked = true;
  let saved = started;
  for await (const [relative, stat] of walk(root)) {
    // Past `stopMs` the walk ends, and files it didn't reach stay as they were.
    if (Date.now() - started > stopMs) {
      walked = false;
      complete = false;
      break;
    }
    seen.add(relative);
    if (!stat || stat.size < MIN_BYTES) {
      delete current.files[relative];
      continue;
    }
    const known = current.files[relative];
    // An M4A read before the plugin kept its codec is read again, to tell ALAC from AAC.
    const stale =
      (known && !("lossless" in known) && /\.(m4a|aac)$/i.test(relative) && !known.tier) ||
      // A tagged file read before the plugin kept its MusicBrainz release is read again.
      (known?.tagged && !("releaseMbid" in known));
    if (known?.size === stat.size && known.mtimeMs === stat.mtimeMs && !stale) continue;
    if (Date.now() - started > budgetMs) {
      complete = false;
      continue;
    }
    current.files[relative] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ...readTags(path.join(root, relative), relative),
    };
    read++;
    // Reading tags doesn't wait on anything, so it pauses now and then to let
    // the plugin's other work, like Aurral's answers, come in.
    if (read % YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve));
    // Aurral can stop the plugin's process mid-read, so what's read is kept as it goes.
    if (Date.now() - saved > SAVE_EVERY_MS) {
      await save(dataFolder);
      saved = Date.now();
    }
  }
  if (walked)
    for (const relative of Object.keys(current.files))
      if (!seen.has(relative)) delete current.files[relative];
  current.complete = complete;
  await save(dataFolder);
  return { files: current.files, read, complete };
}

// Brings the index up to date, reading new files' tags for up to `budgetMs`
// and walking the folder for up to `stopMs`. A call that arrives while a
// refresh runs gets the index as it stands, so it never waits out a long
// scheduled refresh.
export async function refresh(dataFolder, root, budgetMs, stopMs = Infinity) {
  if (refreshing) {
    const current = await load(dataFolder, path.resolve(root));
    return { files: current.files, read: 0, complete: false };
  }
  refreshing = refreshFor(dataFolder, path.resolve(root), budgetMs, stopMs);
  try {
    return await refreshing;
  } finally {
    refreshing = null;
  }
}

export async function forget(dataFolder, root, relatives) {
  const current = await load(dataFolder, path.resolve(root));
  for (const relative of relatives) delete current.files[relative];
  await save(dataFolder);
}

export async function files(dataFolder, root) {
  return (await load(dataFolder, path.resolve(root))).files;
}
