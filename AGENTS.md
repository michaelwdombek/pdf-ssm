# Repository Guidelines

## Project Structure

SignDesk is a German-language document manager backed by Paperless-ngx.

- `src/` contains the React UI. Start with `App.tsx` for navigation, `api.ts` for HTTP calls, and `style.css` for shared styles.
- `server/src/` contains the Fastify API. See `routes.ts` for endpoints, `paperless.ts` for storage integration, `pdf.ts` for PDF operations, and `worker.ts` for background processing.
- `server/src/assets.ts` manages stamps and shared signatures. Personal signatures stay in the browser.
- `deploy/` contains the environment example and Podman service definition.
- `dev/` contains a Podman Compose test Paperless, `setup.sh`, which writes `server/dev.env` for it, and `seed.mjs`, which adds synthetic, already processed documents while the API runs.

## Local Development and Builds

Use Node 26. Run `npm ci` in both the repository root and `server/`. Each package has its own lockfile.

1. Start the test Paperless and write `server/dev.env`: in `dev/`, run `podman compose up -d`, then `./setup.sh`. It serves Paperless on `http://localhost:8000` (admin / admin) and sets the SignDesk password to `signdesk`. Reset it with `podman compose down -v`. To use another test Paperless instead, create `server/dev.env` from `deploy/signdesk.env.example` and set `COOKIE_SECURE=false` only for local HTTP. Keep credentials out of Git and the Paperless token on the server.
2. In `server/`, run `set -a; . ./dev.env; set +a`, then `npm run dev` to watch the API on port 3001.
3. In another terminal at the root, run `npm run dev`. Open `http://localhost:5173`. Vite proxies `/api` to the server.

Run `npm run build` in both directories to compile the server and type-check and bundle the UI. Run `podman build -t signdesk .` from the root to build the combined image.

## Coding Style

Use TypeScript, two-space indentation, single quotes, and no trailing semicolons. Use PascalCase for React components and their filenames, and camelCase for functions and variables. Include `.js` extensions in relative server imports. Keep user-facing text in German.

## Testing

Run `npm test` from `server/`. Add `*.test.ts` files directly under `server/test/` using `node:test` and `node:assert/strict`. Follow `units.test.ts` to generate PDFs in memory. Never test with real documents. Check affected UI flows manually because the frontend has no test script.

## Commits and Pull Requests

You can use the GitHub CLI (`gh`) for issues and pull requests. Create unsigned commits with `git commit --no-gpg-sign`. Use `~/.ssh/id_autonomous` for SSH authentication when pushing. Do not use this key to sign commits.

Follow the history’s short, action-oriented subjects, such as `Update all dependencies, Node 26`. In pull requests, describe the behavior change, link relevant issues, and list checks performed. Include screenshots with synthetic data for visible UI changes.
