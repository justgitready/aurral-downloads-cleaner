import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { aurral, usage } from "./lib/aurral.js";
import { clean, dropRedundant, sweep } from "./lib/clean.js";
import { findSlskdFolder } from "./lib/folder.js";
import { log, sentence, warn } from "./lib/log.js";
import { bestTier, details, explainAll, keptFiles, summary } from "./lib/explain.js";
import { albumNow, lookUp } from "./lib/library.js";
import { acceptable, candidates, comparableTier, lookupOf, noBetter, profileOf, qualityName, rank } from "./lib/match.js";
import {
  backupOf,
  dropBackup,
  existingTrackFile,
  placeMissing,
  replaceFile,
  replacementOf,
  undoReplace,
} from "./lib/place.js";
import { files as indexed, inside, refresh } from "./lib/scan.js";
import { scopeOf } from "./lib/scope.js";

const PLUGIN_ID = "downloads-cleaner";
const STATE_FILE = "state.json";
// A run has 10 minutes. Reading tags gets part of it, and a big folder carries on next run.
const INDEX_BUDGET_MS = 150_000;
const SCAN_WAIT_MS = 2 * 60_000;
const TEST_ANSWER_MS = 25_000;
// Each file placed costs a few API calls, so a big backlog fills over a few runs.
const MAX_PLACED_PER_RUN = 1000;
// Aurral stops a scheduled run after 10 minutes, and a menu run after 30,
// killing the plugin's process. A run ends well before, so it always resumes
// downloads itself; what it didn't get to waits for the next run.
const SCHEDULED_RUN_MS = 8 * 60_000;
const MENU_RUN_MS = 25 * 60_000;
// Time kept back at the end of a run for the upgrade scan and cleanup.
const WRAP_UP_MS = 3 * 60_000;
// How long a run spends looking for folders left with no audio.
const SWEEP_MS = 20_000;
// Aurral calls the schedule every 15 minutes; the plugin runs as often as its
// setting says, in 15-minute steps up to a day, an hour if it's empty. Aurral's
// calls drift by a little, so a run counts as due a couple of minutes early.
const STEP_MINUTES = 15;
const DEFAULT_MINUTES = 60;
const MAX_MINUTES = 24 * 60;
const DUE_SLACK_MS = 2 * 60_000;
const LAST_RUN_FILE = "last-run.json";
// A scheduled run looks up the albums in slskd's folder in the Library in the
// time it has left once its other work is done, up to LIBRARY_MAX_MS, keeping
// LIBRARY_MARGIN_MS for what follows. A menu run, which someone waits on,
// spends at most LIBRARY_MENU_MS.
const LIBRARY_MAX_MS = 5 * 60_000;
const LIBRARY_MARGIN_MS = 60_000;
const LIBRARY_MENU_MS = 30_000;
// Albums a run re-reads from Aurral before deleting files the Library has, one call each.
const MAX_VERIFY_ALBUMS = 300;
// Where each run writes the paths of the files left in slskd's folder, by reason.
const KEPT_FILE = "kept-files.txt";

// Lines only written with Debug logging on. Aurral's plugin log has no debug
// level, so they're info lines that start with "Debug:".
const debugOf = (settings) =>
  settings.debugLog === true ? (message) => console.log(`Debug: ${sentence(message)}`) : () => {};
// A debug line about what a run did, after "Dry run: " when it only would have.
const debugDone = (settings) => {
  const debug = debugOf(settings);
  return (message) => debug(settings.dryRun === true ? `Dry run: ${message}` : message);
};

// A run with Dry run on writes the lines a run without it would, each after
// "Dry run: ", and changes nothing.
const say = (settings, message) => log(settings.dryRun === true ? `Dry run: ${message}` : message);

// The run interval in minutes. Aurral saves settings without asking the
// plugin, so a value off the 15-minute steps is turned down here, where every
// scheduled run and Test check it: the schedule doesn't run until it's fixed.
function intervalOf(settings) {
  const raw = settings?.runEvery;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_MINUTES;
  const minutes = Number(raw);
  if (!Number.isInteger(minutes) || minutes < STEP_MINUTES || minutes > MAX_MINUTES || minutes % STEP_MINUTES)
    throw new Error(
      `"Run every" is ${String(raw).trim()}, which isn't a multiple of ${STEP_MINUTES} minutes from ${STEP_MINUTES} to ${MAX_MINUTES}, like 15, 30, 45, or 60. Scheduled runs are off until it's changed or emptied`,
    );
  return minutes;
}

const TICK_MS = STEP_MINUTES * 60_000;
const readLastRun = (dataFolder) =>
  fs
    .readFile(path.join(dataFolder, LAST_RUN_FILE), "utf8")
    .then(JSON.parse)
    .catch(() => ({}));

// Whether a scheduled run is due, and if so, records that it starts now.
// Each of Aurral's calls is recorded too, due or not, so the plugin knows
// when Aurral's next ones come and can say when it runs next.
async function due({ settings, dataFolder }) {
  const { at = 0 } = await readLastRun(dataFolder);
  const now = Date.now();
  const run = now - at >= intervalOf(settings) * 60_000 - DUE_SLACK_MS;
  await fs.writeFile(
    path.join(dataFolder, LAST_RUN_FILE),
    JSON.stringify({ at: run ? now : at, tick: now }),
  );
  return run;
}

// The first of Aurral's 15-minute calls at which a scheduled run is due.
async function nextRunAt({ settings, dataFolder }) {
  const minutes = intervalOf(settings);
  const { at, tick } = await readLastRun(dataFolder);
  if (!at && !tick) return null;
  let next = (tick ?? at) + TICK_MS;
  while (next - (at ?? 0) < minutes * 60_000 - DUE_SLACK_MS) next += TICK_MS;
  // Aurral was off or the plugin was turned off for a while: its calls come
  // every 15 minutes from some time after now.
  while (next < Date.now()) next += TICK_MS;
  return next;
}

const clock = (time) => new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

async function nextRunText(input) {
  try {
    const next = await nextRunAt(input);
    return next
      ? `The next scheduled run is at about ${clock(next)}.`
      : `Scheduled runs come every ${intervalOf(input.settings)} minutes.`;
  } catch (error) {
    return `${error.message}.`;
  }
}
const UPGRADE_CHECKS_MS = [0, 5000, 10_000, 15_000];
// A menu run waits this long for Aurral to take the files, to say how it went.
const MENU_WAIT_MS = 60_000;
// More changed albums than this get one whole-Library scan instead.
const MAX_ALBUM_SCANS = 5;
// 24-bit FLAC files a run puts in the Library in place of 16-bit FLAC.
const MAX_HIRES_PER_RUN = 100;
// A missing track Aurral hasn't taken by then was turned down, so its files stay.
const GIVE_UP_MS = 2 * 86_400_000;
const CUTOFF_UNMET = new Set(["upgrade", "below-floor"]);

const exists = (file) =>
  fs.stat(file).then(
    (stat) => stat.isFile(),
    () => false,
  );
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Whether two files hold the same audio: the same size, and the same first
// and last 64 KB. Read locally, so it costs no call to Aurral.
async function sameContent(left, right) {
  const [a, b] = await Promise.all([fs.stat(left), fs.stat(right)]).catch(() => [null, null]);
  if (!a || !b || a.size !== b.size) return false;
  const chunk = Math.min(65_536, a.size);
  const read = async (file) => {
    const handle = await fs.open(file, "r");
    try {
      const head = Buffer.alloc(chunk);
      const tail = Buffer.alloc(chunk);
      await handle.read(head, 0, chunk, 0);
      await handle.read(tail, 0, chunk, a.size - chunk);
      return Buffer.concat([head, tail]);
    } finally {
      await handle.close();
    }
  };
  const [x, y] = await Promise.all([read(left), read(right)]);
  return x.equals(y);
}

// The folder entered on the plugin's page, or else the one slskd reports to
// Aurral, which is then saved on the plugin's page, where it can be changed.
async function folderOf(api, settings, appSettings, { writable = false } = {}) {
  const chosen = String(settings.folder ?? "").trim();
  let root = chosen && path.resolve(chosen);
  let found = false;
  if (!root) {
    try {
      root = (await findSlskdFolder(appSettings)).folder;
      found = true;
    } catch (error) {
      throw new Error(`Couldn't find slskd's downloads folder: ${error.message}.`);
    }
  }
  const stat = await fs.stat(root).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`There's no folder at ${root}`);
  await fs.access(root, constants.R_OK | (writable ? constants.W_OK : 0)).catch(() => {
    throw new Error(`Aurral can't ${writable ? "delete files in" : "read"} ${root}`);
  });
  if (found)
    await api.saveOwnSettings(PLUGIN_ID, { folder: root }).then(
      () => log(`Using ${root}, the folder slskd reports, and saved it on the plugin's page`),
      (error) => warn(`Couldn't save ${root} on the plugin's page: ${error.message}`),
    );
  return { root, found };
}

// What a run leaves for the next: whether it paused Aurral's downloads, the
// files it handed to Aurral that Aurral hasn't taken yet, the files Aurral
// turned down, by track, so they aren't tried again, and what's left to clean up.
async function readState(dataFolder) {
  const saved = await fs
    .readFile(path.join(dataFolder, STATE_FILE), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  return {
    pausedByPlugin: saved?.pausedByPlugin === true,
    placed: saved?.placed ?? [],
    rejected: saved?.rejected ?? {},
    // An upgrade's file swap under way, so a run stopped in the middle is undone.
    swap: saved?.swap ?? null,
    // Files Aurral took whose copies in the folder are still to be deleted.
    cleanup: saved?.cleanup ?? [],
  };
}

// Remembers that Aurral turned down `entry`'s file for its track, as the track
// was then. A changed file or track is tried again.
function reject(state, entry, files) {
  const file = files[entry.source];
  (state.rejected[entry.jobId] ??= []).push({
    source: entry.source,
    size: file?.size ?? null,
    mtimeMs: file?.mtimeMs ?? null,
    tier: entry.fromTier ?? null,
  });
}

const wasRejected = (state, job, relative, file) =>
  (state.rejected[job.id] ?? []).some(
    (seen) =>
      seen.source === relative &&
      seen.size === file.size &&
      seen.mtimeMs === file.mtimeMs &&
      seen.tier === (job.qualityTier ?? null),
  );

// Drops what's remembered for tracks that are gone or changed since.
function pruneRejected(state, jobs) {
  for (const id of Object.keys(state.rejected)) {
    // A Library track's 24-bit upgrade Aurral didn't take, which has no job.
    if (id.startsWith("library:")) continue;
    const job = jobs.get(id) ?? jobs.get(Number(id));
    const kept = job
      ? state.rejected[id].filter((seen) => seen.tier === (job.qualityTier ?? null))
      : [];
    if (kept.length) state.rejected[id] = kept;
    else delete state.rejected[id];
  }
}

async function writeState(dataFolder, state) {
  const file = path.join(dataFolder, STATE_FILE);
  await fs.writeFile(`${file}.tmp`, JSON.stringify(state));
  await fs.rename(`${file}.tmp`, file);
}

const isLibraryJob = (job) => job.playlistType === "library" && !job.upgradeForJobId;
const isCutoffUnmet = (job) =>
  job.status === "done" &&
  !job.upgradeForJobId &&
  job.qualityOwned &&
  CUTOFF_UNMET.has(job.qualityState);

// The tracks in Aurral's missing and cutoff-unmet lists that a file in the folder can fill.
function plan(jobs, files, profile, skip, state = null) {
  const taken = new Set();
  const upgrading = new Set(
    jobs
      .filter((job) => job.upgradeForJobId && job.status === "downloading")
      .map((job) => job.upgradeForJobId),
  );
  const picks = [];
  const lookup = lookupOf(files);
  for (const job of jobs) {
    if (skip.has(job.id)) continue;
    const missing = isLibraryJob(job) && (job.status === "failed" || job.status === "pending");
    // Without Aurral's rating of the track's file, no file can be shown to be
    // better: it could even be the same file.
    const upgrade = isCutoffUnmet(job) && Boolean(job.qualityTier) && !upgrading.has(job.id);
    if (!missing && !upgrade) continue;
    const match = candidates(lookup, job, profile, upgrade ? job.qualityTier : null).find(
      ({ relative, file }) =>
        !taken.has(relative) && !(state && wasRejected(state, job, relative, file)),
    );
    if (!match) continue;
    taken.add(match.relative);
    picks.push({
      kind: upgrade ? "upgrade" : "missing",
      job,
      source: match.relative,
      tier: match.file.tier,
    });
  }
  return picks;
}

const describe = (job) => `${job.artistName} - ${job.trackName}`;

async function finalPathOf(api, jobId) {
  const [finalPath] = await api.jobFiles(jobId).catch(() => []);
  return finalPath ? path.resolve(finalPath) : null;
}

// Aurral's jobs with these ids, and any upgrades waiting for them. The full
// list is big on a real Library and costs Aurral a second or more to build,
// so the short failed, waiting, and downloading lists come first, and the
// done list only when one of the ids isn't in them.
async function jobsOf(api, ids) {
  const lists = await Promise.all(["failed", "pending", "downloading"].map((s) => api.jobs(s)));
  const jobs = new Map(lists.flat().map((job) => [job.id, job]));
  if ([...ids].some((id) => !jobs.has(id)))
    for (const job of await api.jobs("done")) jobs.set(job.id, job);
  return jobs;
}

const extensionOf = (file) => path.extname(file).slice(1).toLowerCase();

// Where Aurral keeps the track's file. Aurral's job list leaves paths out but
// says the file's extension, so a done job whose extension matches the file
// the plugin put there is at it, with no call. Otherwise one call asks.
async function fileOf(api, job, entry) {
  if (job?.status !== "done") return null;
  if (job.streamFormat === extensionOf(entry.target) && (await exists(entry.target)))
    return entry.target;
  const finalPath = await finalPathOf(api, job.id);
  return finalPath && (await exists(finalPath)) ? finalPath : null;
}

// Checks each file handed to Aurral: once Aurral uses it, the folder's copies can go. An upgrade
// Aurral didn't take gets the old file back. `jobs` is a job list the caller
// already has, or the short lists are read.
async function confirm(context, { upgradesFinal = false, jobs = null } = {}) {
  const { api, state, dataFolder, root, settings } = context;
  if (!state.placed.length) return;
  const withJobs = state.placed.filter((entry) => entry.kind !== "hires");
  jobs ??= withJobs.length ? await jobsOf(api, withJobs.map((entry) => entry.jobId)) : new Map();
  const files = await indexed(dataFolder, root);
  const keep = [];
  for (const entry of state.placed) {
    if (entry.kind === "hires") {
      if (!(await confirmHires(context, entry, files, upgradesFinal))) keep.push(entry);
      continue;
    }
    const job = jobs.get(entry.jobId);
    const finalPath = await fileOf(api, job, entry);
    // An upgrade counts once Aurral has read the new file and its quality changed.
    const taken =
      finalPath &&
      (entry.kind === "missing" ||
        (finalPath === entry.target && job.qualityTier !== entry.fromTier));
    if (taken) {
      log(`Aurral took ${entry.source} for ${entry.track}`);
      // Aurral used another Library file for the track, so the one the plugin put there goes.
      if (entry.placedFile && finalPath !== entry.target) {
        await fs.rm(entry.target, { force: true });
        log(`Deleted ${entry.target}: Aurral used ${finalPath} for ${entry.track}`);
      }
      if (entry.backup) {
        await dropBackup(entry.backup);
        log(`Deleted the old Library file ${entry.finalPath} for ${entry.track}, replaced by ${path.basename(entry.target)}`);
      }
      if (entry.kind === "upgrade")
        for (const other of jobs.values())
          if (other.upgradeForJobId === entry.jobId && other.status === "pending")
            await api.cancel(other.id).catch(() => {});
      if (settings.clean === true && files[entry.source])
        state.cleanup.push({ source: entry.source, file: files[entry.source], at: Date.now() });
      continue;
    }
    if (entry.kind === "upgrade" && upgradesFinal) {
      await undoReplace(entry);
      reject(state, entry, files);
      warn(`Put back the old file for ${entry.track}: Aurral didn't take ${entry.source}`);
      continue;
    }
    if (
      entry.kind === "missing" &&
      (!job || job.status === "failed" || Date.now() - entry.at > GIVE_UP_MS)
    ) {
      reject(state, entry, files);
      warn(`Aurral didn't take ${entry.source} for ${entry.track}, so its files stay`);
      continue;
    }
    keep.push(entry);
  }
  state.placed = keep;
  await writeState(dataFolder, state);
}

// A 24-bit FLAC put in place of a Library track's 16-bit FLAC counts once
// Aurral rates the track's file 24-bit, read from the album as Aurral has it.
// Answers whether it's settled: taken, or with `final`, put back.
async function confirmHires(context, entry, files, final) {
  const { api, state, settings } = context;
  const album = await albumNow(api.read, entry.albumId).catch(() => null);
  const track = album?.find((each) => each.id === entry.trackId);
  if (track?.tiers.includes("flac-hires")) {
    log(`Aurral took ${entry.source} for ${entry.track}`);
    if (entry.backup) {
      await dropBackup(entry.backup);
      log(`Deleted the old Library file ${entry.finalPath} for ${entry.track}, replaced by ${path.basename(entry.target)}`);
    }
    if (settings.clean === true && files[entry.source])
      state.cleanup.push({ source: entry.source, file: files[entry.source], at: Date.now() });
    return true;
  }
  if (!final) return false;
  await undoReplace(entry);
  reject(state, { ...entry, jobId: `library:${entry.trackId}` }, files);
  warn(`Put back the old file for ${entry.track}: Aurral didn't take ${entry.source}`);
  return true;
}

// The 24-bit FLAC files in the folder for Library tracks whose best file is
// a 16-bit FLAC, one for each track: tagged, on the same album, within 10
// seconds of its length, and not one Aurral turned down for it before.
function hiresPicks({ state }, reasons, files) {
  const busy = new Set(state.placed.map((entry) => entry.trackId).filter(Boolean));
  const picks = new Map();
  for (const [relative, reason] of reasons) {
    if (reason.key !== "better" && reason.key !== "betterUnlisted") continue;
    const file = files[relative];
    if (file.tier !== "flac-hires" || reason.libraryTier !== "flac-standard") continue;
    if (!file.tagged || !file.album || !file.durationMs || !reason.entry.durationMs) continue;
    const id = reason.entry.id;
    const turnedDown = (state.rejected[`library:${id}`] ?? []).some(
      (seen) => seen.source === relative && seen.size === file.size && seen.mtimeMs === file.mtimeMs,
    );
    if (turnedDown || busy.has(id) || picks.has(id)) continue;
    picks.set(id, { relative, file, entry: reason.entry });
  }
  return [...picks.values()];
}

// Puts 24-bit FLAC files from the folder in the Library in place of the
// Library's 16-bit FLAC of the same tracks, as cutoff-unmet upgrades go in:
// the old file waits beside the new one, hidden, until Aurral has read the
// new one, and goes back if Aurral doesn't take it. Downloads are paused
// while files go in and the albums are scanned, unless set not to be.
async function upgradeHires(context, jobList, using, left) {
  const { api, state, settings, root, dataFolder, libraryFolder } = context;
  if (settings.hiresUpgrade !== true) return;
  const reasons = await reasonsFor(context, jobList, using);
  if (!reasons) return;
  const picks = hiresPicks(context, reasons, context.files).slice(0, MAX_HIRES_PER_RUN);
  if (!picks.length) return;
  const track = (pick) => `${pick.entry.artist} - ${pick.entry.title}`;
  if (settings.dryRun === true) {
    for (const pick of picks) say(settings, `Put ${pick.relative} in the Library for 24-bit upgrade track ${track(pick)}`);
    return;
  }
  // A swap waits for Aurral's scan, so it's left for a run with the time.
  if (left() < SCAN_WAIT_MS + 60_000) {
    log(`${plural(picks.length, "24-bit FLAC file")} can replace the Library's 16-bit FLAC; the next run puts them in`);
    return;
  }
  const pause = settings.keepDownloading !== true && !(await api.worker()).paused;
  if (pause) {
    state.pausedByPlugin = true;
    await writeState(dataFolder, state);
    await api.pause(true);
    log("Paused Aurral's downloads");
  }
  try {
    const how = { linked: 0, copied: 0 };
    const changed = [];
    for (const pick of picks) {
      if (left() < SCAN_WAIT_MS + 30_000) break;
      const paths = (await api.read(`/library/tracks/${encodeURIComponent(pick.entry.id)}/files`).catch(() => null))?.paths ?? [];
      const finalPath = paths
        .map((each) => path.resolve(each))
        .find((each) => each.toLowerCase().endsWith(".flac") && inside(libraryFolder, path.relative(libraryFolder, each)));
      const source = inside(root, pick.relative);
      if (!finalPath || !source || !(await exists(finalPath)) || !(await exists(source))) continue;
      if (await sameContent(source, finalPath)) continue;
      try {
        // Saved before the swap, so the next run puts the old file back if this one is stopped.
        state.swap = { finalPath, target: replacementOf(finalPath, source), backup: backupOf(finalPath) };
        await writeState(dataFolder, state);
        const swapped = await replaceFile({ finalPath, source });
        how[swapped.how] += 1;
        state.placed.push({
          kind: "hires",
          trackId: pick.entry.id,
          albumId: pick.entry.albumId,
          track: track(pick),
          source: pick.relative,
          tier: "flac-hires",
          fromTier: "flac-standard",
          finalPath,
          target: swapped.target,
          backup: swapped.backup,
          at: Date.now(),
        });
        log(`Put ${pick.relative} in the Library for 24-bit upgrade track ${track(pick)}`);
        changed.push(pick.entry.albumId);
      } catch (error) {
        warn(`Couldn't use ${pick.relative} for ${track(pick)}: ${error.message}`);
      }
      state.swap = null;
      await writeState(dataFolder, state);
    }
    if (how.linked || how.copied) log(`Hard linked ${how.linked} and copied ${how.copied} files into the Library`);
    if (!changed.length) return;
    const scanWait = Math.max(0, Math.min(SCAN_WAIT_MS, left() - 30_000));
    if (!(await api.scanned(await scanChanged(api, changed), scanWait)))
      warn(`Aurral's Library scan didn't finish in ${Math.round(scanWait / 1000)}s; the next run checks the 24-bit upgrades`);
    for (const wait of UPGRADE_CHECKS_MS) {
      if (left() < wait + 15_000) break;
      await sleep(wait);
      await confirm(context);
      if (!state.placed.some((entry) => entry.kind === "hires")) break;
    }
    if (left() > 15_000) await confirm(context, { upgradesFinal: true });
  } finally {
    if (state.pausedByPlugin) {
      await api.pause(false);
      state.pausedByPlugin = false;
      await writeState(dataFolder, state);
      log("Resumed Aurral's downloads");
    }
  }
}

// An upgrade's swap that a stopped run left halfway: the old file goes back.
async function finishSwap(state, dataFolder) {
  if (!state.swap) return;
  if (await undoReplace(state.swap).catch((error) => warn(`Couldn't put back ${state.swap.finalPath}: ${error.message}`)))
    log(`Put back ${state.swap.finalPath}, which the last run was replacing when Aurral stopped it`);
  state.swap = null;
  await writeState(dataFolder, state);
}

// Deletes the copies in the folder of files Aurral took. A copy that's the
// track of a job Aurral is downloading, or holding for review, may be the file
// Aurral is about to import or that waits for review, so it stays until that
// job is over. Each entry is tried again on later runs for GIVE_UP_MS.
async function tidy(context, jobList = null) {
  const { api, state, settings, dataFolder, root, profile } = context;
  if (settings.clean !== true || !state.cleanup.length) return;
  const busy = jobList
    ? jobList.filter((job) => job.status === "downloading" || job.status === "blocked")
    : (await Promise.all(["downloading", "blocked"].map((status) => api.jobs(status)))).flat();
  const files = await indexed(dataFolder, root);
  const lookup = lookupOf(files);
  const keep = new Set(busy.flatMap((job) => candidates(lookup, job, null).map(({ relative }) => relative)));
  const left = [];
  for (const entry of state.cleanup) {
    const waiting = await clean({
      root,
      dataFolder,
      files: files[entry.source] ? files : { ...files, [entry.source]: entry.file },
      used: entry.source,
      profile,
      keep,
      dryRun: settings.dryRun === true,
      gone: context.gone,
    });
    if (waiting && Date.now() - entry.at < GIVE_UP_MS) left.push(entry);
  }
  if (left.length)
    log(`Left copies of ${left.length} used files in the folder for now: Aurral may still need them`);
  state.cleanup = left;
  await writeState(dataFolder, state);
}

// The files in the folder that are a Library track Aurral already has at the
// same quality or better, so they fill nothing and can go. Only confident
// matches count: tagged, on the same album, within 10 seconds of the track's
// length, and with both qualities known and ranked in the profile. A file that
// is also the track of a job not done yet, like a missing track, one Aurral
// is downloading or holding for review, or one the plugin is using, stays.
function redundantFiles({ profile }, jobList, files, exclude) {
  const lookup = lookupOf(files);
  const ranked = (tier) => Boolean(tier) && profile.order.includes(tier);
  const open = new Set();
  for (const job of jobList)
    if (job.status !== "done" && job.status !== "cancelled")
      for (const { relative } of candidates(lookup, job, null)) open.add(relative);
  const doomed = new Map();
  for (const job of jobList) {
    if (job.status !== "done" || !isLibraryJob(job) || !job.qualityOwned) continue;
    if (!ranked(job.qualityTier) || !job.durationMs) continue;
    for (const { relative, file } of candidates(lookup, job, null)) {
      if (doomed.has(relative) || open.has(relative) || exclude.has(relative)) continue;
      if (!file.tagged || !file.album || !file.durationMs) continue;
      if (!noBetter(profile, file, job.qualityTier, relative)) continue;
      const same = comparableTier(file) === job.qualityTier;
      doomed.set(relative, {
        relative,
        why: `the Library has ${describe(job)} on ${job.albumName} as ${job.qualityTier}, ${same ? "the same quality" : `better than this ${qualityName(file, relative)}`}`,
      });
    }
  }
  return [...doomed.values()];
}

// The files that fill a track, are one Aurral is working on, or that the run
// is using, each with the track, so they're never deleted for the Library
// having them and say why they stay.
function busyFiles({ profile, state }, jobList, files, using) {
  const lookup = lookupOf(files);
  const placed = new Set([...using, ...state.placed.map((entry) => entry.source)]);
  const open = new Map();
  const fills = new Map();
  for (const job of jobList) {
    if (job.status === "done" && !isCutoffUnmet(job)) continue;
    if (job.status === "cancelled") continue;
    const track = describe(job);
    if (isCutoffUnmet(job)) {
      if (!job.qualityTier) continue;
      for (const { relative } of candidates(lookup, job, profile, job.qualityTier))
        if (!fills.has(relative)) fills.set(relative, `cutoff-unmet track ${track} (${job.qualityTier})`);
      continue;
    }
    const missing = isLibraryJob(job) && (job.status === "failed" || job.status === "pending");
    for (const { relative, file } of candidates(lookup, job, null)) {
      if (missing && acceptable(profile, file.tier, null)) {
        if (!fills.has(relative)) fills.set(relative, `missing track ${track}`);
      } else if (!open.has(relative))
        open.set(relative, `${track} (${job.status}${missing ? `; your profile doesn't take ${file.tier || "this quality"}` : ""})`);
    }
  }
  return { placed, open, fills };
}

// Library tracks the folder has at the same quality or better, from the
// plugin's copy of the Library, each checked against the album as Aurral has
// it now: a track since deleted or downgraded keeps its file.
async function ownedInLibrary(context, reasons) {
  const { api, profile, settings, root, libraryFolder } = context;
  const debug = debugOf(settings);
  const overlap = [root, libraryFolder].every(Boolean) &&
    (inside(libraryFolder, path.relative(libraryFolder, root)) || inside(root, path.relative(root, libraryFolder)) || path.resolve(root) === path.resolve(libraryFolder));
  if (overlap) {
    warn(`Not deleting files the Library has in ${root}: it's the Library folder, or inside it, so they may be the Library's own files`);
    return [];
  }
  const byAlbum = new Map();
  for (const [relative, reason] of reasons) {
    if (reason.key !== "owned" && reason.key !== "otherAlbumOwned") continue;
    const list = byAlbum.get(reason.entry.albumId);
    if (list) list.push([relative, reason]);
    else byAlbum.set(reason.entry.albumId, [[relative, reason]]);
  }
  const doomed = [];
  let checked = 0;
  for (const [albumId, list] of byAlbum) {
    if (checked >= MAX_VERIFY_ALBUMS) {
      debug(`Checked ${MAX_VERIFY_ALBUMS} albums; the next run checks the rest before deleting their files`);
      break;
    }
    checked++;
    const now = await albumNow(api.read, albumId).catch((error) => {
      debug(`Couldn't check album ${albumId} in the Library: ${error.message}`);
      return null;
    });
    if (!now) continue;
    for (const [relative, reason] of list) {
      const file = context.files[relative];
      const current = now.find((entry) => entry.id === reason.entry.id);
      const tier = current && bestTier(profile, current.tiers);
      if (!noBetter(profile, file, tier, relative)) {
        debugDone(settings)(`Kept ${relative}: the Library no longer has ${reason.entry.artist} - ${reason.entry.title} at ${reason.tier} or better`);
        continue;
      }
      doomed.push({ relative, why: reason.why });
    }
  }
  return doomed;
}

// What each file stays for, from the plugin's copy of the Library.
async function reasonsFor(context, jobList, using) {
  const { dataFolder, root, settings, profile, libraryCopy } = context;
  if (!libraryCopy) return null;
  // With Dry run on, the files a run without it would have deleted aren't left.
  const files = Object.fromEntries(
    Object.entries(await indexed(dataFolder, root)).filter(([relative]) => !context.gone.has(path.join(root, relative))),
  );
  context.files = files;
  const sets = busyFiles(context, jobList, files, using);
  return explainAll(files, { entries: libraryCopy.entries, pending: libraryCopy.pending, profile, sets, settings, now: Date.now() });
}

// Logs why the files left in the folder stay: the count for each reason, and
// with Debug logging, each file under its reason. Writes the same files'
// paths, by reason, to kept-files.txt in the plugin's data folder.
async function explainLeft(context, jobList, using) {
  const { settings, libraryCopy, dataFolder, root } = context;
  if (!libraryCopy) return;
  const reasons = await reasonsFor(context, jobList, using);
  const file = path.join(dataFolder, KEPT_FILE);
  await fs.writeFile(`${file}.tmp`, keptFiles(reasons, root)).then(() => fs.rename(`${file}.tmp`, file)).catch((error) => warn(`Couldn't write ${file}: ${error.message}`));
  if (!reasons.size) return;
  for (const line of summary(reasons)) say(settings, line);
  if (settings.debugLog !== true) {
    say(settings, `Turn on Debug logging to see each file under its reason in the log. Each file's path, by reason, is also in ${file}`);
    return;
  }
  const debug = debugDone(settings);
  for (const line of details(reasons)) debug(line);
  log(`Debug logging is on: each run logs a line for every file left in slskd's folder, ${counted(reasons.size, "line")} this run, which grows with the folder. Turn it off once you've looked; the paths stay in ${file}`);
}

async function dropOwned(context, jobList, exclude = new Set()) {
  const { settings, state, dataFolder, root } = context;
  if (settings.deleteOwned !== true) return;
  const reasons = await reasonsFor(context, jobList, exclude);
  for (const entry of state.placed) exclude.add(entry.source);
  const files = await indexed(dataFolder, root);
  const fromJobs = redundantFiles(context, jobList, files, exclude);
  const listed = new Set(fromJobs.map(({ relative }) => relative));
  const fromLibrary = reasons
    ? (await ownedInLibrary(context, reasons)).filter(({ relative }) => !listed.has(relative))
    : [];
  const doomed = [...fromJobs, ...fromLibrary];
  if (!doomed.length) return;
  await dropRedundant({ root, dataFolder, doomed, dryRun: settings.dryRun === true, gone: context.gone });
}

async function sweepFolders({ settings, root, gone }, timeLeft) {
  if (settings.clean !== true) return;
  const { removed, complete } = await sweep(root, Math.min(SWEEP_MS, timeLeft - 10_000), {
    dryRun: settings.dryRun === true,
    gone,
  });
  if (removed || !complete)
    say(settings, `Removed ${removed} folders with no audio left in slskd's downloads${complete ? "" : "; the next run looks at the rest"}`);
}

// The Library album of each cutoff-unmet track, so a scan reads only the
// folders that changed. Without one, the track is left out and the whole
// Library is scanned instead.
async function albumsOf(api, picks, jobs) {
  const upgrades = picks
    .filter((pick) => pick.kind === "upgrade")
    .map((pick) => jobs.get(pick.job.id))
    .filter(Boolean);
  const albums = new Map();
  if (!upgrades.length) return albums;
  try {
    const ids = await api.albumIds(upgrades.flatMap((job) => [job.albumMbid, job.releaseMbid]));
    for (const job of upgrades) {
      const id = ids.get(job.albumMbid) ?? ids.get(job.releaseMbid);
      if (id) albums.set(job.id, id);
    }
  } catch (error) {
    warn(`Couldn't look up Library albums, so the whole Library is scanned: ${error.message}`);
  }
  return albums;
}

// Scans the albums that changed, or the whole Library when an album isn't
// known or more than a few changed: one quick whole-Library scan re-reads
// only changed files, and is one scan to follow instead of many.
async function scanChanged(api, albumIds) {
  if (albumIds.includes(null) || new Set(albumIds).size > MAX_ALBUM_SCANS) {
    log("Scanning the Library for the changed files");
    return [await api.scan()];
  }
  const jobs = [];
  for (const albumId of new Set(albumIds)) {
    const jobId = await api.scan({ albumId });
    if (jobId == null) return [await api.scan()];
    jobs.push(jobId);
  }
  const count = new Set(albumIds).size;
  log(`Scanning ${count === 1 ? "1 album" : `${count} albums`} in the Library`);
  return [...new Set(jobs)];
}

// One run: from the schedule over every track, or from a menu over `scope`'s.
// Answers what it did, for the menu's message.
async function run(input, scope) {
  const started = Date.now();
  const calls = usage.calls;
  const steps = [];
  let last = started;
  // Records how long each step took, for the run's summary line.
  const mark = (step) => {
    steps.push(`${step} ${((Date.now() - last) / 1000).toFixed(1)}s`);
    last = Date.now();
  };
  try {
    const menu = scope !== undefined;
    const result = await runSteps(input, scope, mark, {
      waitMs: menu ? MENU_WAIT_MS : 0,
      deadline: started + (menu ? MENU_RUN_MS : SCHEDULED_RUN_MS),
      menu,
    });
    // With Dry run on, the files a run without it would have deleted don't count as left.
    result.files = Object.keys(await indexed(input.dataFolder, result.root)).filter(
      (relative) => !result.gone?.has(path.join(result.root, relative)),
    ).length;
    result.next = await nextRunText(input);
    log(`${remaining(scope, result)} ${result.next}`);
    return result;
  } finally {
    log(
      `Run took ${Math.round((Date.now() - started) / 1000)}s (${steps.join(", ")}) and ${usage.calls - calls} calls to Aurral`,
    );
  }
}

async function runSteps(
  { settings, api: access, dataFolder, libraryFolder },
  scope,
  mark,
  { waitMs = 0, deadline, menu = false },
) {
  const result = {
    matched: 0,
    missing: 0,
    upgrade: 0,
    taken: 0,
    complete: true,
    dryRun: false,
    // What's left: audio files in the folder, and Aurral's tracks still to fill.
    files: 0,
    missingTracks: 0,
    upgradeTracks: 0,
  };
  const api = aurral(access);
  const appSettings = await api.settings();
  const { root } = await folderOf(api, settings, appSettings, { writable: settings.clean === true || settings.deleteOwned === true });
  const state = await readState(dataFolder);
  const profile = profileOf(appSettings);
  // What a run with Dry run on would have deleted, so its later steps see the folder as a run without it would.
  const context = { api, state, settings, dataFolder, root, profile, libraryFolder, gone: new Set() };
  result.gone = context.gone;
  const left = () => deadline - Date.now();
  // The Library's tracks, read once the run's own work is done, for deleting
  // what the Library has and saying why the files left stay.
  const readLibrary = async () => {
    const budget = Math.max(0, Math.min(menu ? LIBRARY_MENU_MS : LIBRARY_MAX_MS, left() - LIBRARY_MARGIN_MS));
    const files = await indexed(dataFolder, root);
    const copy = (context.libraryCopy = await lookUp(api.read, dataFolder, files, budget));
    const { speed, albums } = copy;
    const counted = (n) => n.toLocaleString("en-US");
    const rate = ({ calls, ms }) =>
      `${counted(calls)} ${calls === 1 ? "call" : "calls"} to Aurral in ${(ms / 1000).toFixed(1)}s, ${counted(Math.round(ms / calls))} ms a call`;
    mark(`library: ${albums.done}/${albums.total} albums looked up`);
    if (speed.new.calls && copy.added != null)
      (copy.added ? log : debugOf(settings))(`Checked the Library for tracks with new files: ${counted(copy.added)} found, ${rate(speed.new)}`);
    if (speed.lookups.calls) {
      const left = albums.total - albums.done;
      log(
        `Looked up ${counted(speed.lookups.albums)} ${speed.lookups.albums === 1 ? "album" : "albums"}${speed.lookups.artists ? ` and ${counted(speed.lookups.artists)} ${speed.lookups.artists === 1 ? "artist" : "artists"}` : ""} from slskd's downloads folder in the Library, ${rate(speed.lookups)}. ${left ? `${counted(albums.done)} of the folder's ${counted(albums.total)} albums are looked up; the next runs look up the other ${counted(left)}.` : albums.total === 1 ? "The folder's one album is looked up." : `All ${counted(albums.total)} of the folder's albums are looked up.`}`,
      );
    }
    debugOf(settings)(
      `The plugin's Library lookups cover ${counted(albums.done)} of the ${counted(albums.total)} albums in slskd's downloads folder, with ${counted(copy.entries.length)} Library tracks`,
    );
  };
  result.root = root;

  // A run Aurral stopped halfway may have left downloads paused, or an upgrade's swap undone.
  if (state.pausedByPlugin) {
    await api.pause(false);
    state.pausedByPlugin = false;
    await writeState(dataFolder, state);
    log("Resumed Aurral's downloads, which the last run left paused when Aurral stopped it");
  }
  await finishSwap(state, dataFolder);
  // Aurral builds its job list while the folder is checked. That one list
  // serves the whole run: checking the files earlier runs placed, and the plan.
  const allJobs = api.jobs();
  allJobs.catch(() => {});
  const folder = await refresh(dataFolder, root, Math.min(INDEX_BUDGET_MS, left() - WRAP_UP_MS));
  result.complete = folder.complete;
  mark(
    `folder: ${Object.keys(folder.files).length} files, ${folder.read} read${folder.complete ? "" : ", more next run"}`,
  );
  const jobList = await allJobs;
  const byId = new Map(jobList.map((job) => [job.id, job]));
  if (state.placed.length) await confirm(context, { upgradesFinal: true, jobs: byId });
  pruneRejected(state, byId);
  await tidy(context, jobList);
  mark("earlier files");
  const files = await indexed(dataFolder, root);
  const scoped = jobList.filter((job) => !scope || scope.matches(job));
  // Tracks handed to Aurral, waiting for it to take their files, aren't left to fill.
  const handed = new Set(state.placed.map((entry) => entry.jobId));
  result.waiting = scoped.filter((job) => handed.has(job.id)).length;
  result.missingTracks = scoped.filter(
    (job) =>
      !handed.has(job.id) && isLibraryJob(job) && (job.status === "failed" || job.status === "pending"),
  ).length;
  result.upgradeTracks = scoped.filter((job) => !handed.has(job.id) && isCutoffUnmet(job)).length;
  const picks = plan(
    scoped,
    files,
    profile,
    new Set(state.placed.map((entry) => entry.jobId)),
    state,
  );
  result.matched = picks.length;
  mark("plan");
  const using = new Set(picks.map((pick) => pick.source));
  if (!picks.length) {
    await readLibrary();
    await upgradeHires(context, jobList, using, left);
    await dropOwned(context, jobList, using);
    await sweepFolders(context, left());
    await explainLeft(context, jobList, using);
    return result;
  }
  if (settings.dryRun === true) {
    result.dryRun = true;
    const pause = settings.keepDownloading !== true && !(await api.worker()).paused;
    if (pause) say(settings, "Paused Aurral's downloads");
    for (const pick of picks.slice(0, MAX_PLACED_PER_RUN)) {
      result[pick.kind] += 1;
      say(settings, `Put ${pick.source} in the Library for ${pick.kind} track ${describe(pick.job)}`);
    }
    if (picks.length > MAX_PLACED_PER_RUN) say(settings, `Placed ${MAX_PLACED_PER_RUN} files; the next run places the rest`);
    if (pause) say(settings, "Resumed Aurral's downloads");
    await readLibrary();
    await upgradeHires(context, jobList, using, left);
    await dropOwned(context, jobList, using);
    await sweepFolders(context, left());
    await explainLeft(context, jobList, using);
    // What a run without Dry run would say: the placed tracks wait for Aurral.
    result.left = picks.length - (result.missing + result.upgrade);
    result.missingTracks = Math.max(0, result.missingTracks - result.missing);
    result.upgradeTracks = Math.max(0, result.upgradeTracks - result.upgrade);
    result.waiting += result.missing + result.upgrade;
    return result;
  }
  const mine = new Set();
  const how = { linked: 0, copied: 0 };

  const pause = settings.keepDownloading !== true && !(await api.worker()).paused;
  if (pause) {
    state.pausedByPlugin = true;
    await writeState(dataFolder, state);
    await api.pause(true);
    log("Paused Aurral's downloads");
  }
  try {
    // Now that nothing moves, each track must still be what it was when the plan was made.
    const now = await jobsOf(
      api,
      picks.map((pick) => pick.job.id),
    );
    const albums = await albumsOf(api, picks, now);
    const changed = [];
    for (const pick of picks) {
      if (mine.size >= MAX_PLACED_PER_RUN) {
        log(`Placed ${MAX_PLACED_PER_RUN} files; the next run places the rest`);
        break;
      }
      if (left() < WRAP_UP_MS) {
        log(`Placed ${mine.size} files before the run's time ran out; the next run places the rest`);
        break;
      }
      const job = now.get(pick.job.id);
      const source = inside(root, pick.source);
      const still =
        job &&
        (pick.kind === "missing"
          ? job.status === "failed" || job.status === "pending"
          : isCutoffUnmet(job) && job.qualityTier === pick.job.qualityTier);
      if (!still || !source || !(await exists(source))) continue;
      const entry = {
        jobId: job.id,
        kind: pick.kind,
        track: describe(job),
        source: pick.source,
        tier: pick.tier,
        at: Date.now(),
      };
      try {
        if (pick.kind === "missing") {
          const existing = await existingTrackFile(libraryFolder, job);
          entry.placedFile = !existing;
          if (existing) entry.target = existing;
          else {
            const placed = await placeMissing(libraryFolder, job, source);
            entry.target = placed.target;
            how[placed.how] += 1;
          }
          if (job.status === "failed") await api.retry(job.id);
        } else {
          const finalPath = await finalPathOf(api, job.id);
          if (!finalPath || !inside(libraryFolder, path.relative(libraryFolder, finalPath)))
            continue;
          if (await sameContent(source, finalPath)) {
            reject(state, { ...entry, fromTier: job.qualityTier ?? null }, files);
            await writeState(dataFolder, state);
            continue;
          }
          // Saved before the swap, so the next run puts the old file back if this one is stopped.
          state.swap = { finalPath, target: replacementOf(finalPath, source), backup: backupOf(finalPath) };
          await writeState(dataFolder, state);
          const swapped = await replaceFile({ finalPath, source });
          how[swapped.how] += 1;
          Object.assign(entry, { finalPath, fromTier: job.qualityTier ?? null, target: swapped.target, backup: swapped.backup });
        }
      } catch (error) {
        warn(`Couldn't use ${pick.source} for ${entry.track}: ${error.message}`);
        state.swap = null;
        await writeState(dataFolder, state);
        continue;
      }
      log(`Put ${pick.source} in the Library for ${pick.kind} track ${entry.track}`);
      state.placed.push(entry);
      state.swap = null;
      await writeState(dataFolder, state);
      mine.add(job.id);
      result[pick.kind] += 1;
      if (pick.kind === "upgrade") changed.push(albums.get(job.id) ?? null);
    }
    if (how.linked || how.copied)
      log(`Hard linked ${how.linked} and copied ${how.copied} files into the Library`);
    mark(`placing ${mine.size}`);
    // Aurral reads the new files' quality, and moves an upgraded track to its new file.
    if (state.placed.some((entry) => entry.kind === "upgrade")) {
      const scanWait = Math.max(0, Math.min(SCAN_WAIT_MS, left() - 30_000));
      if (!(await api.scanned(await scanChanged(api, changed), scanWait)))
        warn(`Aurral's Library scan didn't finish in ${Math.round(scanWait / 1000)}s; the next run checks the upgrades`);
      // Aurral moves upgraded tracks to their new files as the scan ends, so
      // a few checks spaced out are enough, each reading Aurral's done list.
      for (const pause of UPGRADE_CHECKS_MS) {
        if (left() < pause + 15_000) break;
        await sleep(pause);
        await confirm(context);
        if (!state.placed.some((entry) => entry.kind === "upgrade")) break;
      }
      if (left() > 15_000) await confirm(context, { upgradesFinal: true });
      mark("upgrade scan");
    }
  } finally {
    if (state.pausedByPlugin) {
      await api.pause(false);
      state.pausedByPlugin = false;
      await writeState(dataFolder, state);
      log("Resumed Aurral's downloads");
    }
  }
  // The retried tracks find their files as Aurral's downloads pick them up
  // again. A scheduled run doesn't wait: the next one checks them with its own
  // job list. A menu run waits a little, to say what Aurral took.
  for (let waited = 0; waited < waitMs && state.placed.length && left() > 15_000; waited += 5000) {
    await sleep(5000);
    await confirm(context);
  }
  if (waitMs) mark("waiting for Aurral");
  await tidy(context);
  await readLibrary();
  await upgradeHires(context, jobList, using, left);
  await dropOwned(context, jobList, using);
  await sweepFolders(context, left());
  await explainLeft(context, jobList, using);
  const waiting = new Set(state.placed.map((entry) => entry.jobId));
  const jobs = mine.size ? await jobsOf(api, mine) : new Map();
  for (const jobId of mine)
    if (!waiting.has(jobId) && jobs.get(jobId)?.status === "done") result.taken += 1;
  result.left = picks.length - mine.size;
  // This run's placed tracks are Aurral's to take now, unless it already has.
  result.missingTracks = Math.max(0, result.missingTracks - result.missing);
  result.upgradeTracks = Math.max(0, result.upgradeTracks - result.upgrade);
  result.waiting += mine.size - result.taken;
  return result;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

const counted = (number, word) => `${number.toLocaleString("en-US")} ${word}${number === 1 ? "" : "s"}`;

// What's left once a run is done: whether any file left in the folder still
// fills one of Aurral's missing or cutoff-unmet tracks.
function remaining(scope, result) {
  const text = remainingText(scope, result);
  return result.dryRun ? `Dry run: ${text}` : text;
}

function remainingText(scope, result) {
  const where = scope ? ` of ${scope.name}` : "";
  const tracks = `${counted(result.missingTracks, "missing track")} and ${counted(result.upgradeTracks, "cutoff-unmet track")}${where}`;
  const files = counted(result.files, "audio file");
  const waiting = result.waiting
    ? ` ${counted(result.waiting, "track")} ${result.waiting === 1 ? "has its file" : "have their files"} and ${result.waiting === 1 ? "waits" : "wait"} for Aurral to take ${result.waiting === 1 ? "it" : "them"}.`
    : "";
  if (result.left > 0)
    return `${counted(result.left, "file")} in slskd's downloads folder still ${result.left === 1 ? "fills a track" : "fill tracks"}: the next run places ${result.left === 1 ? "it" : "them"}.${waiting}`;
  if (!result.missingTracks && !result.upgradeTracks)
    return `Done: Aurral has no missing or cutoff-unmet tracks${where} left without a file.${waiting}`;
  if (!result.complete)
    return `Nothing more in the ${files} read so far in slskd's downloads folder fills Aurral's ${tracks}. The rest are read on the next runs.${waiting}`;
  return `Done: none of the ${files} left in slskd's downloads folder fill Aurral's ${tracks}.${waiting}`;
}

function report(scope, result) {
  const where = scope ? `of ${scope.name}` : "in your Library";
  const reading = result.complete ? "" : " The plugin is still reading slskd's downloads folder, so the next run may find more.";
  if (!result.matched)
    return `Nothing in slskd's downloads folder fills a missing or cutoff-unmet track ${where}.${reading} ${result.next}`;
  const what = [
    result.missing && `${plural(result.missing, "missing track")}`,
    result.upgrade && `${plural(result.upgrade, "cutoff-unmet track")}`,
  ].filter(Boolean).join(" and ");
  // Aurral takes the files of a run without Dry run, which this one didn't place.
  if (result.dryRun) return `Dry run: Put files from slskd's downloads folder in the Library for ${what} ${where}.${reading} ${result.next}`;
  if (!what) return `Files in slskd's downloads folder match ${plural(result.matched, "track")} ${where}, but they changed before the plugin could use them. Try again.`;
  const placed = result.missing + result.upgrade;
  return `Put files from slskd's downloads folder in the Library for ${what} ${where}. Aurral has taken ${result.taken} of ${placed}${result.taken < placed ? "; the plugin checks the rest on its next runs" : ""}.${reading} ${result.next}`;
}

async function testFolder({ settings, api: access, dataFolder }) {
  const started = Date.now();
  intervalOf(settings);
  const api = aurral(access);
  const appSettings = await api.settings();
  const { root, found } = await folderOf(api, settings, appSettings, {
    writable: settings.clean === true || settings.deleteOwned === true,
  });
  const profile = profileOf(appSettings);
  // Aurral builds its job list while the folder is read.
  const jobs = api.jobs();
  const left = TEST_ANSWER_MS - 5000 - (Date.now() - started);
  const { files, complete } = await refresh(dataFolder, root, left - 3000, left);
  const picks = plan(await jobs, files, profile, new Set());
  const count = (kind) => picks.filter((pick) => pick.kind === kind).length;
  const folder = `Found ${Object.keys(files).length} audio files in ${root}${found ? " (the folder slskd reports, now saved above)" : ""}${complete ? "" : " so far; the plugin reads the rest in its runs"}.`;
  const fills = `They fill ${count("missing")} missing and ${count("upgrade")} cutoff-unmet tracks`;
  const how =
    `Once on, the plugin fills them every ${intervalOf(settings)} minutes, or now with Fill Library from slskd downloads in any Library album's menu.`;
  // Aurral shows at most 500 characters, so the album names go first when it's long.
  const named = `${folder} ${fills}${picks.length ? ` of ${albumsNamed(picks)}` : ""}. ${how}`;
  return { message: fit(named.length <= 500 ? named : `${folder} ${fills}. ${how}`) };
}

// Aurral turns down a message longer than 500 characters.
const fit = (text) => (text.length <= 500 ? text : `${text.slice(0, 499)}…`);


// Runs one at a time. A scheduled run skips while another run is going; a
// menu run waits for it, since a menu run has 30 minutes.
let current = null;
async function exclusive(task) {
  while (current) await current.catch(() => {});
  current = task();
  try {
    return await current;
  } finally {
    current = null;
  }
}

// A run from a menu: over the album, artist, or tracks it was chosen on, or
// with `all`, over every track, as the schedule does.
const fromMenu =
  (target, { all = false } = {}) =>
  async (input) => {
    const scope = all ? null : scopeOf(target, input);
    const message = fit(report(scope, await exclusive(() => run(input, scope))));
    log(message);
    return { message };
  };

// The albums that the planned files fill, for Test's message.
function albumsNamed(picks) {
  const names = [
    ...new Set(picks.map(({ job }) => `${job.artistName} - ${job.albumName || job.trackName}`)),
  ];
  const shown = names.slice(0, 5).join("; ");
  return names.length > 5 ? `${shown}; and ${names.length - 5} more` : shown;
}

export default {
  // Aurral gives Test 30 seconds and turns the plugin off after it runs out
  // twice, so Test answers within TEST_ANSWER_MS whatever the folder's size.
  // Reading the folder carries on in later Tests and runs.
  async test(input) {
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            message:
              "Still reading slskd's downloads folder, which is big. That carries on in the background and in the plugin's runs. Select Test again in a minute to see what it found.",
          }),
        TEST_ANSWER_MS,
      );
    });
    try {
      return await Promise.race([testFolder(input), late]);
    } finally {
      clearTimeout(timer);
    }
  },

  async scheduled(input) {
    if (current || !(await due(input))) return;
    await exclusive(() => run(input));
  },

  actions: {
    "fill-album": fromMenu("album"),
    "fill-artist": fromMenu("artist"),
    "fill-tracks": fromMenu("track"),
    "fill-all-album": fromMenu("album", { all: true }),
  },
};
