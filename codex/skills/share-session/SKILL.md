---
name: share-session
description: Shares this Codex session with teammates through the Shared Sessions plugin: `$share-session` (asks first), `$share-session all` (everything so far) or `$share-session new` (from now on). Use only when the person types it; never share the session yourself.
---

# Share this Codex session

The Shared Sessions plugin's hooks answer this command themselves, before you see it. If you are reading this because the person typed it, the plugin's hooks did not run. Do not share anything, end anything or sign in, and do not run the plugin's scripts yourself: only the person's own command may do these.

Tell the person, briefly:

1. The plugin's hooks have to be trusted before they run: open `/hooks` in Codex, review the Shared Sessions hooks, and trust them. A plugin installed or updated after this session started needs a new session.
2. Hooks need the `hooks` feature (`codex features list`; it is on by default in Codex 0.178) and Node.js 22.18 or newer on PATH (`node --version`).
3. Then type the command again.

What sharing does, if they ask: teammates open the link in Claude Code with the Shared Sessions plugin and follow every turn live, watch-only, and chat in its Room; only the person prompts Codex. `$share-session all` shares the session so far, `$share-session new` only what happens from now on. `$stop-sharing` ends it for everyone, `$share-room` shows who's here and the chat, `$share-signin` signs in so a share is kept for the team.
