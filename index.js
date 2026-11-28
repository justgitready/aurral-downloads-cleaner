import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { aurral } from "./lib/aurral.js";
import { clean } from "./lib/clean.js";
import { findSlskdFolder } from "./lib/folder.js";
import { candidates, profileOf } from "./lib/match.js";
import {
  dropBackup,
  existingTrackFile,
  placeMissing,
  replaceFile,
  undoReplace,
} from "./lib/place.js";
import { files as indexed, inside, refresh } from "./lib/scan.js";
import { scopeOf } from "./lib/scope.js";

const PLUGIN_ID = "downloads-cleaner";
const STATE_FILE = "state.json";
// A run has 10 minutes. Reading tags gets part of it, and a big folder carries on next run.
const INDEX_BUDGET_MS = 150_000;
const SCAN_WAIT_MS = 2 * 60_000;
const POLL_MS = 2000;
const CONFIRM_WAIT_MS = 90_000;
// A missing track Aurral hasn't taken by then was turned down, so its files stay.
const GIVE_UP_MS = 2 * 86_400_000;
const CUTOFF_UNMET = new Set(["upgrade", "below-floor"]);

const exists = (file) =>
  fs.stat(file).then(
    (stat) => stat.isFile(),
    () => false,
  );
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      () => console.log(`Using ${root}, the folder slskd reports, and saved it on the plugin's page`),
      (error) => console.warn(`Couldn't save ${root} on the plugin's page: ${error.message}`),
    );
  return { root, found };
}

// What a run leaves for the next: whether it paused Aurral's downloads, and the files it handed
// to Aurral that Aurral hasn't taken yet.
async function readState(dataFolder) {
  const saved = await fs
    .readFile(path.join(dataFolder, STATE_FILE), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  return { pausedByPlugin: saved?.pausedByPlugin === true, placed: saved?.placed ?? [] };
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
function plan(jobs, files, profile, skip) {
  const taken = new Set();
  const upgrading = new Set(
    jobs
      .filter((job) => job.upgradeForJobId && job.status === "downloading")
      .map((job) => job.upgradeForJobId),
  );
  const picks = [];
  for (const job of jobs) {
    if (skip.has(job.id)) continue;
    const missing = isLibraryJob(job) && (job.status === "failed" || job.status === "pending");
    const upgrade = isCutoffUnmet(job) && !upgrading.has(job.id);
    if (!missing && !upgrade) continue;
    const match = candidates(files, job, profile, upgrade ? job.qualityTier : null).find(
      ({ relative }) => !taken.has(relative),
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

// Checks each file handed to Aurral: once Aurral uses it, the folder's copies can go. An upgrade
// Aurral didn't take gets the old file back.
async function confirm(context, { upgradesFinal = false } = {}) {
  const { api, state, settings, dataFolder, root, profile } = context;
  const jobs = new Map((await api.jobs()).map((job) => [job.id, job]));
  const files = await indexed(dataFolder, root);
  const keep = [];
  for (const entry of state.placed) {
    const job = jobs.get(entry.jobId);
    const finalPath = job?.status === "done" ? await finalPathOf(api, entry.jobId) : null;
    // An upgrade counts once Aurral has read the new file and its quality changed.
    const taken =
      finalPath &&
      (await exists(finalPath)) &&
      (entry.kind === "missing" ||
        (finalPath === entry.target && job.qualityTier !== entry.fromTier));
    if (taken) {
      console.log(`Aurral took ${entry.source} for ${entry.track}`);
      // Aurral used another Library file for the track, so the one the plugin put there goes.
      if (entry.placedFile && finalPath !== entry.target)
        await fs.rm(entry.target, { force: true });
      if (entry.backup) await dropBackup(entry.backup);
      if (entry.kind === "upgrade")
        for (const other of jobs.values())
          if (other.upgradeForJobId === entry.jobId && other.status === "pending")
            await api.cancel(other.id).catch(() => {});
      if (settings.clean === true && files[entry.source])
        await clean({
          root,
          dataFolder,
          files,
          used: entry.source,
          profile,
          dryRun: settings.dryRun === true,
        });
      continue;
    }
    if (entry.kind === "upgrade" && upgradesFinal) {
      await undoReplace(entry);
      console.warn(`Put back the old file for ${entry.track}: Aurral didn't take ${entry.source}`);
      continue;
    }
    if (
      entry.kind === "missing" &&
      (!job || job.status === "failed" || Date.now() - entry.at > GIVE_UP_MS)
    ) {
      console.warn(`Aurral didn't take ${entry.source} for ${entry.track}, so its files stay`);
      continue;
    }
    keep.push(entry);
  }
  state.placed = keep;
  await writeState(dataFolder, state);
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
    console.warn(`Couldn't look up Library albums, so the whole Library is scanned: ${error.message}`);
  }
  return albums;
}

// Scans the albums that changed, or the whole Library when an album isn't known.
async function scanChanged(api, albumIds) {
  if (albumIds.includes(null)) return [await api.scan()];
  const jobs = [];
  for (const albumId of new Set(albumIds)) {
    const jobId = await api.scan({ albumId });
    if (jobId == null) return [await api.scan()];
    jobs.push(jobId);
  }
  const count = new Set(albumIds).size;
  console.log(`Scanning ${count === 1 ? "1 album" : `${count} albums`} in the Library`);
  return [...new Set(jobs)];
}

// One run: from the schedule over every track, or from a menu over `scope`'s.
// Answers what it did, for the menu's message.
async function run({ settings, api: access, dataFolder, libraryFolder }, scope = null) {
  const result = { matched: 0, missing: 0, upgrade: 0, taken: 0, complete: true, dryRun: false };
  const api = aurral(access);
  const appSettings = await api.settings();
  const { root } = await folderOf(api, settings, appSettings, { writable: settings.clean === true });
  const state = await readState(dataFolder);
  const profile = profileOf(appSettings);
  const context = { api, state, settings, dataFolder, root, profile };

  // A run that stopped halfway may have left downloads paused.
  if (state.pausedByPlugin) {
    await api.pause(false);
    state.pausedByPlugin = false;
    await writeState(dataFolder, state);
  }
  if (state.placed.length) await confirm(context, { upgradesFinal: true });

  result.complete = (await refresh(dataFolder, root, INDEX_BUDGET_MS)).complete;
  const files = await indexed(dataFolder, root);
  const picks = plan(
    (await api.jobs()).filter((job) => !scope || scope.matches(job)),
    files,
    profile,
    new Set(state.placed.map((entry) => entry.jobId)),
  );
  result.matched = picks.length;
  if (!picks.length) return result;
  if (settings.dryRun === true) {
    result.dryRun = true;
    for (const pick of picks) {
      result[pick.kind] += 1;
      console.log(`Dry run: would use ${pick.source} for ${pick.kind} track ${describe(pick.job)}`);
    }
    return result;
  }
  const mine = new Set();

  const pause = settings.keepDownloading !== true && !(await api.worker()).paused;
  if (pause) {
    state.pausedByPlugin = true;
    await writeState(dataFolder, state);
    await api.pause(true);
    console.log("Paused Aurral's downloads");
  }
  try {
    // Now that nothing moves, each track must still be what it was when the plan was made.
    const now = new Map((await api.jobs()).map((job) => [job.id, job]));
    const albums = await albumsOf(api, picks, now);
    const changed = [];
    for (const pick of picks) {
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
          entry.target = existing ?? (await placeMissing(libraryFolder, job, source));
          if (job.status === "failed") await api.retry(job.id);
        } else {
          const finalPath = await finalPathOf(api, job.id);
          if (!finalPath || !inside(libraryFolder, path.relative(libraryFolder, finalPath)))
            continue;
          Object.assign(
            entry,
            { finalPath, fromTier: job.qualityTier ?? null },
            await replaceFile({ dataFolder, jobId: job.id, finalPath, source }),
          );
        }
      } catch (error) {
        console.warn(`Couldn't use ${pick.source} for ${entry.track}: ${error.message}`);
        continue;
      }
      console.log(`Put ${pick.source} in the Library for ${pick.kind} track ${entry.track}`);
      state.placed.push(entry);
      await writeState(dataFolder, state);
      mine.add(job.id);
      result[pick.kind] += 1;
      if (pick.kind === "upgrade") changed.push(albums.get(job.id) ?? null);
    }
    // Aurral reads the new files' quality, and moves an upgraded track to its new file.
    if (state.placed.some((entry) => entry.kind === "upgrade")) {
      if (!(await api.scanned(await scanChanged(api, changed), SCAN_WAIT_MS)))
        console.warn("Aurral's Library scan didn't finish in 2 minutes");
      await confirm(context);
      for (
        let waited = 0;
        waited < CONFIRM_WAIT_MS && state.placed.some((entry) => entry.kind === "upgrade");
        waited += POLL_MS
      ) {
        await sleep(POLL_MS);
        await confirm(context);
      }
      await confirm(context, { upgradesFinal: true });
    }
  } finally {
    if (state.pausedByPlugin) {
      await api.pause(false);
      state.pausedByPlugin = false;
      await writeState(dataFolder, state);
      console.log("Resumed Aurral's downloads");
    }
  }
  // The retried tracks find their files as Aurral's downloads pick them up again.
  for (let waited = 0; waited < CONFIRM_WAIT_MS && state.placed.length; waited += 5000) {
    await sleep(5000);
    await confirm(context);
  }
  const waiting = new Set(state.placed.map((entry) => entry.jobId));
  const jobs = new Map((await api.jobs()).map((job) => [job.id, job]));
  for (const jobId of mine)
    if (!waiting.has(jobId) && jobs.get(jobId)?.status === "done") result.taken += 1;
  return result;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function report(scope, result) {
  const where = scope ? `of ${scope.name}` : "in your Library";
  const reading = result.complete ? "" : " The plugin is still reading slskd's downloads folder, so the next run may find more.";
  if (!result.matched)
    return `Nothing in slskd's downloads folder fills a missing or cutoff-unmet track ${where}.${reading}`;
  const what = [
    result.missing && `${plural(result.missing, "missing track")}`,
    result.upgrade && `${plural(result.upgrade, "cutoff-unmet track")}`,
  ].filter(Boolean).join(" and ");
  if (result.dryRun) return `Dry run: files in slskd's downloads folder would fill ${what} ${where}. See the plugin's log for which.${reading}`;
  if (!what) return `Files in slskd's downloads folder match ${plural(result.matched, "track")} ${where}, but they changed before the plugin could use them. Try again.`;
  const placed = result.missing + result.upgrade;
  return `Put files from slskd's downloads folder in the Library for ${what} ${where}. Aurral has taken ${result.taken} of ${placed}${result.taken < placed ? "; the plugin checks the rest on its next runs" : ""}.${reading}`;
}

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
    const message = report(scope, await exclusive(() => run(input, scope)));
    console.log(message);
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
  async test({ settings, api: access, dataFolder }) {
    const api = aurral(access);
    const appSettings = await api.settings();
    const { root, found } = await folderOf(api, settings, appSettings, {
      writable: settings.clean === true,
    });
    const profile = profileOf(appSettings);
    const { files, complete } = await refresh(dataFolder, root, 15_000);
    const picks = plan(await api.jobs(), files, profile, new Set());
    const count = (kind) => picks.filter((pick) => pick.kind === kind).length;
    return {
      message: `Found ${Object.keys(files).length} audio files in ${root}${found ? ", the folder slskd reports, now saved above" : ""}${complete ? "" : " so far"}. They fill ${count("missing")} missing and ${count("upgrade")} cutoff-unmet tracks${picks.length ? ` of ${albumsNamed(picks)}` : ""}. Once the plugin is on, it fills them every hour. To fill them now, choose Fill all from slskd downloads in any Library album or artist menu, or Fill from slskd downloads for just that album, artist, or track.`,
    };
  },

  async scheduled(input) {
    if (current) return;
    await exclusive(() => run(input));
  },

  actions: {
    "fill-album": fromMenu("album"),
    "fill-artist": fromMenu("artist"),
    "fill-tracks": fromMenu("track"),
    "fill-all-album": fromMenu("album", { all: true }),
    "fill-all-artist": fromMenu("artist", { all: true }),
  },
};
