import path from "node:path";
import { TIERS, baseName } from "./scan.js";

// Lowercase letters and digits only, without accents, `feat.` credits, or a leading "The".
export function normal(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\s+(feat|ft|featuring)\.?\s.*$/, "")
    .replace(/^the\s+/, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

// A title without anything in brackets, like "(Remastered 2011)" or "[Live]".
export const core = (value) => normal(String(value ?? "").replace(/\s*[[(][^\])]*[\])]/g, ""));

// Each file's names normalized once, so matching doesn't redo it per track.
function prepared(file) {
  return {
    title: normal(file.title),
    titleCore: core(file.title),
    artists: [file.artist, file.albumArtist].map(normal).filter(Boolean),
    album: core(file.album),
  };
}

function titleScore(want, wantCore, found) {
  if (!want || !found.title) return 0;
  if (want === found.title) return 3;
  if (wantCore && wantCore === found.titleCore) return 2;
  return 0;
}

function artistScore(want, found) {
  if (!want) return 0;
  if (found.artists.includes(want)) return 2;
  // "Artist A & Artist B" or "Artist, Other" credits.
  if (found.artists.some((name) => name.startsWith(want) || want.startsWith(name))) return 1;
  return 0;
}

const add = (map, key, value) => {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

// The folder's files by normalized title, title without brackets, and
// MusicBrainz recording, built once per run. A track only looks at the files
// that share one of those, not the whole folder.
export function lookupOf(files) {
  const byTitle = new Map();
  const byMbid = new Map();
  for (const [relative, file] of Object.entries(files)) {
    const entry = { relative, file, names: prepared(file) };
    add(byTitle, entry.names.title, entry);
    if (entry.names.titleCore !== entry.names.title) add(byTitle, entry.names.titleCore, entry);
    add(byMbid, file.mbid, entry);
  }
  return { byTitle, byMbid };
}

// Aurral's quality profile: tiers best first, the ones allowed, and the cutoff.
export function profileOf(settings) {
  const profile = settings?.qualityProfile ?? {};
  const order = Array.isArray(profile.order) && profile.order.length ? profile.order : TIERS;
  const enabled = new Set(Array.isArray(profile.enabled) ? profile.enabled : order);
  return { order, enabled, cutoff: profile.cutoff ?? "flac-standard" };
}

export const rank = (profile, tier) => {
  const index = profile.order.indexOf(tier);
  return index === -1 ? Infinity : index;
};

// Whether a file is lossless: true, false, or null when it can't be told.
// Files indexed before the plugin kept this are told by their extension.
export function losslessOf(file, relative = "") {
  if (typeof file.lossless === "boolean") return file.lossless;
  if (file.tier) return file.tier.startsWith("flac-");
  const extension = path.extname(relative).toLowerCase();
  if (extension === ".flac") return true;
  if ([".mp3", ".ogg", ".oga", ".opus"].includes(extension)) return false;
  return null;
}

// The tier to compare a file by: its own, or for ALAC, the FLAC tier of the
// same bit depth and sample rate, since both are lossless.
export function comparableTier(file) {
  if (file.tier) return file.tier;
  if (file.lossless !== true || !file.bitDepth || !file.sampleRate) return null;
  return file.bitDepth > 16 || file.sampleRate > 48000 ? "flac-hires" : "flac-standard";
}

// What a file's quality is called in the log.
export const qualityName = (file, relative = "") =>
  file.tier ||
  (comparableTier(file) ? `ALAC like ${comparableTier(file)}` : losslessOf(file, relative) === false ? `${file.format || "lossy"} of unknown bitrate` : file.format || "unknown");

// Whether a file is no better than a Library copy of `libraryTier`, by the
// profile: the same or worse. A lossy file of unknown bitrate is no better
// than a FLAC copy when the profile ranks FLAC above every lossy tier.
export function noBetter(profile, file, libraryTier, relative = "") {
  const known = (tier) => Boolean(tier) && profile.order.includes(tier);
  if (!known(libraryTier)) return false;
  const tier = comparableTier(file);
  if (known(tier)) return rank(profile, tier) >= rank(profile, libraryTier);
  if (losslessOf(file, relative) !== false || !libraryTier.startsWith("flac-")) return false;
  const lossy = profile.order.filter((each) => !each.startsWith("flac-"));
  return lossy.every((each) => rank(profile, libraryTier) < rank(profile, each));
}

// Whether a file is better than a Library copy of `libraryTier`, by the profile.
export function better(profile, file, libraryTier) {
  const tier = comparableTier(file);
  const known = (each) => Boolean(each) && profile.order.includes(each);
  return known(tier) && known(libraryTier) && rank(profile, tier) < rank(profile, libraryTier);
}

// Whether Aurral would take a file of this tier for a track, as its own upgrade check does.
export function acceptable(profile, tier, currentTier) {
  if (!tier || !profile.enabled.has(tier)) return false;
  if (!currentTier) return true;
  if (!profile.enabled.has(currentTier)) return true;
  return rank(profile, tier) < rank(profile, currentTier);
}

// The files in the folder that are this job's track, best first.
// With `profile` null, any quality: the files that are the track at all.
export function candidates(lookup, job, profile, currentTier = null) {
  const want = normal(job.trackName);
  const wantCore = core(job.trackName);
  const wantArtist = normal(job.artistName);
  const wantAlbum = core(job.albumName);
  const near = new Set([
    ...(lookup.byTitle.get(want) ?? []),
    ...(lookup.byTitle.get(wantCore) ?? []),
    ...((job.trackMbid && lookup.byMbid.get(job.trackMbid)) || []),
  ]);
  const found = [];
  for (const { relative, file, names } of near) {
    const byMbid = Boolean(job.trackMbid && file.mbid === job.trackMbid);
    const title = titleScore(want, wantCore, names);
    const artist = artistScore(wantArtist, names);
    if (!byMbid && (!title || !artist)) continue;
    if (profile && !acceptable(profile, file.tier, currentTier)) continue;
    // A different album is often a different recording, like a live or remastered one.
    if (wantAlbum && names.album && wantAlbum !== names.album) continue;
    if (job.durationMs && file.durationMs && Math.abs(job.durationMs - file.durationMs) > 10_000)
      continue;
    const score = (byMbid ? 10 : title + artist) + (file.album ? 2 : 0);
    found.push({ relative, file, score });
  }
  return found.sort(
    (left, right) =>
      right.score - left.score ||
      (profile ? rank(profile, left.file.tier) - rank(profile, right.file.tier) : 0) ||
      right.file.mtimeMs - left.file.mtimeMs,
  );
}

// The same recording: the same title and artist on the same album.
export function sameTrack(left, right) {
  if (!left.tagged || !right.tagged) return false;
  return (
    normal(left.title) === normal(right.title) &&
    normal(left.artist) === normal(right.artist) &&
    Boolean(normal(left.album)) &&
    normal(left.album) === normal(right.album)
  );
}

export const sameFile = (left, right) =>
  path.dirname(left) === path.dirname(right) && baseName(left) === baseName(right);
