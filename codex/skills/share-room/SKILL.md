---
name: share-room
description: Shows this Codex session's share: its link, who is watching, and the Room's chat (Shared Sessions plugin). Use only when the person types `$share-room`.
---

# This Codex session's share

The Shared Sessions plugin's hooks answer this command themselves, before you see it. If you are reading this because the person typed it, the plugin's hooks did not run. Do not share anything, end anything or sign in, and do not run the plugin's scripts yourself: only the person's own command may do these.

Tell the person, briefly:

1. The plugin's hooks have to be trusted before they run: open `/hooks` in Codex, review the Shared Sessions hooks, and trust them. A plugin installed or updated after this session started needs a new session.
2. Hooks need the `hooks` feature (`codex features list`; it is on by default in Codex 0.178) and Node.js 22.18 or newer on PATH (`node --version`).
3. Then type the command again.
