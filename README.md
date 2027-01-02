# SignDesk

A very simple page (in German) for the documents of a small team, with
[Paperless-ngx](https://docs.paperless-ngx.com/) hidden behind it.

- Two big buttons: upload an invoice or anything else (PDF, JPEG, PNG, TIFF, WebP)
- Batch import for a pile of PDFs: decide for one after the other with a single key
- Network scanners can send PDFs straight into the batch import (WebDAV)
- Library with search in names, recognised text and translations, and for rough amounts: `135 €` finds
  everything from 121.50 € to 148.50 €
- Put stamps, signatures, dates and remarks on a page; the original file is always kept
- Merge and split documents, browse their originals and download them
- Mark documents as done: they disappear from the list and are deleted after 60 days
- Foreign documents are translated into German, invoice amounts are recognised and converted to
  euros with the ECB rate of the invoice date
- API for AI agents, with a key and rights for each agent

There is one password for the whole team and everybody sees every document. Run it in an internal
network behind an HTTPS proxy, not on the internet. The name a person enters is only a note in the
history, not a proof. A signature put on a page is a picture, not an electronic signature with a
certificate.

## How it works

```
browser, agents, scanner -> SignDesk (web page, API, worker) -> Paperless-ngx (files, OCR, search)
                                                            -> OpenAI-compatible endpoint (optional)
                                                            -> ECB exchange rates (one public file)
```

SignDesk is the only client of Paperless; its token never reaches the browser. All document data is
in Paperless. The volume `/data` only holds stamps, signatures that people released for agents, and
scans of the batch import until Paperless has them.
Personal signatures stay in the browser.

| In SignDesk | In Paperless |
|---|---|
| Invoice / other | Document type `Rechnung` / `Sonstiges` |
| Stamped document | New version, the original stays |
| Merged or split | New documents store their sources in `Dokumentgruppe`. Originals get the tag `Ersetzt` |
| Done | Tag `Erledigt` and field `Erledigt am` |
| History | Notes |
| Language, translation, amount, rate | Custom fields |

Types, tags and fields are created at the first start. Only documents that
a person marked as done are deleted, `DONE_DELETE_DAYS` (60) days later. Until then they can be opened
again. They go to the trash of Paperless, which keeps them for another 30 days
(`PAPERLESS_EMPTY_TRASH_DELAY`). Agents cannot mark documents as done. So SignDesk is not an archive:
download what you have to keep.

The batch import takes PDFs only. Scans wait on the server until a person decides: invoice, other, part
of the document before, or discard. Pages can be turned, removed and put into another order, and scans can be split. The last decision, split or removed page can be undone, so a document is sent to
Paperless one or two decisions later, or when the import ends. Titles are `batch-YYYYMMDD-NNN`, numbered for
each day (time zone of the container). One person imports at a time, others can take over. After an hour
without activity the import ends; scans without a decision keep waiting. Scans can be viewed, joined and decided in any order. Agents cannot use it.

The worker handles new documents one after the other. If the model is offline, they wait. An amount
is only taken over if it is in the text of the document, but it can still be the wrong one: people
have to check it.

## Installation

1. Run Paperless-ngx 3.x with `PAPERLESS_CONSUMER_DELETE_DUPLICATES=true`, reachable only for
   SignDesk. Create a normal user and an API token for it.
2. Copy [deploy/signdesk.env.example](deploy/signdesk.env.example) to `/etc/signdesk/signdesk.env`
   (mode 600) and fill it in.
3. Create `/etc/signdesk/agents.json`, `[]` if there are no agents. It must be readable for user
   1000 of the container.
4. Copy [deploy/signdesk.container](deploy/signdesk.container) to `/etc/containers/systemd/`, then
   `systemctl daemon-reload && systemctl start signdesk`.
5. Put an HTTPS proxy in front (the login cookie needs HTTPS) and allow request bodies of 50 MB.

More settings with their defaults are in [server/src/config.ts](server/src/config.ts).

Back up Paperless (database and media) and the volume `signdesk-data`.

## Scanner

A network scanner can send its PDFs straight into the batch import. This was written for the Epson
ES-580W, which uploads by WebDAV. Set `SCANNER_PASSWORD` (at least 12 characters) and restart
SignDesk; without it, `/scan/` does not exist. The user name is always `scanner`. This login can only
deliver scans: it cannot read or list anything and does not work for the API.

Scans wait in the batch import, also when nobody has it open. The scanner gets a success message only
after the scan is stored. Files that are not PDFs or are larger than `MAX_FILE_SIZE_MB` (50) are
refused, and the scanner reports an error. `/scan/` is not a general WebDAV server: it only answers
the requests that the scanner needs.

The HTTPS proxy must let the methods `LOCK` and `UNLOCK` through and allow request bodies of 50 MB.
Set `TRUST_PROXY`, otherwise wrong passwords from any client can block the scanner for a minute.

In the Web Config of the scanner, add a contact under Scan > Contacts:

| Field | Value |
|---|---|
| Type | SharePoint(WebDAV) |
| Connection | HTTPS |
| Save to | `https://<host>/scan/` |
| User name, password | `scanner` and `SCANNER_PASSWORD` |
| Proxy server | Do not use |
| Certificate Validation | On |

The scanner must trust the certificate of the HTTPS proxy. If it comes from an internal CA, import the
certificate of that CA into the scanner first.

Switch "skip blank pages" off in the scanner if you want to use "Alle 2 Seiten trennen": a missing
back page would shift all the pages after it. About 40 sheets scanned on both sides fit into 50 MB.

## Agents

```json
[{ "name": "bookkeeper", "keySha256": "<sha256 of the key>", "rights": ["read", "upload", "edit"] }]
```

Create a key with `openssl rand -hex 32` and its hash with `printf %s "$KEY" | sha256sum`. Restart
SignDesk after changes.

| Right | Allows |
|---|---|
| `read` | Search, read and download |
| `upload` | Add documents |
| `edit` | Change name, type, date and amount, merge, split |
| `stamp` | Put stamps, dates and remarks on pages |
| `sign` | Put signatures on pages, only those released for agents |

Every request needs `Authorization: Bearer <key>`. Changes also need `X-On-Behalf-Of: <person>`
(percent-encoded). Both names are written to the history of the document.

| Request | Purpose |
|---|---|
| `GET /api/documents?q=&type=invoice\|other&page=` | Search. `q=135 €` finds amounts of 135 € ± 10 % |
| `POST /api/documents` | Upload, multipart: `type`, `title` (optional), then `file`; returns `task` |
| `GET /api/tasks/:task` | `working`, `done` (with `document`) or `failed` (with `message`) |
| `GET /api/documents/:id` | Details, text, translation, history |
| `GET /api/documents/:id/file` | Current PDF; `/original` for the uploaded file |
| `PATCH /api/documents/:id` | `title`, `type`, `date`, `amount` with `currency` |
| `POST /api/documents/:id/done` | `{"done": true}` or `false`, only for people |
| `POST /api/documents/merge` | `{"documents": [1, 2], "title": "..."}` |
| `POST /api/documents/:id/split` | `{"starts": [3]}`: the second part starts at page 3 |
| `POST /api/documents/:id/stamp` | `{"items": [...]}`, see below |
| `GET /api/assets` | Stamps and released signatures |

Positions and sizes are fractions of the page as displayed, from the top left corner:

```json
{"items": [
  {"kind": "text", "page": 1, "x": 0.1, "y": 0.8, "size": 0.025, "text": "Geprüft"},
  {"kind": "stamp", "page": 1, "x": 0.6, "y": 0.1, "w": 0.2, "h": 0.05, "asset": "<id>"},
  {"kind": "signature", "page": 1, "x": 0.6, "y": 0.8, "w": 0.2, "h": 0.05, "asset": "<id>"}
]}
```

## Development

Use Node 26 (`nvm install` and `nvm use` read `.nvmrc`). Run these commands
from the repository root on the machine that will run SignDesk. Vite uses
native dependencies, so reinstall after switching platforms, including
between Alpine and Debian. Keep optional dependencies enabled.

```bash
npm ci --include=optional
npm --prefix server ci --include=optional
npm run check  # build the UI and API, then run server tests
```

To run the app, start a test Paperless with Podman Compose. `setup.sh` creates
a Paperless user with the rights SignDesk needs and writes `server/dev.env`
(`--force` overwrites it). Never test with real documents.

```bash
cd dev
podman compose up -d  # Paperless on http://localhost:8000, admin / admin
./setup.sh            # SignDesk password: signdesk
cd ..
```

`podman compose down -v` in `dev/` deletes the test Paperless with all its
data. After a reset, run `podman compose up -d` and `./setup.sh --force`
in `dev/` to replace the old token. Source the new environment and restart
the API. SignDesk listens on all interfaces by default. With the shared
test password, keep port 3001 accessible only to trusted clients.

To use another test Paperless instead, configure `server/dev.env` from
`deploy/signdesk.env.example`, without `AGENTS_FILE`, and with
`COOKIE_SECURE=false` for local HTTP.

```bash
# Terminal 1, from the repository root
cd server
set -a; . ./dev.env; set +a
npm run dev  # API on port 3001

# Terminal 2, from the repository root
npm run dev  # http://localhost:5173
```

With the API running, `node dev/seed.mjs` adds synthetic invoices and other
documents in several languages and currencies, stored as if the worker had
read them (amounts, made-up exchange rates, translations). Rerun the command
after an interruption to fill in missing fields. It only updates
unique title matches uploaded by `Testdaten`.

For the Japanese and Chinese invoices, install `fonts-droid-fallback` on
Debian or Ubuntu with `sudo apt install fonts-droid-fallback`. Alternatively,
run `CJK_FONT=/path/to/font.ttf node dev/seed.mjs` with a CJK font in TTF
or OTF format. Without a font, the script skips these two invoices.

Image: `podman build -t signdesk .`
