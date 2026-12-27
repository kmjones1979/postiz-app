# 1Claw social queue

Postiz on this computer, with a folder per brand. Drop videos in, and they go out on the brand's next free slots.

```
~/1claw-social/
  1claw/      inbox/  scheduled/  failed/  config.json  stats.csv
  personal/   inbox/  scheduled/  failed/  config.json  stats.csv
```

Nothing in Postiz itself is changed: this is `docker-compose.override.yaml` and this folder, so pulling from upstream stays easy.

## Setup

1. `selfhost/setup.sh`, then create your account on http://localhost:4007. Registration closes after the first one.
2. Settings > Developers: copy the API key to `POSTIZ_API_KEY` in `.env`.
3. Add the developer app credentials below to `.env`, run `docker compose up -d`, and connect the channels in Postiz.
4. Put every channel in a group: channel menu > Move / add to group, named `1claw` or `personal`. **A channel in no group is never posted to.**
5. `selfhost/connect-agents.sh` connects Claude Code and Hermes.
6. `node selfhost/queue.mjs install` checks the folders every 5 minutes.

## Daily use

Drop `clip.mp4` in `~/1claw-social/1claw/inbox` with a `clip.txt` that holds the caption. A video without a caption waits, so you can also drop only videos and tell Claude Code or Hermes: "caption the videos in my 1claw inbox". `.mov` and HEVC files are converted. Videos post in file name order.

For a caption per platform, a title, a fixed date or fewer channels, use `clip.json`; the format is in [the skill](../.claude/skills/social-queue/SKILL.md).

```
node selfhost/queue.mjs status
node selfhost/queue.mjs run --dry-run
node selfhost/queue.mjs stats --days 30
```

`config.json` of each brand has the slots (one video each, so three slots are three posts a day), the timezone and the settings per platform. `"mode": "draft"` puts videos in the calendar without publishing them.

The computer has to be on, awake and online when a post is due. A post missed while it was off goes out when Postiz is back, if that is within 2 days.

## Developer apps

Redirect URLs, with `http://localhost:4007` as the address of Postiz:

| Platform | Redirect URL | What to know |
|---|---|---|
| YouTube | `http://localhost:4007/integrations/social/youtube` | An app in "Testing" loses its login every 7 days. User type "Personal" avoids that, for channels of the Google account that made the app |
| X | `http://localhost:4007/integrations/social/x` | Paid per post: $0.015, or $0.20 with a link. Links are removed unless `STRIP_LINKS_FROM_X_POSTS` is empty |
| Instagram | `https://redirectmeto.com/http://localhost:4007/integrations/social/instagram-standalone` | Needs a professional account and R2 storage (below) |
| TikTok | `https://redirectmeto.com/http://localhost:4007/integrations/social/tiktok` | Without TikTok's audit, videos go to the inbox of the TikTok app and you tap publish. At most 5 can wait there per 24 hours |
| LinkedIn | `http://localhost:4007/integrations/social/linkedin` and `/linkedin-page` | Needs the products Share on LinkedIn, Sign In with OpenID Connect and Advertising API. The last one is reviewed by LinkedIn |

redirectmeto.com is a public service that forwards the login back to this computer.

### Instagram needs R2

Instagram downloads the video from a public address, which localhost is not. Create a Cloudflare R2 bucket with public access, fill the `CLOUDFLARE_*` values in `.env`, set `STORAGE_PROVIDER=cloudflare` and `DISABLE_SSRF_PROTECTION=false`, and run `docker compose up -d`. Do this before queueing: videos already scheduled stay on local storage.

## Tracking

`stats` lists each published post with its link and metrics, and saves `stats.csv` per brand. The Analytics page in Postiz has charts per channel. Personal LinkedIn profiles have no metrics in Postiz (company pages do), and a TikTok video published from the app inbox may have none either.

## Another brand

`node selfhost/queue.mjs init <name>`, then a group with the same name in Postiz.

## Upgrade and backup

Upgrade: set `POSTIZ_VERSION` in `.env`, then `docker compose up -d`. Never run `docker compose down -v`: `-v` deletes the accounts, posts and media.

```
docker exec postiz-postgres pg_dump -U postiz-user postiz-db-local > postiz-backup.sql
```
