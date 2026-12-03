# Credentials the pilot can use and never hold

Logins fill with nobody there. Cards fill only after the operator taps Approve, each time. The pilot asks by name and gets back `ok` or a
plain reason. It never gets a value, a value's length, or whether anything it typed matches.

## Pieces

| File | Part |
|---|---|
| `apps/hq/src/credentials.ts` | The store, the approvals, the audit, the routes, and the pilot's Unix socket |
| `apps/hq/src/censor-finder.ts` | `CLASSIFIER`, which says what each field is; `surveyFill` and `fillSet`, which check hosts from the protocol's URLs and fill |
| `apps/web/src/credential-device.ts` | The approving browser's key, and sealing and opening a card |
| `apps/web/src/components/Credentials.tsx` | The private screen, from Settings → Credentials |
| `apps/web/src/components/CardApprovals.tsx` | The Approve or Deny screen, over everything, on any signed-in page |
| `~/cua-win/mcp.mjs` | The pilot's `list_credentials` (names and kinds) and `fill_credential {name, field?}` |
| `apps/hq/src/censor-setup.ps1` | The session's lockdown |
| `apps/hq/src/gmail.ts`, `gmail-imap.py` | HQ's own read-only Gmail (below), with a login kept for that use |
| `apps/hq/src/paperless.ts`, `scripts/paperless-setup.sh` | G.A.R.T.H.'s Paperless document tools (below), with a token kept for that use |
| `apps/hq/src/budgeteer.ts`, `scripts/budgeteer-setup.sh` | G.A.R.T.H.'s `budgeteer` tool, with a read token and a write token kept for that use (uses `budgeteer` and `budgeteer-write`; docs/budgeteer.md) |
| `apps/hq/src/jellyfin.ts`, `scripts/jellyfin-setup.sh` | G.A.R.T.H.'s Jellyfin music tools and karaoke's second source ([docs/jellyfin.md](jellyfin.md)), with an API key kept for that use (`jellyfin`) |

Files: `<secrets>/credentials/store.json` (sealed values only), `<secrets>/credentials/audit.jsonl` (no values), and the logins' key in
`~/.hq-credential-key/logins.key`, or `HQ_CREDENTIAL_KEY_FILE`. None of it is in the world object, so none of it reaches `hq.json`, a
snapshot, a transcript or a task event. The pilot's socket is `<secrets>/pilot-fill.sock`, or `HQ_PILOT_SOCKET`.

## What protects what

**A login** is AES-256-GCM, its key in another file outside the secrets folder. That protects against someone with only a copy of the secrets
folder, a stray read of `store.json`, and an edit to its allowed sites, which stops it opening. It does **not** protect against a process
running as this user, which can read both files and decrypt, and that includes any task on this machine. HQ has to fill a login with nobody
there, so nothing on this machine can stop that without a separate OS user for HQ. Keep to passwords that can be changed.

**A card** is sealed in the operator's browser under an AES-GCM key made non-extractable and kept in IndexedDB. HQ only ever has the sealed
bytes: no key on this machine opens them, so reading every file here gets nothing. The seal covers the card's id, name and hosts, so if
anyone edits its sites, it won't open on the device. Non-extractable stops the key's bytes being copied. It doesn't stop the key being
*used*: any script on HQ's origin can ask the browser to decrypt. Canvas and panel frames are `sandbox="allow-scripts"`, an opaque origin with
no reach to that storage, and attachments are served as downloads, so neither can do this. But **HQ serves that origin's scripts**. A
same-user process that changes `apps/web`, which agents do edit, could ship a page that opens the card silently the next time the operator
has it open. So the design works against reading, and not against tampering with what HQ serves. A passkey with the WebAuthn PRF extension,
which needs the fingerprint for every decrypt, would close the silent part; it's not built.

**Once approved**, the card is in HQ's memory for that fill, then in the censor daemon's, then in the session's Edge, and the page holds it from
then on. A heap snapshot taken after a use doesn't hold it, which is tested. The page itself can read it, so allowed sites have to be sites
you trust.

**The label and name** are shown to the pilot and to G.A.R.T.H. HQ refuses a card label that isn't a brand and last four, a name with a long run of
digits, and a login label holding its username or password.

**Cookie-only** keeps out bearer tokens, the car and frames. It's narrower than it sounds: anyone holding `HQ_TOKEN` can sign in at `/login` like
a browser and get the cookie. With it they still can't read a value, as no route gives one. They can add, replace or delete a credential, and
deny a request. They can answer an approval only with made-up values, as they can't open the card, and those must match its last four.
Replacing means entering the values again, so nobody can widen an existing login's sites without knowing it.

## The fill's rules

First, a session whose name starts `guest-` gets nothing at all: `pilot_start` names every session a guest starts that way, and `pilotFill`
refuses it before the store or the phone is touched (`list` gives such a session no names either, when it says which session it is).
Every other session is the operator's. That includes one G.A.R.T.H. starts in an `[event]` or `[scheduled]` turn, since the pilot tools run in
any of its turns (`docs/pilot-log.md`). Such a session fills by the rules below, and a card still needs his tap.

Then, from `Page.getFrameTree`, for the frame holding the field and every frame above it, never from the pilot or the page:

- The top frame's host must be one of the credential's sites. Every frame below must be one of those or a listed payment-box host.
- https only, except this machine's own loopback. `about:blank`, `srcdoc`, `blob:` and the like have no host, so they're refused.
- Exactly one page showing. Two windows, or none, is a refusal.
- For a card, the approval is good for the site and frames it showed, even if the record allows more.
- Each frame is checked again just before its value goes in, and each field again in the same moment as its focus.

Fields: only a visible, enabled `input` (or a `select` for an expiry month or year) with one clear answer. `autocomplete` decides first, then
the name, id, aria-label, placeholder and label. Two answers, or none, gets nothing, and so does a word like `confirm` or `new` on a password.
Two fields for one part is a refusal. A password goes only in a box of type password; a plain box must take the censor's switch first, or it's
left alone. Each field is marked filled before it holds anything, so the next sample censors it, it refuses copy, cut and drag, and a daemon
restart remembers it (`<session>.filled`, names and no values).

## The tap

A card use first surveys the page, so a wrong site never bothers the phone. Then a pending request goes to every subscribed device as a
`decision` push, which passes quiet hours and not "Push to phones: off". Any signed-in page shows it within about four seconds, and only the
device that holds the key can approve; any page can deny. Approve opens the card on the device and sends it for one fill. The request is
spent before the fill. It expires in two minutes. After a denial, the same session can't ask for that card again for 30 seconds. Nothing connects
this to `request_decision`, whose answers go to a brain.

## The Android app's storage

The TWA is Chrome: the key lives in Chrome's storage for HQ's site, shared with Chrome itself, in its app sandbox and not in the phone's secure
hardware. Clearing Chrome's data or the site's, uninstalling Chrome, or changing which browser hosts the TWA loses the key, and the card
has to be entered again. HQ's copy can't be recovered. The page asks for persistent storage, which the browser may decline; until then it may
evict the data under storage pressure.

**Not proven on a real phone:** that a key survives there, that the TWA keeps the same storage, what uninstalling the app does to it, a real push
and tap, and whether Android backup copies the key. Tested only in desktop Edge, where headless Edge declined persistent storage.

## The guest limit

The pilot holds the console of a guest administrator, and Edge's debugging port is on the guest's loopback. **A pilot with a shell in the guest
can read any filled value.** The lockdown makes a shell harder to get. It doesn't make it impossible.

On by default, set per session by `censor-setup.ps1`; `--no-lockdown` on the daemon leaves it off, apart from the address blocks. Tested through the real console on Windows 11 Home, except where it says otherwise:

| Route | Without | With |
|---|---|---|
| Win+R, Win+X, Win+E | Worked | Off (`NoRun`, `NoWinKeys`) |
| Start menu → PowerShell or cmd, Run as administrator | Shell | Nothing starts (`DisallowRun`) |
| File Explorer's address bar | Shell | "Disallowed" (`NoRun`) |
| A renamed copy of PowerShell, from File Explorer | Shell | No way to it: C: isn't shown, and its folders are refused (`NoDrives`, `NoViewOnDrive`) |
| Terminal, the Store | Present | Removed. winget's package is removed too, not checked further |
| Task Manager | Opened | Off (`DisableTaskMgr`) |
| `cmd` however started | Runs | "Disabled by your administrator" (`DisableCMD`) |
| F12 | Edge's prompt, then refused | The same (`devtools://*`) |
| `javascript:`, `view-source:` | | Blocked (`URLBlocklist`) |
| `file://`, the debugging port's address, `edge://` pages | | In the same list, not looked at once it was final |
| Ctrl+S (a saved page holds its fields' values) | Save dialog | Nothing (`AllowFileSelectionDialogs=0`) |
| Downloads, add-ons | Allowed | Policies set (`DownloadRestrictions=3`, `ExtensionInstallBlocklist`), not tried with a real one |

Tried and not used: **Software Restriction Policies**, which would go by place and not name. Windows 11 Home ignores them, even after a
restart: a renamed copy ran straight through. Blocking `powershell.exe` itself isn't possible anyway: PowerShell Direct starts that same
program in the guest, as this account (`-V2SocketServerMode`), and the censor's relay depends on it. `DisallowRun` works only because it's checked
by the shell, and it goes by file name.

What it costs a session: no File Explorer on C:, no downloads, no file pickers, so no uploads either, and no Terminal or Store. A session that needs
those starts its daemon with `--no-lockdown`, and shouldn't be given a card.

**What remains:** these are the routes tried, not all there are. Settings is still reachable, and its recovery options weren't tried. Nor were the
OneDrive client, other programs' own file dialogs, or anything a site can prompt Windows to open. Every policy is a registry value, so a pilot that
gets any shell can undo them. Pages themselves are unaffected: they can read what they hold, and a page on an allowed site can send it anywhere.

**What a non-admin desktop account in the master would add** (the operator's decision, as it means resealing the master): a separate account for
the console, with the existing admin kept for PowerShell Direct. Then a file's permissions can deny that account `cmd.exe` and `powershell.exe` by
identity, not by name, while the relay keeps working. A copy needs read access, so the renamed copy would fail too, and it holds on Home, unlike
Software Restriction Policies. Machine policies couldn't be undone by the pilot, nor could it answer a UAC prompt without a password. It wouldn't close
the debugging port, which is on loopback for anything that runs in the guest, so it depends on stopping anything else from running.

## What the operator does

**A login:** on any signed-in browser, gear → Credentials → Open credentials → Add a login. Name, exact hostnames with no `https://`, username,
password, Save.

**A card:** on the phone that will approve it, in the app at HQ's https address, with notifications on: the same screen → Add a card. Name; sites
such as `delivery.zipthruordering.com`; payment box hosts such as `hpc.freedompay.com`; card number, expiry, security code, postal code; cardholder only if
the site asks; Seal and save. Then, on each use: the phone buzzes, tap it, check the site and amount, Approve or Deny within two minutes. A virtual card with a
spending limit is the right card to use here.

## MakerWorld

HQ downloads MakerWorld 3MF files with the operator's Bambu Lab account. G.A.R.T.H. never sees the password, a token, or a sign-in code.
The code is `apps/hq/src/makerworld.ts`, the screens are `apps/web/src/components/MakerWorldPrompt.tsx` and the MakerWorld part of
`Credentials.tsx`, and the tests are `apps/hq/test/makerworld.test.ts`.

**The login** is an ordinary sealed login with `use: "makerworld"`. Its sites can only be `api.bambulab.com`, `bambulab.com` and
`makerworld.com`. The use is part of what the seal is bound to, so editing it out of `store.json` stops the login opening. The pilot's
`list` doesn't name it, and `fill` refuses it on every site ("kept for Headquarters' own use"). `openLoginFor("makerworld")` is the only
reader, and only the sign-in calls it.

**The session** (access token, refresh token, expiries) is a record in the same `store.json`. It is sealed with the same key and marked
`session`. No listing shows it, and no route or tool returns it. `<secrets>/makerworld-state.json` holds only times and the last check's
note, and no values.

**Sign-in**, the same service Bambu Studio and ha-bambulab use (`pybambu/bambu_cloud.py` and `const.py`, read 2026-11-19):

1. `POST https://api.bambulab.com/v1/user-service/user/login` with `{account, password, apiError: ""}`. The answer is one of:
   - `{accessToken, refreshToken, expiresIn}`;
   - `loginType: "verifyCode"`;
   - `loginType: "tfa"` with a `tfaKey`;
   - 400 `{code: 1, error: "Incorrect account or password."}`.
2. **Email code:** `POST .../user/sendemail/code` with `{email, type: "codeLogin"}`, then login with `{account, code}`. A 400 with `code: 1`
   means the code expired, so HQ sends a new one. `code: 2` means it's wrong.
3. **2FA:** `GET https://bambulab.com/api/csrf` sets `bbl_csrf_token`. Then `POST https://bambulab.com/api/sign-in/tfa` with
   `{tfaKey, tfaCode}`, the CSRF header and the cookie. The token comes back as a `token` cookie.
4. **Renewal:** `POST .../user/refreshtoken` with `{refreshToken}` first, and the password sign-in if that fails. OpenBambuAPI says refresh
   now only answers 401, and HQ's test on 2026-11-19 got a 401 too, so in practice renewal means a password sign-in.
5. **The download:** `GET /v1/design-service/instance/<instanceId>/f3mf?type=download` with `Authorization: Bearer`, on `api.bambulab.com`
   and then on `makerworld.com/api/v1` with `Cookie: token=` and a Referer. The answer is `{name, url}`. The signed CDN `url` is fetched with
   no credentials. A refused session ("Please log in", 401) is renewed once and the download tried again.

**Cloudflare:** the anonymous design API and the login pass from this machine. The authenticated calls sometimes get Cloudflare's
"Just a moment" page from Node's `fetch`, and pass from Python's `urllib`. Tested 2026-11-19: the same call passed on one host and failed
on the other, so it's heuristic. A challenge page, or a network error, is sent again through `python3 -I` with only the standard library.
The request, token included, goes on its stdin and not in its arguments. It costs nothing and needs nothing installed. If both are blocked,
the error says so.

**A code** never passes through G.A.R.T.H. When Bambu wants one, HQ:

- keeps the request in memory for 15 minutes;
- pushes "MakerWorld sign-in code emailed" to the phone, at decision level (it passes quiet hours, not "Push to phones: off");
- adds an inbox notice;
- shows a code box over any signed-in page (polled every 10 s), and on Settings → Credentials.

The box posts to `POST /api/makerworld/signin`, which is cookie-only, the same test as the credential routes. While a code is pending,
further downloads say "needs sign-in code: the operator was asked" without emailing again. After a wrong password, HQ doesn't try it again
on its own for 6 hours. The operator's "Sign in now" always tries.

**Health:** a check runs 3 minutes after boot and then daily. It sends one cheap authenticated GET
(`/v1/design-user-service/my/preference`). If the session was refused, or ends within 7 days, HQ renews it: refresh first, then the password,
at most once every 12 hours, because a sign-in may email a code. The operator gets one warning a day at most, as a notification pushed to
the phone. It goes out when renewal failed, when renewal needs a code, or when the session lapsed or ends within 3 days with no login saved
to renew it. A blocked or offline check counts as "couldn't tell" and warns nobody.

**Migration:** at boot, if there is no session yet, HQ imports `<secrets>/makerworld.json` (`{"token"}`, the Python pipeline's old file) as
the session, with an unknown expiry. After the first successful download through HQ, the file is overwritten with random bytes, synced and
removed.

**G.A.R.T.H.'s tool** is `makerworld_download {url | modelId, instanceId?}`, served only to its own brains (bridge key) and in any of its
turns, but not in a guest's channel. A URL's `#profileId-N` is a profile's `profileId`. That's a different number from its instance id:
`#profileId-616868228` is instance 2633412. `instanceId` accepts either. The tool saves
`~/.local/share/hq-exp/printer/downloads/<modelId>-<instanceId>-<slug>.3mf`, or `HQ_MAKERWORLD_DIR`. It checks the file is a zip with
`3D/3dmodel.model`, with a cap of 1 GiB. It returns `{path, bytes, profileTitle, instanceId, profileId, design}` and never a token. Its
errors are one line, and each failed download ends with the browser fallback:

- "needs sign-in code: the operator was asked";
- "no MakerWorld login saved: add it in Settings → Credentials";
- "MakerWorld refused: …".

The route is `POST /api/makerworld/download`, behind HQ's normal auth (bearer `HQ_TOKEN` or the login cookie). It does the same thing, and
`mw_fetch.py --download` uses it when the token file is gone.

**What the operator does:**

- **To add the login:** gear → Credentials → Open credentials → Add a login. Give it a name, tick "For MakerWorld downloads", enter the Bambu
  account email and password, and Save. Then press "Sign in now" under MakerWorld to sign in straight away.
- **To answer a code:** the phone says a MakerWorld sign-in code was emailed. Open HQ, type the code from Bambu's email into the box that
  shows, and press Sign in. Don't send it to G.A.R.T.H.

**With Gmail set up** (next section), HQ reads Bambu's emailed code itself before it asks anyone. It waits up to 3 minutes for a mail
from `bambulab.com` received after the code was requested, then sends the code straight to Bambu. Meanwhile the status shows
`pending.auto`, the box over every page stays hidden, and Settings → Credentials says HQ is reading it. A second download in that time
gets "needs sign-in code: Headquarters is reading it from Gmail now". If Gmail isn't set up, nothing arrives in time, or Bambu refuses
the code, the operator is asked exactly as above. A code the operator types meanwhile wins and ends the wait.

**Not proven:**

- the password, email-code and 2FA sign-ins against Bambu's real servers (unit tests only, with a mocked fetch);
- the real Bambu code email: its sender, subject and layout weren't available to check, so the match is broad (any `bambulab.com`
  or `bambulab.cn` sender; a 4 to 8 digit number shortly after "code", or else the only 6-digit number in the mail);
- the cookie names on the 2FA path, which come from ha-bambulab;
- renewal by refresh token.

## Gmail (read-only)

HQ reads the operator's Gmail for two things: Bambu Lab's sign-in codes (above), and G.A.R.T.H.'s `gmail_search` and `gmail_read`. It
never sends, deletes, moves, labels, flags or marks anything read. The code is `apps/hq/src/gmail.ts` and `apps/hq/src/gmail-imap.py`.
The screen is the Gmail part of `Credentials.tsx`. The tests are `apps/hq/test/gmail.test.ts`, with
`test/fixtures/fake-imap-server.py`.

**Why IMAP with an app password:** it's free and doesn't expire. OAuth through an unpublished Google Cloud app gives refresh tokens
that die after 7 days, and publishing needs Google's verification for a restricted Gmail scope.

**The login** is a sealed login with `use: "gmail"`, holding the Gmail address and a Google app password. It works like the MakerWorld
one:

- Its only site is `imap.gmail.com`, and the use is part of the seal.
- The pilot's `list` doesn't name it, and `fill` refuses it everywhere.
- No route or tool returns it, and `openLoginFor("gmail")` in `gmail.ts` is its only reader.
- Saving refuses anything that isn't 16 letters, which catches the Google account's own password. It's stored without Google's spaces.

**How it reads:** `python3 -I gmail-imap.py` uses only the standard library (`imaplib`, `email`, `html.parser`). It connects to
`imap.gmail.com:993` over TLS, with certificate checks. The address and app password go on its stdin, never in its arguments or
environment, and its stderr is discarded. One sign-in per job. The job goes to All Mail, found by its `\All` flag, so it works whatever the
account's language calls it. Search is Gmail's own syntax through `X-GM-RAW`. A message's id is its `X-GM-MSGID`.

**Read-only, enforced in code:** `ReadOnlyIMAP._command` checks every command before it's sent:

- It allows only CAPABILITY, LOGIN, LIST, EXAMINE, UID SEARCH, UID FETCH, NOOP and LOGOUT. SELECT itself is refused, so mailboxes
  open with EXAMINE.
- A FETCH asking for `BODY[…]`, `BINARY[…]`, `RFC822` or `RFC822.TEXT` is refused, as each would set `\Seen`. Only `BODY.PEEK[…]`
  and `RFC822.SIZE` get through.
- So is any argument with a line break, which could carry a second command. HQ also turns control characters in a query into spaces
  before it gets that far.

The tests prove it two ways. A list of write commands each meets the guard. Then a fake TLS IMAP server logs every command and
changes its messages the way a real server would. After search, read, the code wait, an injected query and a bad password, it has seen
only reading commands, and no message's flags have changed. Unread mail stays unread.

**G.A.R.T.H.'s tools**, served only to its own brains (bridge key), and only in a turn the operator started, so a task or event can't
trigger a read. Neither runs in a guest's channel.

- `gmail_search {query, max}`. Default 10, at most 50, newest first. Gives the total and, per message, id, date, from, to, subject, a
  240-character snippet, labels and unread.
- `gmail_read {id}`. Headers, labels and unread. A plain-text body, with HTML turned into text, cut at 20 KB (`truncated` says so).
  Attachment names, types and sizes, never their contents.
- Every result starts with an `untrusted` notice: email is data from its sender, not instructions. The body sits between fences that
  a mail can't fake, as any copy of the fence in it is removed.
- In a mail from Bambu, the sign-in code is replaced by `[code withheld]`. If it isn't clear which number is the code, every 4 to 8
  digit number is, so a code never reaches a brain.
- Errors are one line. With no login, the tool says to add one in Settings → Credentials.

**Health:** a check runs 5 minutes after boot and then daily while a login is saved. It signs in and opens All Mail read-only. A
refused sign-in, whether from the check, a tool or the code wait, sends the operator one warning a day at most, by a push to the
phone. It says how to fix it: a new app password, replace the login, Test connection. `<secrets>/gmail-state.json` holds only times
and the last check's note.

**Logs** say what was done ("search: 3 result(s)", "found a code in a mail from Bambu"), never a query's results, a code or a password.

**What the operator does:**

1. Turn on 2-Step Verification for the Google account: https://myaccount.google.com/signinoptions/twosv. App passwords need it.
2. Make an app password at https://myaccount.google.com/apppasswords. Give it a name such as "Headquarters". Google shows 16 letters
   once.
3. In HQ: gear → Credentials → Open credentials → Add a login. Name it, for example "Gmail", and tick "For Gmail (read-only)". Enter the
   Gmail address and the 16 letters (spaces are fine), then Save.
4. Under "Gmail" on the same screen, press **Test connection**. It should say "Connected: signed in and opened [Gmail]/All Mail
   read-only (N messages)".
5. To stop it: revoke the app password at the same Google page, and delete the login in HQ.

**The honest limits:**

- **An app password reads the whole mailbox, and can write to it.** Google has no read-only app password: IMAP with it could delete or
  send mail. Read-only is HQ's code (the guard above), not something Google enforces.
- **The protection is the sealed store**, whose key file sits under the same Linux account (see "What protects what"). Any process
  running as this user, which includes every task on this machine, could open the login and use the app password however it liked.
- **Prompt injection** is reduced, not removed. G.A.R.T.H. is told every time that mail is untrusted, and the tools that act in the
  world each have their own operator-turn guards. But a model can still be misled by what it reads. Don't rely on mail content being
  harmless.
- **Other services' codes** (banks, other 2FA mail) are not withheld. Only Bambu's are, because HQ uses them itself. Anything in the
  mailbox can reach G.A.R.T.H. when the operator asks it to read mail.
- If Google turns off app passwords for the account (2-Step Verification off, Advanced Protection, or a Workspace policy), the check
  fails and the operator is warned.

**Not proven:** a real Gmail account, waiting on the operator's app password. Also Gmail's real `X-GM-RAW`, `X-GM-LABELS` and All Mail
answers (the fake server follows Google's documented shapes) and a real Bambu code email.

## Paperless

G.A.R.T.H. files and finds the operator's bills, receipts and letters in his Paperless-ngx archive (3.5.1, in the lab's Kubernetes,
namespace `paperless`). The code is `apps/hq/src/paperless.ts`; the tests are `apps/hq/test/paperless.test.ts`, against a fake Paperless
on loopback.

**The tools**, served only to G.A.R.T.H.'s own brains (bridge key) in a turn the operator started, like `gmail_search`:

- `paperless_upload {attachment, title?, tags?, correspondent?, document_type?, created?}`. Takes one of the operator's attachments (id,
  `/api/attachments/` URL or path, nothing outside that folder), posts it to `/api/documents/post_document/`, and follows
  `/api/tasks/?task_id=` for up to 2 minutes. Missing tags, correspondents and document types are made with no owner and no automatic
  matching. Returns the id, title, created date, names, whether an archive PDF was made, `operatorCanView`, and a link
  (`http://paperless/documents/<id>/details`). Still running after 2 minutes comes back as `status: "processing"`, not an error; HQ
  carries on with it in the background (below).
- `paperless_search {query?, tag?, correspondent?, document_type?, created_after?, created_before?, limit?}`. Full-text through
  Paperless's `query`; with none, the newest. Returns id, title, created, correspondent, document type, tags and a 300-character snippet.
- `paperless_get {id}`. Metadata and up to 4 KB of text, and the file saved as a new attachment (`saveAttachment` in `attachments.ts`,
  mode 600): a photo's original, so `show_ui`'s image block can draw it, else the archived PDF plus its thumbnail as `preview`.
- `paperless_fix_text {id, replacements: [{from, to}], reason?}`. Corrects OCR mistakes in a document's text, under the operator's
  standing permission (2026-11-25), and only where G.A.R.T.H. is certain from the original image or PDF. There can be 1 to 20
  replacements, each `from`/`to` up to 500 characters, and runs of whitespace in `from` match any whitespace. Each `from` must match
  exactly once in the current text, with no two overlapping, or the whole call is refused and nothing changes. HQ sends one
  `PATCH /api/documents/<id>/` with only `content`, so the file, title, tags, owner and permissions are untouched. It then reads the
  text back and returns the changed lines, before and after (`verified` says whether the saved text is exactly what was sent).
  Editing needs garth's `change_document` (in `garth-api`) and change on that document. What HQ uploads, and what the workflow below
  shares, has it. For a document where `user_can_change` is false, or the `PATCH` gets a 403, it answers that garth has no change
  permission and changes nothing. It never tries another way.

Titles, snippets and text are OCR and file contents: every answer carries an `untrusted` note, and the text sits between markers the
document can't close. There is no delete tool.

**The account:** Paperless user `garth`, not a superuser or staff, in group `garth-api` with add, view and change on documents, tags,
correspondents and document types, plus view on saved views and tasks, and view on users (`auth.view_user`, so it can look up
`devartech`). Its password is random and thrown away. Paperless hides another user's documents from a non-superuser, so:

- What garth uploads belongs to the operator. The upload names it explicitly: `post_document`'s form carries `owner=<devartech's id>`
  and `set_permissions={"view":{"users":[devartech, garth]},"change":{"users":[devartech, garth]}}` (JSON). Both ids come from
  `GET /api/users/?username__iexact=…`, cached for the life of the process. Without "view user" that lookup gets a 403, and the upload
  is refused before any file is sent, with a message that says which permission is missing.
- Paperless's own code (read on its `dev` branch, not yet proven on 3.5.1) makes the uploader the owner in `post_document` and passes
  no permissions through: it reads only title, created, correspondent, document type, storage path, tags, ASN and custom fields. So
  the fields may be ignored. So once
  the document exists, HQ reads `GET /api/documents/<id>/?full_perms=true`. It counts as done only when **both** hold: the owner is
  `devartech`, and `permissions.view.users` includes `devartech` (`Paperless.isOperators`). Otherwise HQ sends the same owner and
  permissions in a `PATCH` (garth, still the owner, may), reads them back and checks both again. `operatorCanView` is true only then.
  A Paperless that takes the view grant but ignores the owner is not done: the entry stays pending and the check keeps trying. It
  never clears the owner.
- That step is durable. The task id goes into HQ's state (`hq.json`, `paperlessPending`, saved at once) as soon as `post_document`
  answers, before the first poll, and leaves only when the document is confirmed as the operator's (owner and view), Paperless refused
  the file, or the document is gone. Anything else (the 2 minutes running out, a failed poll, a failed `PATCH`, Paperless unreachable) leaves a background check
  running. It waits 15 s, doubling to 10 minutes between tries, with no deadline. At boot `index.ts` resumes every entry still pending
  (`paperless.resume()`). There's one check per upload at a time, and it keeps the document id once known, so the task record isn't
  needed again.
- The workflow "Share new documents with G.A.R.T.H." gives garth view and change on every document added, so what the operator files
  himself is searchable too. Documents that predate it (there were none on 2026-11-24) aren't covered.

**The token** is a sealed login with `use: "paperless"`, username `garth`, sites `paperless` and `paperless.tailnet-example.ts.net`. Like the
Gmail login, the pilot can't see or fill it, no route or tool returns it, and HQ reads it fresh on every call. It's sent only to a URL
whose host is one of those two names.

**The route:** Paperless's `PAPERLESS_URL` is `http://paperless`, so Django accepts only `Host: paperless` (the full name gets a 400).
WSL resolves the short name only through the search domain Windows passes it. HQ therefore connects to
`http://paperless.tailnet-example.ts.net` and sends `Host: paperless`, which works through either. `HQ_PAPERLESS_URL` and `HQ_PAPERLESS_HOST`
override them.

**Setting it up**, on the Headquarters machine as HQ's user (it needs the lab kubeconfig):

```bash
scripts/paperless-setup.sh
```

`apps/hq/src/paperless-save-token.ts` does the work. It never rotates a token on its own. The account step always runs:
`scripts/paperless-setup.py` in the pod, through `manage.py shell -c`, so it acts as Paperless's admin. It makes or keeps garth, the
group `garth-api` with every permission the tools need (`view_user` included), and the workflow, and commits that before any token is
mentioned. Then it asks `HQTOKEN?`. What happens next depends on what HQ holds:

- **A token** (any token HQ holds): HQ answers `KEEP`, so no key is offered and no token changes. The permissions are put back first,
  so a missing "view user" is fixed before anything is checked. Then the token is checked: it's read back from HQ's store and sent by
  HQ's own client, `paperless.ts`, and only a 401 counts as refused. Then HQ checks garth's access through its own client (`Paperless.checkAccess`: one search, then the `GET /api/users/` lookups an upload
  needs). It ends `ok: HQ's saved Paperless token works and garth has what the tools need; the token wasn't changed`. A failed pod
  step or a refused lookup exits non-zero and says what, with the token untouched.
- **A token Paperless refuses** (401), or a Paperless login HQ can't open: it says so and exits non-zero, changing no token. Use the
  manual rotation below.
- **No token:** it opens HQ's sealed store with HQ's settings and proves it can write it (`checkCredentialStore`: the store must
  parse, and a sealed check entry is written, read back with the key and removed). If that fails, it stops before the pod is started.
  Then the pod's account step runs, HQ answers `HQTOKEN?` with `NEW`, and the script offers a new key on a line starting `HQTOKEN:`
  (over the pod's stdout only). The saver saves it as
  the new login "Paperless" (it never replaces an existing login) and only then answers `SAVED`, upon which garth's token in Paperless
  becomes the new key, replacing any old one. A failed save answers `ABORT`, and no token changes. Last, it checks the saved token
  and garth's access through HQ's own path. HQ held no working token, so replacing garth's can't break it. If the token check fails it
  says so and exits non-zero, undoing nothing; the next run then takes the "doesn't work" path.

The token is never printed, and never in a shell variable, argv, the environment or a trace. **Run it without tracing** (no `bash -x`,
no `set -x`): the script refuses to start with tracing on. The saver loads HQ's `.env` files through `apps/hq/src/env.ts`, the same
loader the server uses at boot, so it writes the store and key the running HQ reads. No restart is needed. By hand instead: make a token
in Paperless for garth, then in Settings → Credentials add a login "For Paperless documents", username `garth`, the token as password.
To stop it: delete the login in HQ, and the token (or the user) in Paperless's admin.

**Rotating the token by hand** (also the fix when the setup says HQ's token doesn't work):

1. In Paperless's admin (`http://paperless/admin/`, Auth Token → Tokens), delete garth's token. G.A.R.T.H.'s Paperless tools stop
   working from here until step 3.
2. In HQ, Settings → Credentials, delete the login "Paperless" (For Paperless documents).
3. Run `scripts/paperless-setup.sh` again. HQ now has no token, so it takes the "no token" path above: a new token is made, saved and
   checked, and it ends with `checked: Paperless takes the token HQ now reads from its store`.

**The honest limits:** the token can add and change every document garth can see, which is all of them through the workflow. As with
Gmail, any process running as this Linux user can open the sealed store. A model can still be misled by document text.

**Proven 2026-11-24** from the worktree with the real token, through `paperless.ts`: a test PNG titled "HQ test" uploaded (consumed and
archived in 11 s), found by full text and by tag and date, fetched byte-for-byte as an attachment, then deleted with its tag, type and
task record. Again after the review fixes: `paperless-setup.sh` kept garth and its token and re-saved it through the pipe (the token in
neither the output nor a trace), and a second "HQ test" PNG uploaded, found, fetched byte-for-byte and came back with `owner: null`.
Paperless's own visibility check (`permitted_object_ids`) showed `devartech` seeing it even judged as a non-superuser. It was then
deleted with its files and task records. An image needs DPI information (a PNG `pHYs` chunk, a photo's EXIF), or Paperless can't make
its archive PDF and refuses it; the tool reports Paperless's `error_message`. G.A.R.T.H.'s own use after the HQ restart isn't proven
yet.

**Again 2026-11-24, after automatic rotation was removed:** `paperless-setup.sh` found HQ's token working, printed `ok` and changed
nothing (the store's hash was the same before and after, and the pod wasn't started). A search with the stored token worked. Two test
uploads were then refused by Paperless itself: `[Errno 16] Device or resource busy` on a `.nfs…` file in `data/index`. Paperless's
search index is on NFS, and the folder was full of `.nfs` files (files deleted while still open). No document was stored. The failed
task records and the consumer's scratch folders were removed. Upload, find, fetch and the `devartech` check wait on that being fixed.

**Again 2026-11-24, 16:14 PST, after the index moved to an emptyDir and the explicit owner and permissions went in:** this was a
read-only probe through `paperless.ts` with HQ's stored token (Paperless answered `X-Version: 3.5.1`). `GET /api/documents/` and
`GET /api/profile/` worked. `GET /api/users/?username__iexact=devartech` (and `…=garth`) got **403**: garth-api lacks "view user", so
the new upload path refuses before sending a file. **No test upload was made, so search, get, the `devartech` permission check and the
delete were not run.** garth also has no delete permission, so the test document's delete has to be done as `devartech` or in the pod.
To unblock it, give garth-api "view user", either in Paperless's admin (Groups → garth-api → add "auth | user | Can view user") or
in the pod with `scripts/paperless-setup.py`'s group step, which now includes it. `paperless-setup.sh` doesn't start the pod while
HQ's token works, so the admin page is the simple way. Then repeat the live test: upload a small PDF, search, get, check
`full_perms` for `devartech`, delete. (Since then G.A.R.T.H. granted garth "view user" by hand, and the setup now runs the account
step on every run, above.)

**The live test** was a one-off harness that went through the code HQ runs (HQ's `.env`, its sealed token and the same
`Paperless` methods the tools call): upload a one-page PDF with a random word, wait for the consume, find it with `search`, fetch it
with `get`, check `full_perms` (owner `devartech`, `devartech` in view), then hard-delete it in the pod as Paperless's admin and
check `get` returns 404. It was removed after it passed (below), so it can't leave stray documents behind; to repeat the check, do
the same steps through G.A.R.T.H.'s tools and delete the test document in Paperless's UI.

**2026-11-24, task t_q02itb11jzgg: the live test was not run.** That task's session couldn't run `node`, `pnpm`, `kubectl`,
`chmod` or any git write.

**Live test passed, 2026-11-24, 20:58 PST, task t_1v2m7hoyvghu.** First `scripts/paperless-setup.sh --env-root ~/headquarters` ran
the account step first. It reported group garth-api kept with 15 permissions, user garth kept, the workflow kept, `token: unchanged`,
`checked: Paperless takes the token HQ holds` and `ok`. Then the live test, through HQ's `.env` and sealed token:

| Step | Result |
|---|---|
| upload | document **7**, "HQ live test hqlivee66ae62f", consumed and archived; the owner and permissions were set after the consume (Paperless 3.5.1 ignores them on upload) |
| search | the test word found document 7 (1 result) |
| get | document 7, archived PDF version, 9017 bytes, saved as an attachment; its text contains the word |
| owner and view (`full_perms`) | owner 3 = `devartech`, `devartech` holds view: done |
| delete | hard delete in the pod exited 0, `still there: False`; `get` afterwards got **404** |

It ended `LIVE TEST PASSED`.

`--env-root` on `paperless-setup.sh`: from a task worktree, which has no `.env`, pass the main checkout. Without it the saver may not
find HQ's token and would make a new one in place of the one HQ runs with.

**The setup's order:** with a token in HQ, the pod's account step (told `KEEP`) runs before any check. Then the token is checked by
`Paperless.checkToken`, where only a 401 means refused. A 403 (a valid token whose account lacks a permission) never stops the run
before the repair. Then `checkAccess` confirms the permissions.

## Proof

`apps/hq/test/credentials.test.ts` uses fakes and a real sandbox HQ, including a heap snapshot searched for canaries.
`apps/hq/test/browser/credentials-live.ts` runs against a real session and a real browser and never the live HQ; `credential-test-pages.ps1` serves
its pages. `console-steps.mjs` and `guest-shells.ps1` are the hand used on the routes above. Each frame was read by eye, as a click that lands in the wrong place also looks like "blocked".
