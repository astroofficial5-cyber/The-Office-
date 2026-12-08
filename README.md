# office-app (Vercel)

Multi-agent office chat: you message a manager (Claude) who plans, assigns work to worker agents, and reviews their replies.

Stack: Vercel Functions (`api/`), shared logic (`lib/`), Supabase Postgres for chat state (`messages`, `agent_status`, `locks`), static UI (`public/`).

The earlier Cloudflare Worker version is kept in `legacy-cloudflare/` for reference.

## Setup

1. Supabase: create the tables by applying the migration (`messages`, `agent_status`, `locks`, and the `try_lock` / `release_lock` functions). RLS is on with no policies, so only the service role can read or write.
2. Vercel: import this repo. Add these environment variables (Settings > Environment Variables):
   - `SUPABASE_URL`: the project URL, e.g. `https://<ref>.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY`: server-side only, never expose it to the browser
   - At least one model provider: `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, or `API_KEY` + `API_BASE_URL`
   - Optional: `OPUS_API_KEY` + `OPUS_BASE_URL` (manager lane), `OPUS_DAILY_CALLS` (daily cap on manager calls, default 150). `OPUS_MODEL` is a comma-separated list; the site lets you pick one as the manager model (saved in Supabase `settings`), `AGENT_MODELS` (JSON map of agent id to model), `WORKER_PROVIDER` (force one lane), and the `*_MODEL` variables
3. Deploy. `api/run.js` is allowed up to 300 s by `vercel.json`. Hobby plans may cap this lower; a long multi-agent round can then be cut short. Unfinished messages stay queued and are picked up on the next poll.

## How it works

- The UI polls `/api/poll?since=<id>` every 1.5 s and receives new messages and agent status.
- Sending a message stores it via `/api/message`, then calls `/api/run`, which processes unanswered messages one at a time under a lock.
- Replies arrive whole, not streamed token by token.
- Manager (Opus) calls are capped per UTC day by `OPUS_DAILY_CALLS`. Past the cap, the manager uses the free lane. Today's count shows in the settings drawer ("استهلاك اليوم").
- Worker agents have human names: سيف (alphacode), عبود (opencode), معاذ (hermes), مازن (qwen), بودة (cline), سامح (goose), نور (kilocode), وائل (codex). Each worker is told its own name, and the manager gets the full list. The ids are what the code uses.

## Code mode

Send a message with `mode: "code"` (the site has a كود toggle) and the round works on real files instead of text:

1. The app reads the repo (`CODE_REPO`, default this one; `CODE_BRANCH`, default `main`) over the public GitHub API, and gives the manager the real contents of the important files.
2. The manager reads the code and decides the split itself, then writes one concrete instruction per worker (which file, what change, what done looks like).
3. Each worker gets the current file contents and returns exact find/with edits. The server applies them to a working copy, runs `node --check` (JSON.parse for `.json`), and gives the worker one repair attempt if its edit did not match or the code does not parse.
4. The manager then reviews the combined diff plus the check results, and can send back fix edits of its own.
5. The final message carries the full diff, the check result, the verdict, and the complete final file.

Nothing is pushed to the repo: the round produces the reviewed file in the chat. Workers run one after another on the same files, so each sees the previous one's changes.

Env: `CODE_REPO`, `CODE_BRANCH`, and optionally `CODE_GITHUB_TOKEN` for a private repo or a higher rate limit.

## Not included yet

Text library: any text or code file up to 4 MB, stored in Supabase (`library_files`). Names can include folders (`src/main.rs`). Small libraries go whole to the manager and workers (up to 24,000 characters). Large ones: the manager reads the file in 20,000-character pieces, one call per piece, and keeps rolling notes (up to 2,000 characters) that cover only what the request needs. It reads up to 5 pieces per request, so very large libraries are only partly read. It also sees the file list and can pick up to 3 files for the workers in its plan.


- Pushing code-mode results to the repo (the round only produces the file).
- Media uploads (`/api/media`).
- Task board (`/api/tasks`).
- The idle auto-chat, which the original disabled anyway.
