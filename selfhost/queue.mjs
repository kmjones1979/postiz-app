#!/usr/bin/env node
// Folder queue for a self-hosted Postiz: every video in <brand>/inbox/ that has
// a caption is uploaded and scheduled on the brand's next free slot, through the
// Postiz public API. No dependencies, needs Node 22 and ffmpeg.
// Usage: node selfhost/queue.mjs help
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openAsBlob,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SCRIPT = fileURLToPath(import.meta.url);
const REPO = dirname(dirname(SCRIPT));
if (existsSync(join(REPO, '.env'))) {
  process.loadEnvFile(join(REPO, '.env'));
}

const ROOT = process.env.QUEUE_DIR || join(homedir(), '1claw-social');
const LOCK = join(ROOT, '.lock');
const LOG = join(ROOT, 'queue.log');

// Every brand is a folder of its own, with its own slots and settings. These
// point into the one being worked on, see openBrand
let BRAND, INBOX, SCHEDULED, FAILED, CONFIG, LEDGER;
const openBrand = (name) => {
  BRAND = name;
  INBOX = join(ROOT, name, 'inbox');
  SCHEDULED = join(ROOT, name, 'scheduled');
  FAILED = join(ROOT, name, 'failed');
  CONFIG = join(ROOT, name, 'config.json');
  LEDGER = join(ROOT, name, 'ledger.json');
};
const API = `${process.env.POSTIZ_URL || 'http://localhost:4007'}/api/public/v1`;

const VIDEO = ['.mp4', '.mov', '.m4v', '.webm'];
const MAX_SIZE = 1024 ** 3; // the Postiz upload limit
const SLOT_WINDOW = 30 * 60 * 1000; // a post this close to a slot takes it
const LABEL = 'co.1claw.social-queue';
const PLIST = join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);

const DEFAULT_CONFIG = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  // one video per slot, so this is also the number of posts per day
  slots: ['09:00', '13:00', '18:00'],
  // "schedule" publishes on its own, "draft" waits for you in the calendar
  mode: 'schedule',
  // the Postiz channel group of this brand, only its channels are posted to
  group: '',
  // provider identifiers, for example ["tiktok", "x"], or "all" of the group
  channels: 'all',
  settings: {
    // UPLOAD sends the video to the TikTok app inbox, where you publish it.
    // Change to DIRECT_POST once TikTok has audited your developer app
    tiktok: {
      content_posting_method: 'UPLOAD',
      privacy_level: 'PUBLIC_TO_EVERYONE',
      duet: true,
      stitch: true,
      comment: true,
      autoAddMusic: 'no',
      brand_content_toggle: false,
      brand_organic_toggle: true,
      video_made_with_ai: false,
    },
    youtube: { type: 'public', selfDeclaredMadeForKids: 'no', tags: [] },
    instagram: { post_type: 'post' },
    'instagram-standalone': { post_type: 'post' },
    x: { who_can_reply_post: 'everyone' },
  },
};

const [command, ...args] = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (flag(name) ? args[args.indexOf(name) + 1] || '' : '');

const printError = (err) => {
  console.error(
    [new Date().toISOString(), BRAND, err.cause?.code, err.message].filter(Boolean).join(' ')
  );
  process.exitCode = 1;
};

const readJson = (path, fallback) =>
  existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;

// Written aside and renamed, so a crash never leaves half a file
const writeJson = (path, value) => {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2) + '\n');
  renameSync(`${path}.tmp`, path);
};

const init = (names) => {
  for (const name of names) {
    if (!/^[\w-]+$/.test(name)) {
      throw new Error(`"${name}" is not a folder name, use letters, numbers and dashes`);
    }
    openBrand(name);
    [INBOX, SCHEDULED, FAILED].forEach((d) => mkdirSync(d, { recursive: true }));
    if (!existsSync(CONFIG)) {
      writeJson(CONFIG, { ...DEFAULT_CONFIG, group: name });
      console.log(`Created ${join(ROOT, name)}`);
    }
  }
};

const brands = () => {
  const all = existsSync(ROOT)
    ? readdirSync(ROOT).filter((d) => existsSync(join(ROOT, d, 'config.json')))
    : [];
  const wanted = option('--brand');
  if (wanted && !all.includes(wanted)) {
    throw new Error(`No brand "${wanted}" in ${ROOT}, there is: ${all.join(', ') || 'none'}`);
  }
  if (!all.length) {
    throw new Error('No brands yet, create one with: node selfhost/queue.mjs init <name>');
  }
  return wanted ? [wanted] : all;
};

const loadConfig = () => {
  const config = { ...DEFAULT_CONFIG, ...readJson(CONFIG, {}) };
  if (
    !Array.isArray(config.slots) ||
    !config.slots.length ||
    config.slots.some((s) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(s))
  ) {
    throw new Error(`"slots" in ${CONFIG} must be times like "09:00"`);
  }
  if (!['schedule', 'draft'].includes(config.mode)) {
    throw new Error(`"mode" in ${CONFIG} must be "schedule" or "draft"`);
  }
  // Dates below are built in local time, which is this one from now on
  Intl.DateTimeFormat('en', { timeZone: config.timezone });
  process.env.TZ = config.timezone;
  return config;
};

const api = async (path, options = {}) => {
  if (!process.env.POSTIZ_API_KEY) {
    throw new Error(`POSTIZ_API_KEY is missing in ${join(REPO, '.env')}`);
  }
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(10 * 60 * 1000),
    ...options,
    headers: { Authorization: process.env.POSTIZ_API_KEY, ...options.headers },
  });
  const text = await response.text();
  if (!response.ok) {
    let reason = text.slice(0, 500);
    try {
      const { name, message, msg } = JSON.parse(text);
      reason = [name, message || msg].filter(Boolean).join(': ') || reason;
    } catch {}
    const error = new Error(`Postiz ${response.status}: ${reason}`);
    error.status = response.status;
    throw error;
  }
  return JSON.parse(text);
};

const listPosts = async (group, from, to) =>
  (
    await api(
      `/posts?${new URLSearchParams({
        startDate: from.toISOString(),
        endDate: to.toISOString(),
        customer: group.id,
      })}`
    )
  ).posts;

// A channel outside the brand's group is never used: that is what keeps one
// brand's videos off the accounts of another
const findGroup = async (config) => {
  const name = (config.group || BRAND).toLowerCase();
  const group = (await api('/groups')).find((g) => g.name.toLowerCase() === name);
  if (!group) {
    return null;
  }
  const channels = (await api('/integrations')).filter((i) => i.customer?.id === group.id);
  return { ...group, channels };
};
const noGroup = (config) =>
  `No Postiz channel group "${config.group || BRAND}": on the calendar, open the menu of each of its channels and move it to that group`;

const days = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000);
const local = (date) =>
  new Date(date).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

const notify = (message) =>
  execFile(
    'osascript',
    [
      '-e',
      'on run argv',
      '-e',
      'display notification (item 1 of argv) with title "1Claw social queue"',
      '-e',
      'end run',
      message.slice(0, 200),
    ],
    () => {}
  );

// name.mp4 is described by name.txt (the caption) or name.json (see README)
const sidecar = (video) => {
  const base = video.slice(0, -extname(video).length);
  return [`${base}.json`, `${base}.txt`].find((f) => existsSync(join(INBOX, f)));
};

const readMeta = (video) => {
  const file = sidecar(video);
  if (!file) {
    return null;
  }
  const raw = readFileSync(join(INBOX, file), 'utf8').trim();
  const meta = file.endsWith('.json') ? JSON.parse(raw || '{}') : { caption: raw };
  for (const field of ['caption', 'title', 'date']) {
    if (meta[field] !== undefined && typeof meta[field] !== 'string') {
      throw new Error(`"${field}" must be text`);
    }
  }
  if (meta.channels !== undefined && meta.channels !== 'all' && !Array.isArray(meta.channels)) {
    throw new Error('"channels" must be a list like ["x", "tiktok"]');
  }
  if (Object.values(meta.captions || {}).some((c) => typeof c !== 'string')) {
    throw new Error('Every caption in "captions" must be text');
  }
  return meta.caption?.trim() ? meta : null;
};

const inbox = () =>
  readdirSync(INBOX)
    .filter((f) => !f.startsWith('.') && VIDEO.includes(extname(f).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

const probe = async (file) => {
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file,
  ]);
  const { streams, format } = JSON.parse(stdout);
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video) {
    throw new Error('No video stream');
  }
  return { video, audio: streams.find((s) => s.codec_type === 'audio'), format };
};

// Postiz only takes mp4, and X wants H.264 with AAC. A video that already is
// goes up as it is; phone footage (.mov, HEVC) is converted
const toMp4 = async (file, info, workDir) => {
  const h264 = info.video.codec_name === 'h264' && info.video.pix_fmt === 'yuv420p';
  const aac = !info.audio || info.audio.codec_name === 'aac';
  if (h264 && aac && extname(file).toLowerCase() === '.mp4') {
    return file;
  }
  const out = join(workDir, 'video.mp4');
  await exec(
    'ffmpeg',
    [
      '-v', 'error', '-y', '-i', file,
      '-map', '0:v:0', '-map', '0:a:0?',
      ...(h264 ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p']),
      ...(aac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
      '-movflags', '+faststart', out,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );
  return out;
};

const hashFile = async (file) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
};

const nextSlot = (config, taken) => {
  // a few minutes of margin so the upload is done before the slot
  const earliest = Date.now() + 10 * 60 * 1000;
  const today = new Date();
  for (let day = 0; day < 365; day++) {
    for (const slot of [...config.slots].sort()) {
      const [hours, minutes] = slot.split(':').map(Number);
      const date = new Date(
        today.getFullYear(), today.getMonth(), today.getDate() + day, hours, minutes
      );
      if (
        date.getTime() > earliest &&
        !taken.some((t) => Math.abs(t - date.getTime()) < SLOT_WINDOW)
      ) {
        return date;
      }
    }
  }
  throw new Error('No free slot in the next year');
};

const postDate = (meta, config, taken) => {
  if (!meta.date) {
    return nextSlot(config, taken);
  }
  const date = new Date(meta.date);
  if (!(date.getTime() > Date.now())) {
    throw new Error(`"date" is invalid or in the past: ${meta.date}`);
  }
  return date;
};

const pickChannels = (integrations, wanted) => {
  if (wanted === 'all') {
    return integrations.filter((i) => !i.disabled);
  }
  const channels = wanted.flatMap((name) => {
    const found = integrations.filter(
      (i) => i.id === name || i.identifier === name
    );
    if (!found.length) {
      throw new Error(`Channel "${name}" is not connected in Postiz`);
    }
    if (found.some((i) => i.disabled)) {
      throw new Error(`Channel "${name}" is disabled in Postiz`);
    }
    return found;
  });
  return [...new Set(channels)];
};

const toHtml = (text) =>
  text
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .split(/\r?\n/)
    .map((line) => `<p>${line}</p>`)
    .join('');

const toText = (html) =>
  html
    .replace(/<\/p>\s*<p>/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const buildPosts = (channels, meta, config, media) =>
  channels.map(({ id, identifier }) => {
    const caption = meta.captions?.[identifier] || meta.caption;
    const title = (meta.title || meta.caption.trim().split(/\r?\n/)[0]).trim();
    return {
      integration: { id },
      value: [{ content: toHtml(caption), image: [{ id: media.id, path: media.path }] }],
      settings: {
        ...(identifier === 'youtube' ? { title: title.replace(/[<>]/g, '').slice(0, 100) } : {}),
        ...config.settings?.[identifier],
        ...meta.settings?.[identifier],
        __type: identifier,
      },
    };
  });

const moveTo = (dir, video) => {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const side = sidecar(video);
  for (const file of [video, side].filter(Boolean)) {
    const target = existsSync(join(dir, file)) ? `${stamp}-${file}` : file;
    renameSync(join(INBOX, file), join(dir, target));
  }
};

const fail = (video, message) => {
  if (flag('--dry-run')) {
    console.log(`WOULD FAIL ${BRAND}/${video}: ${message}`);
    return;
  }
  moveTo(FAILED, video);
  writeFileSync(join(FAILED, `${video}.error.txt`), `${message}\n`);
  console.error(`FAILED     ${BRAND}/${video}: ${message}`);
  notify(`${BRAND}/${video} was not scheduled: ${message}`);
};

// The process that holds the lock, unless it crashed. Its command is checked
// too: after a reboot the same pid can belong to something else
const lockIsHeld = () => {
  try {
    const pid = readFileSync(join(LOCK, 'pid'), 'utf8').trim();
    return execFileSync('ps', ['-o', 'command=', '-p', pid], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).includes('queue.mjs');
  } catch {
    // no pid yet: another run is just starting, or it crashed right there
    return existsSync(LOCK) && !existsSync(join(LOCK, 'pid')) && Date.now() - statSync(LOCK).mtimeMs < 10000;
  }
};

const lock = () => {
  try {
    mkdirSync(LOCK);
  } catch {
    if (lockIsHeld()) {
      return false;
    }
    rmSync(LOCK, { recursive: true, force: true });
    mkdirSync(LOCK);
  }
  writeFileSync(join(LOCK, 'pid'), String(process.pid));
  process.on('exit', () => rmSync(LOCK, { recursive: true, force: true }));
  return true;
};

// A post that fails at publish time does so long after it was scheduled, so
// each run looks back and reports new ones once
const reportPublishErrors = async (group, ledger) => {
  const errors = (await listPosts(group, days(-7), new Date())).filter(
    (p) => p.state === 'ERROR' && !ledger.reported.includes(p.id)
  );
  for (const post of errors) {
    const message = `${BRAND}: ${post.integration.providerIdentifier} post of ${local(post.publishDate)} did not publish`;
    console.error(`PUBLISH ERROR ${message}`);
    notify(message);
    ledger.reported.push(post.id);
  }
  if (errors.length) {
    writeJson(LEDGER, ledger);
  }
};

const runBrand = async (dryRun) => {
  const config = loadConfig();
  const ledger = { videos: {}, reported: [], ...readJson(LEDGER, {}) };
  const group = await findGroup(config);
  if (!group) {
    if (inbox().length) {
      console.log(noGroup(config));
    }
    return;
  }
  const integrations = group.channels;
  if (!dryRun) {
    await reportPublishErrors(group, ledger);
  }

  const videos = inbox();
  if (!videos.length) {
    return;
  }
  if (!integrations.length) {
    console.log(`No channels in the group "${group.name}", leaving the inbox as it is`);
    return;
  }

  // a file still being copied into the folder keeps growing
  const size = (v) => statSync(join(INBOX, v)).size;
  const before = videos.map(size);
  await sleep(3000);
  const settled = videos.filter((v, i) => existsSync(join(INBOX, v)) && size(v) === before[i]);

  const taken = (await listPosts(group, new Date(), days(366))).map((p) =>
    new Date(p.publishDate).getTime()
  );

  for (const video of settled) {
    const file = join(INBOX, video);
    let meta;
    try {
      meta = readMeta(video);
    } catch (err) {
      fail(video, `${sidecar(video)} is not valid: ${err.message}`);
      continue;
    }
    if (!meta) {
      console.log(`NO CAPTION ${BRAND}/${video}`);
      continue;
    }

    let info;
    try {
      info = await probe(file);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error('ffprobe is not installed: brew install ffmpeg');
      }
      // an interrupted copy and a broken video look the same: give it an hour
      if (Date.now() - statSync(file).ctimeMs < 60 * 60 * 1000) {
        console.log(`UNREADABLE ${BRAND}/${video}, will try again`);
      } else {
        fail(video, 'ffprobe cannot read this video');
      }
      continue;
    }

    const workDir = mkdtempSync(join(tmpdir(), 'social-queue-'));
    let hash;
    let known;
    let submitted = false;
    try {
      hash = await hashFile(file);
      known = ledger.videos[hash];
      if (known && !meta.repost) {
        throw new Error(
          known.state === 'submitting'
            ? 'An earlier attempt may have been scheduled. Check the Postiz calendar, then add "repost": true to a .json caption to try again'
            : `Already scheduled as ${known.name} for ${local(known.date)}. Add "repost": true to a .json caption to post it again`
        );
      }

      const channels = pickChannels(integrations, meta.channels || config.channels);
      if (!channels.length) {
        throw new Error('Every connected channel is disabled');
      }
      const date = postDate(meta, config, taken);
      const names = channels.map((c) => c.identifier).join(', ');
      if (dryRun) {
        taken.push(date.getTime());
        console.log(`WOULD POST ${BRAND}/${video}  ${local(date)}  ${names}`);
        continue;
      }

      const upload = await toMp4(file, info, workDir);
      if (statSync(upload).size > MAX_SIZE) {
        throw new Error('The video is over 1 GB');
      }
      const form = new FormData();
      form.append(
        'file',
        await openAsBlob(upload, { type: 'video/mp4' }),
        `${basename(video, extname(video))}.mp4`
      );
      const media = await api('/upload', { method: 'POST', body: form });
      const posts = buildPosts(channels, meta, config, media);

      // Recorded before the request: if its answer is lost, the next run must
      // not schedule the video a second time
      ledger.videos[hash] = { name: video, date: date.toISOString(), state: 'submitting' };
      writeJson(LEDGER, ledger);
      // same for "repost", it allows one more post and not one per run
      if (meta.repost) {
        writeJson(join(INBOX, sidecar(video)), { ...meta, repost: undefined });
      }
      submitted = true;
      const created = await api('/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: config.mode,
          date: date.toISOString(),
          shortLink: false,
          tags: [],
          posts,
        }),
      });
      ledger.videos[hash] = {
        ...ledger.videos[hash],
        state: config.mode === 'draft' ? 'draft' : 'scheduled',
        posts: created.map((p) => p.postId),
      };
      writeJson(LEDGER, ledger);
      taken.push(date.getTime());
      moveTo(SCHEDULED, video);
      rmSync(join(FAILED, `${video}.error.txt`), { force: true });
      console.log(`${config.mode === 'draft' ? 'DRAFT     ' : 'SCHEDULED '} ${BRAND}/${video}  ${local(date)}  ${names}`);
    } catch (err) {
      // 4xx means Postiz refused it and nothing was created
      if (submitted && err.status >= 400 && err.status < 500) {
        if (known) {
          ledger.videos[hash] = known;
        } else {
          delete ledger.videos[hash];
        }
        if (meta.repost) {
          writeJson(join(INBOX, sidecar(video)), meta);
        }
        writeJson(LEDGER, ledger);
      }
      // Postiz is down, restarting or rate limiting: keep the video for later
      if (err.status === 429 || err.status === 401) {
        throw err;
      }
      const lost = err.message === 'fetch failed' || err.name === 'TimeoutError' || err.status >= 500;
      if (lost && !submitted) {
        // the next videos still get their turn, this one may be the problem
        console.error(`WILL RETRY ${BRAND}/${video}: ${err.message}`);
        continue;
      }
      if (lost) {
        fail(video, `Postiz did not confirm the post (${err.message}). Check its calendar: if it is not there, add "repost": true to a .json caption and move the video back`);
        continue;
      }
      fail(video, err.message);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
};

const run = async (dryRun) => {
  mkdirSync(ROOT, { recursive: true });
  if (!lock()) {
    console.log('Another run is in progress');
    return;
  }
  for (const brand of brands()) {
    openBrand(brand);
    try {
      await runBrand(dryRun);
    } catch (err) {
      // one brand's bad config must not hold back the others
      printError(err);
    }
  }
};

const statusBrand = async () => {
  const config = loadConfig();
  const group = await findGroup(config);
  const integrations = group?.channels || [];
  const [upcoming, past] = group
    ? await Promise.all([
        listPosts(group, new Date(), days(366)),
        listPosts(group, days(-7), new Date()),
      ])
    : [[], []];
  const videos = inbox().map((video) => {
    let caption = false;
    try {
      caption = !!readMeta(video);
    } catch {}
    return { video, path: join(INBOX, video), caption };
  });
  // the channels of one video share its slot
  const groups = Object.values(
    upcoming.reduce((all, post) => {
      const entry = (all[post.publishDate + post.state] ||= {
        date: post.publishDate,
        state: post.state,
        content: toText(post.content).slice(0, 60),
        channels: [],
      });
      entry.channels.push(post.integration.providerIdentifier);
      return all;
    }, {})
  ).sort((a, b) => new Date(a.date) - new Date(b.date));
  return {
    brand: BRAND,
    ...(group ? {} : { problem: noGroup(config) }),
    mode: config.mode,
    timezone: config.timezone,
    slots: config.slots,
    channels: integrations.map(({ id, identifier, name, disabled, reconnectSuggested }) => ({
      id, identifier, name, disabled, reconnectSuggested,
    })),
    needsCaption: videos.filter((v) => !v.caption).map((v) => v.path),
    readyToSchedule: videos.filter((v) => v.caption).map((v) => v.path),
    failed: readdirSync(FAILED)
      .filter((f) => f.endsWith('.error.txt'))
      .map((f) => ({
        video: f.replace(/\.error\.txt$/, ''),
        error: readFileSync(join(FAILED, f), 'utf8').trim(),
      })),
    publishErrors: past
      .filter((p) => p.state === 'ERROR')
      .map((p) => ({
        id: p.id,
        date: p.publishDate,
        channel: p.integration.providerIdentifier,
        error: p.error,
      })),
    upcoming: groups,
    lastPost: groups.filter((g) => g.state === 'QUEUE').at(-1)?.date || null,
  };
};

const printStatus = (result) => {
  console.log(`\n== ${result.brand}`);
  if (result.problem) {
    console.log(result.problem);
  }
  console.log(`Mode ${result.mode}, slots ${result.slots.join(' ')} (${result.timezone})`);
  console.log(
    `Channels: ${
      result.channels
        .map((c) => `${c.identifier} (${c.name})${c.disabled ? ' DISABLED' : c.reconnectSuggested ? ' RECONNECT' : ''}`)
        .join(', ') || 'none connected'
    }`
  );
  console.log(`Queued until: ${result.lastPost ? local(result.lastPost) : 'nothing scheduled'}`);
  for (const g of result.upcoming) {
    console.log(`  ${local(g.date).padEnd(24)} ${g.state.padEnd(6)} ${g.channels.join(',')}  ${g.content}`);
  }
  result.needsCaption.forEach((v) => console.log(`Needs a caption: ${v}`));
  result.readyToSchedule.forEach((v) => console.log(`Waiting for the next run: ${v}`));
  result.failed.forEach((f) => console.log(`Failed: ${f.video}: ${f.error}`));
  result.publishErrors.forEach((p) => console.log(`Did not publish: ${p.channel} ${local(p.date)}`));
};

const status = async () => {
  const results = [];
  for (const brand of brands()) {
    openBrand(brand);
    const result = await statusBrand();
    results.push(result);
    if (!flag('--json')) {
      printStatus(result); // now, dates print in the timezone of this brand
    }
  }
  const unassigned = (await api('/integrations'))
    .filter((i) => !i.customer)
    .map(({ id, identifier, name }) => ({ id, identifier, name }));
  if (flag('--json')) {
    console.log(JSON.stringify({ brands: results, unassigned }, null, 2));
  } else if (unassigned.length) {
    console.log(`\nChannels in no group, never posted to: ${unassigned.map((c) => `${c.identifier} (${c.name})`).join(', ')}`);
  }
};

const csvCell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;

// Metrics of the published posts, asked from each platform by Postiz (cached
// there for a while). The names of the metrics are the platform's own
const stats = async () => {
  const period = Number(option('--days') || 30);
  if (!(period > 0 && period <= 365)) {
    throw new Error('--days must be between 1 and 365');
  }
  const results = [];
  for (const brand of brands()) {
    openBrand(brand);
    const config = loadConfig();
    const group = await findGroup(config);
    if (!group) {
      console.error(noGroup(config));
      continue;
    }
    const posts = (await listPosts(group, days(-period), new Date()))
      .filter((p) => p.state === 'PUBLISHED')
      .sort((a, b) => new Date(b.publishDate) - new Date(a.publishDate));
    const rows = [];
    for (const post of posts) {
      const analytics = await api(`/analytics/post/${post.id}?date=${period}`);
      const row = {
        brand,
        id: post.id,
        date: post.publishDate,
        channel: post.integration.providerIdentifier,
        account: post.integration.name,
        url: post.releaseURL,
        content: toText(post.content),
        // null: Postiz could not match the post, or the platform has no metrics
        metrics: Array.isArray(analytics) && analytics.length
          ? Object.fromEntries(analytics.map((m) => [m.label, m.total ?? m.data?.at(-1)?.total]))
          : null,
      };
      rows.push(row);
      if (!flag('--json')) {
        const metrics = Object.entries(row.metrics || {}).map(([k, v]) => `${k} ${v}`);
        console.log(`${brand}  ${local(row.date)}  ${row.channel}  ${row.content.slice(0, 40)}\n    ${metrics.join(', ') || 'no metrics'}  ${row.url || ''}`);
      }
    }
    const labels = [...new Set(rows.flatMap((x) => Object.keys(x.metrics || {})))];
    const fields = ['date', 'channel', 'account', 'url', 'content'];
    writeFileSync(
      join(ROOT, brand, 'stats.csv'),
      [
        [...fields, ...labels].map(csvCell),
        ...rows.map((x) => [...fields.map((f) => x[f]), ...labels.map((l) => x.metrics?.[l])].map(csvCell)),
      ].map((line) => line.join(',')).join('\n') + '\n'
    );
    if (!flag('--json')) {
      console.log(`${brand}: ${rows.length} published posts in ${period} days, saved to ${join(ROOT, brand, 'stats.csv')}`);
    }
    results.push(...rows);
  }
  if (flag('--json')) {
    console.log(JSON.stringify(results, null, 2));
  }
};

const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const install = () => {
  brands(); // fails early when there is nothing to watch
  writeFileSync(
    PLIST,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${xml(SCRIPT)}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>StartInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>${xml(LOG)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG)}</string>
</dict>
</plist>
`
  );
  const domain = `gui/${userInfo().uid}`;
  try {
    execFileSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' });
  } catch {} // it was not loaded
  execFileSync('launchctl', ['bootstrap', domain, PLIST]);
  console.log(`Installed: the inbox is checked every 5 minutes, log in ${LOG}`);
};

const uninstall = () => {
  try {
    execFileSync('launchctl', ['bootout', `gui/${userInfo().uid}/${LABEL}`], { stdio: 'ignore' });
  } catch {}
  rmSync(PLIST, { force: true });
  console.log('Removed. Posts that are already scheduled still publish');
};

const HELP = `node selfhost/queue.mjs <command> [--brand <name>]

  run [--dry-run]           schedule every captioned video in ${ROOT}/<brand>/inbox
  status [--json]           channels, upcoming posts, missing captions and errors
  stats [--days 30] [--json]  metrics of the published posts, also saved as stats.csv
  init <brand...>           create the folder and config.json of a brand
  install                   run every 5 minutes in the background (launchd)
  uninstall                 stop the background job`;

const commands = {
  run: () => run(flag('--dry-run')),
  status,
  stats,
  init: () => init(args.length ? args : ['1claw', 'personal']),
  install,
  uninstall,
};
try {
  await (commands[command] || (() => console.log(HELP)))();
} catch (err) {
  printError(err);
}
