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

function titleScore(wanted, found) {
  if (!wanted || !found) return 0;
  if (normal(wanted) === normal(found)) return 3;
  if (core(wanted) && core(wanted) === core(found)) return 2;
  return 0;
}

function artistScore(wanted, file) {
  const want = normal(wanted);
  if (!want) return 0;
  const names = [file.artist, file.albumArtist].map(normal).filter(Boolean);
  if (names.includes(want)) return 2;
  // "Artist A & Artist B" or "Artist, Other" credits.
  if (names.some((name) => name.startsWith(want) || want.startsWith(name))) return 1;
  return 0;
}

// Aurral's quality profile: tiers best first, the ones allowed, and the cutoff.
export function profileOf(settings) {
  const profile = settings?.qualityProfile ?? {};
  const order = Array.isArray(profile.order) && profile.order.length ? profile.order : TIERS;
  const enabled = new Set(Array.isArray(profile.enabled) ? profile.enabled : order);
  return { order, enabled, cutoff: profile.cutoff ?? "flac-standard" };
}

const rank = (profile, tier) => {
  const index = profile.order.indexOf(tier);
  return index === -1 ? Infinity : index;
};

// Whether Aurral would take a file of this tier for a track, as its own upgrade check does.
export function acceptable(profile, tier, currentTier) {
  if (!tier || !profile.enabled.has(tier)) return false;
  if (!currentTier) return true;
  if (!profile.enabled.has(currentTier)) return true;
  return rank(profile, tier) < rank(profile, currentTier);
}

// The files in the folder that are this job's track, best first.
export function candidates(files, job, profile, currentTier = null) {
  const found = [];
  for (const [relative, file] of Object.entries(files)) {
    const byMbid = Boolean(job.trackMbid && file.mbid === job.trackMbid);
    const title = titleScore(job.trackName, file.title);
    const artist = artistScore(job.artistName, file);
    if (!byMbid && (!title || !artist)) continue;
    if (!acceptable(profile, file.tier, currentTier)) continue;
    // A different album is often a different recording, like a live or remastered one.
    if (job.albumName && file.album && core(job.albumName) !== core(file.album)) continue;
    if (job.durationMs && file.durationMs && Math.abs(job.durationMs - file.durationMs) > 10_000)
      continue;
    const score = (byMbid ? 10 : title + artist) + (file.album ? 2 : 0);
    found.push({ relative, file, score });
  }
  return found.sort(
    (left, right) =>
      right.score - left.score ||
      rank(profile, left.file.tier) - rank(profile, right.file.tier) ||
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
