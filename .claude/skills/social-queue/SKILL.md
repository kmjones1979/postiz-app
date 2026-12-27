---
name: social-queue
description: Queue, caption, schedule and track social media videos (TikTok, Instagram, X, LinkedIn, YouTube Shorts) for 1Claw and the personal brand through the self-hosted Postiz on this computer. Use when asked to post, queue or schedule videos, write captions for the inbox, check what is scheduled, or report how posts performed.
---

# Social queue

Postiz runs on http://localhost:4007. Videos are queued from folders in `~/1claw-social/<brand>/inbox`, one folder per brand (`1claw`, `personal`). Each brand only posts to its own accounts. Never move a video from one brand to another unless the user asks.

The tool is `node ~/1claw-postiz/selfhost/queue.mjs`:

- `status --json`: channels, upcoming posts, videos that need a caption, failures
- `run --dry-run`, then `run`: schedule every captioned video. It also runs every 5 minutes in the background when installed
- `stats --days 30 --json`: metrics of the published posts (`metrics: null` means the platform gave none). X bills for reads, so don't call it in a loop
- add `--brand 1claw` or `--brand personal` to limit any of them

## Caption a video

A video without a caption is never posted. **Saving the caption is what approves it**: with `"mode": "schedule"` the background job schedules it within 5 minutes. Show the user the captions and get their approval before saving them, unless they already told you to post without review.

1. Look at the video first: `ffmpeg -i clip.mp4 -vf fps=1/3,scale=360:-1 /tmp/frame-%02d.png`, then read the frames. Ask the user when they don't make the subject clear; don't invent it.
2. Save `clip.txt` next to `clip.mp4` with the caption, or `clip.json` for more control:

```json
{
  "caption": "Used on every channel without one of its own",
  "captions": { "x": "280 characters at most", "linkedin": "Longer version" },
  "title": "YouTube title, 100 characters at most",
  "channels": ["tiktok", "youtube"],
  "date": "2027-01-10T15:30:00-08:00",
  "settings": { "youtube": { "tags": [{ "value": "ai", "label": "ai" }] } }
}
```

Only `caption` is required. Without `date` the video takes the next free slot, in file name order (`01-`, `02-`...).

Write the `.json` in one go (write it elsewhere, then move it in), the job may read it at any moment.

A failed video is in `<brand>/failed` with an `.error.txt` that says why. Fix it and move the video and its caption back to `inbox`; the error file goes away once it is scheduled. A video that was already posted needs `"repost": true` in its `.json`, only add it when the user wants it posted again.

## 1Claw facts

Take product claims from https://1claw.co/for-ai and https://1claw.co, and don't loosen security claims when rewording them. In short: 1Claw gives each AI agent its own identity and limits, then makes the call or signs for it, so the agent never holds the key.

The personal brand speaks as a person, not as the company. Ask for its topics and tone if you don't know them.

## Postiz MCP

The `postiz` MCP server covers what is already in the calendar: move a post (postDateTool), delete it (deletePostTool), list posts, analytics, or schedule text posts. Ask before deleting. It can't read files on this computer, so videos go through the folder.
