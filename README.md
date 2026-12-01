# Downloads Cleaner

An [Aurral](https://github.com/lklynet/aurral) plugin that fills missing and cutoff-unmet tracks from the files already in slskd's downloads folder, and cleans the folder up once Aurral has them.

slskd keeps every finished download, including ones Aurral never filed because of a crash, a folder it couldn't create, or a file it turned down. Asking for a track again downloads it again, often from the same people, and slskd saves each new copy under a numbered name:

```
01 - Artist - Song.flac
01 - Artist - Song_639012345678901234.flac
01 - Artist - Song_639012345678909999.flac
```

The plugin downloads nothing. It matches the files in the folder against Aurral's missing and cutoff-unmet tracks, and hands Aurral the ones it can use.

## How it looks

These screenshots come from a demo Aurral with made-up artists. The Library has *Glass Harbor* as 128 kbps MP3s, and *Northern Lights* with one of its four tracks. slskd's folder has better copies from earlier downloads, some of them twice.

Aurral's own lists show what's missing and what's below the quality cutoff:

![Aurral's Missing list: three tracks of Northern Lights](docs/screenshots/missing-before.jpg)

![Aurral's Cutoff unmet list: four MP3 128 tracks of Glass Harbor](docs/screenshots/cutoff-before.jpg)

On the plugin's page, **Test** finds slskd's folder by itself and says what the files there can fill:

![The plugin's settings after Test: the folder filled in as /downloads, and "They fill 3 missing and 4 cutoff-unmet tracks of Mira Vale - Glass Harbor; The Lantern Society - Northern Lights"](docs/screenshots/test.jpg)

It runs every hour. To run it now, open any album's menu:

![An album's menu with Fill Library from slskd downloads and Fill album from slskd downloads](docs/screenshots/album-menu.jpg)

When it's done, Aurral says what it filled, and the album has all its tracks:

![The finished message over Northern Lights, now with 4 tracks](docs/screenshots/filled.jpg)

Both lists are empty, and nothing was downloaded again:

![Aurral's Missing list, empty](docs/screenshots/missing-after.jpg)

![Aurral's Cutoff unmet list, empty](docs/screenshots/cutoff-after.jpg)

Aurral's log shows each step, under `plugin:downloads-cleaner`:

```
Paused Aurral's downloads
Put quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/01 - Low Tide.flac in the Library for upgrade track Mira Vale - Low Tide
Put vinylghost/The Lantern Society - Northern Lights/02 - Aurora Road.flac in the Library for missing track The Lantern Society - Aurora Road
...
Hard linked 7 and copied 0 files into the Library
Aurral took quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats_639012345678909871.flac for Mira Vale - Paper Boats
Deleted the old Library file /music/Mira Vale/Glass Harbor/02 - Paper Boats.mp3 for Mira Vale - Paper Boats, replaced by 02 - Paper Boats.flac
...
Resumed Aurral's downloads
Deleted quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats.flac (250 KB)
Deleted quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats_639012345678901234.flac (250 KB)
Deleted quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats_639012345678909871.flac (250 KB)
...
Removed quietlistener/Mira Vale - Glass Harbor (2023) [FLAC], with cover.jpg
Freed 750 KB from 3 files in slskd's downloads
Run took 64s (folder: 12 files, 0 read 0.0s, earlier files 0.0s, plan 0.0s, placing 7 0.4s, upgrade scan 3.1s, waiting for Aurral 60.5s) and 66 calls to Aurral
```

## Install

Needs an Aurral with plugins, currently nightly.

1. In **Settings > Plugins**, paste `https://github.com/justgitready/aurral-downloads-cleaner` under **Install from a link**.
2. Open **Downloads Cleaner**. Leave **slskd downloads folder (found automatically)** empty: the plugin asks slskd where it saves finished downloads, the way Aurral does, and turns that into a path Aurral sees with your slskd mappings in **Settings > Downloads > Remote path mappings**. It fills the field in on **Test** or its first run, and you can change it there. Empty the field to have it look again. Aurral needs to read the folder, and to write to it for **Delete used files and duplicates**.
   - If Test can't find the folder, or you want another one, enter it as Aurral sees it. In Docker, that's the path inside Aurral's container, like `/downloads/slskd`.
   - slskd only reports its folder to an API key with the administrator role, the same as Aurral's own storage check needs.
   - Mappings set with Aurral's `PATH_MAPPINGS` environment variable aren't visible to the plugin. Add them in **Remote path mappings**, or enter the folder.
3. Leave **API access** on. The plugin reads Aurral's missing and cutoff-unmet tracks, pauses downloads, and starts Library scans through Aurral's API.
4. Select **Test**. It fills in the folder if the field is empty, and shows the folder it uses, how many audio files are in it, and which albums' tracks they can fill.
5. Turn the plugin on. It then runs every hour, or as often as **Run every (minutes)** says, and whenever you start it from a menu. See [Run it now](#run-it-now).

## Use

The plugin runs every hour once it's on. To change that, enter a multiple of 15 from 15 to 1440 in **Run every (minutes)**, like 15, 30, or 120. Empty means 60. Aurral's plugin settings have no dropdown, so it's a number field. Any other number turns scheduled runs off and shows why on the plugin's page and in **Test**, until you fix it. Menu runs still work. Aurral's page shows the plugin's schedule as every 15 minutes: that's how often Aurral asks, and the plugin skips the times that aren't due.

A scheduled run ends within 8 minutes, before Aurral's 10-minute limit, and a menu run within 25 of its 30. What a run doesn't get to waits for the next one, so runs never overlap.

You can also start it yourself.

### Run it now

Admins get four items in Library menus:

| Item | Menu | Fills |
|---|---|---|
| **Fill Library from slskd downloads** | Any album | Every missing and cutoff-unmet track, as the scheduled run does, without waiting for it. Which album you open it from doesn't matter: Aurral has no other menu for plugins to use. |
| **Fill album from slskd downloads** | An album | That album's tracks |
| **Fill artist from slskd downloads** | An artist | That artist's tracks |
| **Fill tracks from slskd downloads** | A track, or several selected | Those tracks |

All of them search the whole slskd downloads folder, wherever slskd saved the files. They run in the background, and Aurral shows what they did when they finish, like "Put files from slskd's downloads folder in the Library for 2 missing tracks of Artist A - Album X." **Test** names the albums the folder can fill, so you know where it's worth running. A run started while another is going waits for it.

### What a run does

The plugin reads each file's tags once, about 700 files a second, and keeps what it learns in its data folder. After that, a run only reads new or changed files: checking 30,000 files takes a few seconds. A run that finds nothing to fill makes two calls to Aurral's API.

Each run, it:

1. Matches the folder's files to Aurral's tracks by title and artist, or MusicBrainz recording, on the same album and within 10 seconds of the track's length. Files without tags are matched by their names, like `Artist - Album (2020)/01 - Song.flac`. A live recording never fills a studio album's track, or the other way round: a file counts as live when its album tag, or its folder's name, says Live, Alive, Unplugged, In Concert, Concert, On Stage, or Bootleg, like `(2007) Greatest Hits Live`, even with no album tag.
   - **Missing**: Library tracks that failed to download or are still waiting.
   - **Cutoff unmet**: Library tracks below your quality profile's cutoff, matched only to files your profile ranks higher than the track's current file. A track whose current quality Aurral couldn't read is left alone, since no file can be shown to be better.
2. Pauses Aurral's downloads, so nothing changes while it works, and checks that each track is still missing or cutoff-unmet.
3. Puts each file in the Library:
   - A missing track's file goes where Aurral looks for the track before it downloads, `Artist/Album/02 - Song.flac`, with its `.lrc` lyrics if slskd has them beside it. The plugin then retries the track, and Aurral uses the file instead of downloading it.
   - A cutoff-unmet track's file replaces the old one under the same name, with its own extension. The old file waits beside it, hidden, until Aurral has read the new one.

   Files go in as hard links: instant, with no extra disk space, and the file stays in slskd's folder until cleanup deletes it there. That needs slskd's folder and the Library on one filesystem, as Aurral sees them. In Docker, separate mounts like `/downloads` and `/music` count as two filesystems even on one disk, so mount one shared folder holding both instead. Otherwise the plugin copies, and logs that once.
4. Has Aurral rescan only the album folders it changed, so Aurral reads the new files without walking the whole Library. More than five albums, or an album Aurral can't find by its MusicBrainz ID, get one whole-Library scan instead, which still re-reads only changed files. When Aurral doesn't see an upgrade as better, the plugin puts the old file back, and doesn't offer that file for that track again.
5. Resumes downloads, unless they were paused before it started. They're paused only while files go in and the upgrade scan runs.

Each run ends with a line in the log saying what's left and when the next scheduled run is, like `Done: none of the 3,412 audio files left in slskd's downloads folder fill Aurral's 120 missing tracks and 40 cutoff-unmet tracks. The next scheduled run is at about 10:42.` Tracks the plugin has handed to Aurral are counted as waiting for Aurral, not as missing. A run that ran out of time says how many files still fill tracks, and a run still reading a big folder says so. A menu run's message ends with the next scheduled run too.

Aurral takes the missing tracks' files as its downloads pick the retried tracks up again. The next run sees which it took, from the job list it reads anyway, and cleans up then. A menu run waits up to a minute, to say what Aurral took.

Each file placed costs about one call to Aurral's API, to retry its track. The plugin keeps to 1,500 calls in any 15 minutes, under a third of what Aurral allows, and places at most 1,000 files a run.

If Aurral stops a run halfway, the next one resumes downloads first and puts back an old file it was replacing, and logs both. Turn on **Don't pause downloads** to leave them running.

The plugin only fills tracks in your Library, not flow tracks.

### Delete used files and duplicates

Off at first. Turn it on to delete files once Aurral has taken a track from the folder, which the plugin checks in Aurral's own list. It then deletes:

- the file Aurral used
- slskd's numbered copies of it in the same folder
- the same track on the same album from other downloads, unless your profile ranks it higher

A file stays, for later runs to delete, while it's the track of a job Aurral is downloading or holding for review, since Aurral may be about to import it. So does a file that changed in the last 30 minutes. Nothing is deleted while Aurral hasn't taken a file, or after it turns one down. The plugin only sees the Library's jobs and the playlists its API key can open, so it can't protect a file another user's private playlist is downloading.

Each run also removes folders anywhere in slskd's folder that have no audio left, only covers, playlists, `.cue` sheets, rip logs, lyrics, and text files, like the ones Aurral's own imports leave behind. It deletes those files one by one, then the folder, only if nothing else has arrived in it. A folder with anything else, like a PDF booklet or a file changed in the last 30 minutes, stays.

### Delete files the Library already has

Off at first. Turn it on to delete files in slskd's folder for Library tracks Aurral already has at the same quality or better, like an MP3 of a track the Library has as FLAC, or another copy of the same FLAC. These fill nothing, and they're most of what stays in the folder once the plugin has done its work.

This covers the whole Library, not only the tracks Aurral downloaded: music you had before Aurral, or added to the Library folder yourself, counts too. The plugin doesn't read the whole Library. It looks up each album in slskd's folder with Aurral's search, by its artist and title, about one call an album, and keeps the answers in its data folder. A Library of 20,000 artists costs no more than one of 200: only the folder's size counts. For an album the Library doesn't have, it looks up the artist too, to tell an artist the Library has from one it doesn't. Each album is looked up again after 30 days, and each run asks Aurral for the tracks with files added since it last looked, usually one call, so new music and upgrades count from the next run.

A scheduled run looks albums up once its own work is done, in the time it has left, up to 5 minutes, and the next runs carry on. A menu run spends at most 30 seconds on it. Until an album is looked up, its files stay, as "not looked up in the Library yet". Each run logs how fast Aurral answered, like `Looked up 300 albums and 40 artists from slskd's downloads folder in the Library, 341 calls to Aurral in 290.4s, 852 ms a call. 300 of the folder's 1,982 albums are looked up; the next runs look up the other 1,682.`

Just before deleting, it asks Aurral for the album again, so a file stays if the Library's copy has since gone or got worse. It doesn't delete anything this way when slskd's folder is the Library folder, or inside it. Each one is logged with the reason, like `Deleted usertwo/Album X/01 Song One.mp3 (483 KB): the Library has Artist A - Song One on Album X as flac-standard, better than this mp3-320.`.

Only confident matches are deleted: the file is tagged with the same title and artist, or MusicBrainz recording, on the same album, within 10 seconds of the track's length. Aurral has the Library's file, and both qualities are known and in your profile. The same album means the same title, ignoring punctuation, case, and anything in brackets, or the same MusicBrainz release. An album tag that's cut off, like `Amazing Day - The Very Best` for `Amazing Day: The Very Best of Bill Sims`, counts when it's at least 15 characters and most of the title, and the file's folder name, its track and disc number, or most of the other files in its folder confirm the album.

slskd searches for songs, not albums, so a download is often the Library's song from a compilation, a deluxe edition, or another release. Such a file is deleted too when it's tagged with the same artist and title as the Library's track on the other album, within 10 seconds of its length, and the Library's copy is the same quality or better. Titles may differ by brackets, like `(Remastered 2011)`, but not by ones naming another version, like `(Live)`, `(Remix)`, `(Acoustic)`, or `(Radio Edit)`. A live album's track never counts as a studio album's, or the other way round, even with the same title and length: an album whose title says Live, Alive, Unplugged, In Concert, Concert, On Stage, or Bootleg is taken as live, on either side. Two live albums are different concerts, so they don't count either. A studio album with such a word in its title, like `Long Live Rock`, keeps its files. A file stays if:

- it's better than the Library's file
- it's also the track of a job that isn't done yet, like a missing track, one Aurral is downloading or holding for review, or one the plugin is using
- it changed in the last 30 minutes
- it's untagged, or for music that isn't in your Library

Folders left with no audio go, as with **Delete used files and duplicates**. Turn on **Dry run** first: the log lists what a run would delete, with the reasons.

### Replace 16-bit FLAC with 24-bit FLAC

Off at first. Aurral only upgrades tracks below your quality cutoff, and a 16-bit FLAC meets the default one, so a 24-bit FLAC of it in slskd's folder fills nothing. Turn this on to put it in the Library anyway, in place of the 16-bit file, for any Library track, including music from before Aurral.

It takes the same confident matches as **Delete files the Library already has**: tagged, on the same album, within 10 seconds of the track's length, and a real 24-bit FLAC, not ALAC. It goes in like a cutoff-unmet upgrade: under the old file's name, with the old file waiting beside it, hidden, while Aurral rescans that album. Once Aurral rates the track 24-bit, the old file is deleted:

```
Put u1/Artist E - Album H/01 - Song H.flac in the Library for 24-bit upgrade track Artist E - Song H
Scanning 1 album in the Library
Aurral took u1/Artist E - Album H/01 - Song H.flac for Artist E - Song H
Deleted the old Library file /music/Artist E/Album H/01 - Song H.flac for Artist E - Song H, replaced by 01 - Song H.flac
```

If Aurral doesn't take it, the old file goes back, and that file isn't tried for the track again. A run puts in up to 100, once its other work is done and while it has time to wait for the scan. Downloads are paused meanwhile, unless **Don't pause downloads** is on.

### Why files stay

Each run ends by counting the files left in slskd's folder, one line for each reason they stay, most first, like:

```
Kept 3,412 audio files in slskd's downloads folder:
1,870 files: Not in the Library.
640 files: The Library has the song as good or better on another album, and Delete files the Library already has is off.
512 files: The Library has them as good or better, and Delete files the Library already has is off.
...
```

#### The files for each reason

Each run also writes the full path of every file left, grouped by reason, to `kept-files.txt` in the plugin's data folder: `plugin-data/downloads-cleaner/` in Aurral's data folder. Each reason starts with `## `, its tag, and its count, followed by its files' paths, one a line, and an empty line before the next reason:

```
# Audio files left in slskd's downloads folder, by why they stay, from the run at 2026-12-01T10:00:00.000Z.
# Each reason starts with "## <tag>: <reason> (<count>)", followed by the full paths of its files, one a line.

## other-album: The Library has the song on another album, but not as good, not the same length or version, or one of them is live (360 files)
/downloads/slskd/user/Journey - Greatest Hits/07 - Open Arms.flac
...

## artist-only: The artist is in the Library, but the song isn't (246 files)
...
```

To pick out one reason's files, like the ones not in the Library:

```sh
awk '/^## /{on = ($2 == "not-in-library:")} on && /^\//' kept-files.txt
```

The paths are as Aurral sees them, like `/downloads/slskd/…` inside its container. A script on another machine has to swap the start of each path for where that folder is there.

The tags are: `recent`, `placed`, `downloading`, `fills`, `pending`, `owned`, `owned-off`, `owned-unsure`, `better`, `better-unlisted`, `library-unrated`, `unranked`, `other-album-owned`, `other-album-off`, `other-album`, `album-cut`, `length`, `artist-only`, `untagged`, and `not-in-library`. They don't change between versions, even when the wording does.

#### Debug logging

Turn on **Debug logging** to see the same groups in Aurral's log: each reason's header, then a line for each of its files, by its path in slskd's folder, saying why it stays, like:

```
Debug: The Library has the song on another album, but not as good, not the same length or version, or one of them is live (360 files), tagged other-album in kept-files.txt:
Debug: u2/Artist C - Live at Wembley/01 - Song A.mp3: The Library has Artist C - Song A on Album Z, not on Live at Wembley, and this file is from a live album.
```

For scripts, use `kept-files.txt`, which has the full paths.

Don't leave Debug logging on. It writes a line for every file left in slskd's folder on every run, so with a big folder and hourly runs, Aurral's log grows fast. While it's on, each run says so. `kept-files.txt` has the paths without it.

The reasons:

| Reason | What to do |
|---|---|
| Changed in the last 30 minutes, handed to Aurral, or the track of a download Aurral hasn't finished | Nothing: a later run looks again. |
| Not looked up in the Library yet | Nothing: the next runs look its album up. |
| Fill missing or cutoff-unmet tracks | A later run places them, unless Aurral turned them down. |
| The Library has them as good or better, on the same album or another | Turn on **Delete files the Library already has**. |
| The Library seems to have them, but tags, album, or length are missing | Tag the files, or delete them yourself. |
| Better than the Library's copy | The Library's copy meets your cutoff, or Aurral doesn't list the track as cutoff unmet, so Aurral won't upgrade it. |
| A quality Aurral can't rank or your profile leaves out | OGG, Opus, ALAC, MP3 under 128 kbps, or a tier your quality profile turns off. |
| The album tag looks cut off from the Library's album, and nothing confirms it | Tag the album in full, or name the folder after it. |
| The Library has the song on another album, but not as good, or not the same length or version; or with a length more than 10 seconds off | A better copy, or a live, remixed, or other version: the plugin doesn't treat it as the same recording, or keeps it as better. |
| The artist is in the Library, the song isn't; not in the Library; no tags | Music Aurral doesn't have. Add it to the Library, or delete it yourself. |

Turn on **Dry run** to see what a run would do without it changing anything. It writes the same lines a run would, each after `Dry run: `, like `Dry run: Deleted usertwo/Album X/01 Song One.mp3 (483 KB): the Library has …`, under `plugin:downloads-cleaner` in Aurral's log. Its summary leaves out the files a run would delete. The one line it can't write is how many files were hard linked or copied into the Library, since only trying tells.

To update, select **Update** on the plugin's page. Aurral downloads the latest release again.

## Privacy

The plugin reads the slskd downloads folder, writes to the Library folder, and talks only to your Aurral.

## License

MIT. The bundled tag reader in `vendor` is LGPL. See `vendor/NOTICE.md`.

## Development

Aurral installs no npm packages, so the tag reader is bundled into `vendor/taglib.js` and committed. To rebuild it, for example after changing the `node-taglib-sharp` version in `package.json`:

```sh
pnpm install
pnpm build
```

Publish a GitHub release for each new `version` in `manifest.json`. Aurral installs and updates from the latest release.
