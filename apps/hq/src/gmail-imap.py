"""
Read-only Gmail over IMAP, for Headquarters (apps/hq/src/gmail.ts, docs/credentials.md "Gmail").

Run as `python3 -I gmail-imap.py`, standard library only. One JSON request on stdin, holding the address and app password, and
one JSON answer on stdout. Nothing secret is ever in the arguments, the environment, stderr or the answer.

Read-only by construction: ReadOnlyIMAP refuses, before it reaches the socket, any command that isn't in READ_COMMANDS (no
SELECT, STORE, COPY, MOVE, EXPUNGE, APPEND, CREATE, DELETE, RENAME, SUBSCRIBE, IDLE...), any UID command but SEARCH and FETCH,
any FETCH item that sets \\Seen (BODY[...], BINARY[...], RFC822, RFC822.TEXT: only BODY.PEEK[...] and RFC822.SIZE are used),
and any argument holding a line break, which could smuggle a second command. Mailboxes are opened with EXAMINE.
"""

import datetime
import email
import imaplib
import json
import re
import socket
import ssl
import sys
import time
from email import policy
from html.parser import HTMLParser

READ_COMMANDS = {"CAPABILITY", "LOGIN", "LIST", "EXAMINE", "UID", "NOOP", "LOGOUT"}
UID_COMMANDS = {"SEARCH", "FETCH"}
SETS_SEEN = re.compile(r"BODY\[|BINARY\[|RFC822(?!\.SIZE)", re.I)
BODY_CAP = 20_000
SNIPPET_BYTES = 32_768
FULL_CAP = 40 * 1024 * 1024


class ReadOnlyRefused(Exception):
    pass


def _s(x):
    return x.decode("utf-8", "replace") if isinstance(x, (bytes, bytearray)) else str(x)


def check_command(name, args):
    """Raises unless this command only reads. Called for every command imaplib sends."""
    name = _s(name).upper()
    if name not in READ_COMMANDS:
        raise ReadOnlyRefused(name)
    for a in args:
        if a is not None and re.search(r"[\r\n\x00]", _s(a)):
            raise ReadOnlyRefused("line break in an argument")
    if name == "UID":
        sub = _s(args[0]).upper() if args else ""
        if sub not in UID_COMMANDS:
            raise ReadOnlyRefused("UID " + sub)
        if sub == "FETCH" and SETS_SEEN.search(" ".join(_s(a) for a in args[2:] if a is not None)):
            raise ReadOnlyRefused("a FETCH that would mark mail read")


class ReadOnlyIMAP(imaplib.IMAP4_SSL):
    def _command(self, name, *args):
        check_command(name, args)
        return super()._command(name, *args)


def quote(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def clean_query(q):
    return re.sub(r"[\x00-\x1f\x7f]+", " ", str(q or "")).strip()[:500]


# ── text ──

class _Text(HTMLParser):
    BLOCK = {"p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "section", "article", "blockquote", "hr", "ul", "ol"}
    SKIP = {"script", "style", "head", "title", "noscript", "template"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.skip = 0
        self.href = []

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag in self.BLOCK:
            self.out.append("\n")
        if tag == "a":
            self.href.append(dict(attrs).get("href") or "")
        if tag == "td":
            self.out.append(" ")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCK:
            self.out.append("\n")
        if tag == "a" and self.href:
            h = self.href.pop()
            if h.startswith(("http://", "https://")) and len(h) < 300:
                self.out.append(" <" + h + ">")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def html_to_text(h):
    p = _Text()
    try:
        p.feed(h)
        p.close()
    except Exception:
        pass
    return tidy("".join(p.out))


def tidy(t):
    t = t.replace("\r\n", "\n").replace("\r", "\n").replace(" ", " ")
    t = re.sub(r"[ \t\f\v]+", " ", t)
    t = re.sub(r" *\n *", "\n", t)
    return re.sub(r"\n{3,}", "\n\n", t).strip()


def part_text(part):
    try:
        return part.get_content()
    except Exception:
        raw = part.get_payload(decode=True) or b""
        return raw.decode(part.get_content_charset() or "utf-8", "replace") if isinstance(raw, bytes) else str(raw)


def parse_message(raw, want_attachments=True):
    msg = email.message_from_bytes(raw, policy=policy.default)
    plain, html, attachments = [], [], []
    for part in msg.walk():
        if part.is_multipart():
            continue
        ctype = part.get_content_type()
        disp = part.get_content_disposition()
        try:
            name = part.get_filename()
        except Exception:
            name = None
        if disp == "attachment" or (name and ctype not in ("text/plain", "text/html")) or (not ctype.startswith("text/") and ctype != "message/rfc822"):
            if want_attachments:
                try:
                    size = len(part.get_payload(decode=True) or b"")
                except Exception:
                    size = 0
                attachments.append({"name": name or "(unnamed)", "type": ctype, "bytes": size})
            continue
        if ctype == "text/plain":
            plain.append(part_text(part))
        elif ctype == "text/html":
            html.append(part_text(part))
    text = tidy("\n\n".join(plain)) if any(p.strip() for p in plain) else html_to_text("\n".join(html))
    h = lambda k: str(msg.get(k, "") or "")
    return {"from": h("From"), "to": h("To"), "cc": h("Cc"), "subject": h("Subject"), "date": h("Date"), "text": text, "attachments": attachments}


# ── fetch responses ──

def _flat(data):
    """imaplib's FETCH answer as (header text, literal bytes or None) per message."""
    out, pending = [], None
    for item in data or []:
        if isinstance(item, tuple):
            if pending:
                out.append(pending)
            pending = [_s(item[0]), item[1]]
        elif item is not None:
            if pending:
                pending[0] += _s(item)
                out.append(pending)
                pending = None
            else:
                out.append([_s(item), None])
    if pending:
        out.append(pending)
    return out


def _labels(text):
    m = re.search(r"X-GM-LABELS \(((?:[^()\"]|\"(?:[^\"\\]|\\.)*\")*)\)", text)
    if not m:
        return []
    names = []
    for q, atom in re.findall(r'"((?:[^"\\]|\\.)*)"|([^\s()"]+)', m.group(1)):
        n = (q.replace('\\"', '"').replace("\\\\", "\\") if q else atom).lstrip("\\")
        if n:
            names.append(n)
    return names


def _when(text):
    m = re.search(r'INTERNALDATE "([^"]+)"', text)
    if not m:
        return None
    try:
        return datetime.datetime.strptime(m.group(1).strip(), "%d-%b-%Y %H:%M:%S %z").timestamp()
    except ValueError:
        return None


def meta(M, uids):
    if not uids:
        return {}
    typ, data = M.uid("FETCH", ",".join(uids), "(UID X-GM-MSGID X-GM-THRID X-GM-LABELS FLAGS INTERNALDATE RFC822.SIZE)")
    found = {}
    for text, _ in _flat(data):
        u = re.search(r"\bUID (\d+)", text)
        if not u:
            continue
        gid = re.search(r"X-GM-MSGID (\d+)", text)
        flags = re.search(r"FLAGS \(([^)]*)\)", text)
        size = re.search(r"RFC822\.SIZE (\d+)", text)
        found[u.group(1)] = {
            "uid": u.group(1),
            "id": gid.group(1) if gid else "uid-" + u.group(1),
            "labels": _labels(text),
            "unread": "\\Seen" not in (flags.group(1) if flags else ""),
            "at": _when(text),
            "size": int(size.group(1)) if size else 0,
        }
    return found


def bodies(M, uids, partial):
    if not uids:
        return {}
    item = "BODY.PEEK[]<0.%d>" % partial if partial else "BODY.PEEK[]"
    typ, data = M.uid("FETCH", ",".join(uids), "(UID " + item + ")")
    out = {}
    for text, literal in _flat(data):
        u = re.search(r"\bUID (\d+)", text)
        if u and literal is not None:
            out[u.group(1)] = literal
    return out


# ── the session ──

def connect(q):
    s = q.get("server") or {}
    ctx = ssl.create_default_context(cafile=s.get("cafile")) if s.get("cafile") else ssl.create_default_context()
    M = ReadOnlyIMAP(s.get("host", "imap.gmail.com"), int(s.get("port", 993)), ssl_context=ctx, timeout=30)
    try:
        M.login(q["user"], q["password"])
    except imaplib.IMAP4.error as e:
        raise AuthFailed(_s(e))
    return M


class AuthFailed(Exception):
    pass


def all_mail(M):
    """Gmail's All Mail (special-use \\All), whatever the account's language calls it; INBOX if there's none."""
    typ, data = M.list()
    for line in data or []:
        t = _s(line[0] + line[1] if isinstance(line, tuple) else line)
        m = re.match(r'\(([^)]*)\) (?:"[^"]*"|NIL) (.+)$', t)
        if m and "\\All" in m.group(1).split():
            name = m.group(2).strip()
            return name if name.startswith('"') else quote(name)
    return "INBOX"


def examine(M):
    box = all_mail(M)
    typ, data = M.select(box, readonly=True)
    if typ != "OK":
        raise RuntimeError("the mailbox couldn't be opened")
    return box, int(_s(data[0]) or 0) if data and data[0] else 0


def gm_search(M, query):
    query = clean_query(query)
    if not query:
        typ, data = M.uid("SEARCH", "ALL")
    elif all(ord(c) < 128 for c in query):
        typ, data = M.uid("SEARCH", "X-GM-RAW", quote(query))
    else:
        M.literal = query.encode("utf-8")
        typ, data = M.uid("SEARCH", "CHARSET", "UTF-8", "X-GM-RAW")
    if typ != "OK":
        raise RuntimeError("the search was refused")
    return [u for u in _s(data[0] if data else b"").split() if u.isdigit()]


def summary(m, raw):
    p = parse_message(raw or b"", want_attachments=False)
    return {
        "id": m["id"], "date": datetime.datetime.fromtimestamp(m["at"], datetime.timezone.utc).isoformat() if m["at"] else p["date"],
        "from": p["from"], "to": p["to"], "subject": p["subject"], "snippet": re.sub(r"\s+", " ", p["text"])[:240],
        "labels": m["labels"], "unread": m["unread"],
    }


def op_search(M, q):
    examine(M)
    uids = gm_search(M, q.get("query"))
    n = max(1, min(50, int(q.get("max") or 10)))
    pick = uids[-n:][::-1]
    info = meta(M, pick)
    raws = bodies(M, pick, SNIPPET_BYTES)
    found = [summary(info[u], raws.get(u)) for u in pick if u in info]
    found.sort(key=lambda r: r["date"], reverse=True)
    return {"ok": True, "total": len(uids), "messages": found}


def op_read(M, q):
    gid = str(q.get("id") or "")
    if not re.fullmatch(r"\d{1,20}", gid):
        return {"ok": False, "kind": "not-found", "error": "that isn't a message id from gmail_search"}
    examine(M)
    typ, data = M.uid("SEARCH", "X-GM-MSGID", gid)
    uids = [u for u in _s(data[0] if data else b"").split() if u.isdigit()]
    if typ != "OK" or not uids:
        return {"ok": False, "kind": "not-found", "error": "no message has that id"}
    u = uids[-1]
    info = meta(M, [u]).get(u)
    if not info:
        return {"ok": False, "kind": "not-found", "error": "no message has that id"}
    raw = bodies(M, [u], 0 if info["size"] <= FULL_CAP else SNIPPET_BYTES * 8).get(u, b"")
    p = parse_message(raw)
    text = p["text"]
    return {"ok": True, "message": {
        "id": info["id"], "date": p["date"], "received": datetime.datetime.fromtimestamp(info["at"], datetime.timezone.utc).isoformat() if info["at"] else None,
        "from": p["from"], "to": p["to"], "cc": p["cc"], "subject": p["subject"], "labels": info["labels"], "unread": info["unread"],
        "bytes": info["size"], "body": text[:BODY_CAP], "truncated": len(text) > BODY_CAP or info["size"] > FULL_CAP, "attachments": p["attachments"],
    }}


def op_codes(M, q):
    """Messages matching query, received since q["since"] (epoch seconds), newest first; waits up to q["wait"] s for one."""
    since = float(q.get("since") or 0)
    deadline = time.time() + max(0, min(240, float(q.get("wait") or 0)))
    skip = set(str(x) for x in (q.get("exclude") or []))
    while True:
        examine(M)
        uids = gm_search(M, q.get("query"))[-20:]
        info = meta(M, uids)
        fresh = sorted((m for m in info.values() if m["at"] and m["at"] >= since and m["id"] not in skip and m["size"] <= 2_000_000), key=lambda m: -m["at"])[:3]
        if fresh:
            raws = bodies(M, [m["uid"] for m in fresh], 0)
            out = []
            for m in fresh:
                p = parse_message(raws.get(m["uid"], b""), want_attachments=False)
                out.append({"id": m["id"], "at": m["at"], "from": p["from"], "subject": p["subject"], "text": p["text"][:BODY_CAP]})
            return {"ok": True, "messages": out}
        if time.time() + 6 > deadline:
            return {"ok": True, "messages": []}
        time.sleep(6)


def op_check(M, q):
    box, count = examine(M)
    return {"ok": True, "mailbox": box.strip('"'), "count": count}


OPS = {"search": op_search, "read": op_read, "codes": op_codes, "check": op_check}


def main():
    try:
        q = json.load(sys.stdin)
    except Exception:
        return {"ok": False, "kind": "protocol", "error": "bad request"}
    op = OPS.get(q.get("op"))
    if not op:
        return {"ok": False, "kind": "protocol", "error": "no such operation"}
    secret = str(q.get("password") or "")
    try:
        M = connect(q)
    except AuthFailed as e:
        return {"ok": False, "kind": "auth", "error": scrub(str(e), secret)}
    except (socket.error, ssl.SSLError, OSError, imaplib.IMAP4.abort) as e:
        return {"ok": False, "kind": "network", "error": scrub(type(e).__name__ + ": " + str(e), secret)}
    try:
        return op(M, q)
    except ReadOnlyRefused as e:
        return {"ok": False, "kind": "readonly", "error": "refused a command that could change the mailbox: " + str(e)}
    except (socket.error, ssl.SSLError, OSError, imaplib.IMAP4.abort) as e:
        return {"ok": False, "kind": "network", "error": scrub(type(e).__name__ + ": " + str(e), secret)}
    except Exception as e:
        return {"ok": False, "kind": "protocol", "error": scrub(type(e).__name__ + ": " + str(e), secret)}
    finally:
        try:
            M.logout()
        except Exception:
            pass


def scrub(text, secret):
    for s in (secret, secret.replace(" ", "")):
        if len(s) >= 4:
            text = text.replace(s, "…")
    return re.sub(r"\s+", " ", text)[:200]


if __name__ == "__main__":
    json.dump(main(), sys.stdout)
