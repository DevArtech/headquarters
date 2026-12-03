"""
A tiny Gmail-like IMAP server over TLS, for apps/hq/test/gmail.test.ts. Never the real Gmail.

argv: cert key messages.json log.jsonl user password. Prints its port. Every command is logged (LOGIN masked). It does what a real
server would to the mailbox: SELECT is read-write, a non-peek FETCH sets \\Seen, STORE/COPY/MOVE/EXPUNGE/APPEND change the
messages file. So the test can see whether the client changed anything, as well as what it asked for.
"""
import datetime
import json
import re
import socket
import ssl
import sys
import threading

cert, key, msgs_path, log_path, USER, PASS = sys.argv[1:7]
lock = threading.Lock()


def load():
    with lock:
        return json.load(open(msgs_path))


def save(m):
    with lock:
        json.dump(m, open(msgs_path, "w"))


def log(line):
    with lock:
        with open(log_path, "a") as f:
            f.write(json.dumps(line) + "\n")


def tokens(s):
    return [a if a else b for a, b in re.findall(r'"((?:[^"\\]|\\.)*)"|(\S+)', s)]


def idate(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%d-%b-%Y %H:%M:%S +0000")


def matches(m, query):
    raw = m["raw"].lower()
    head = raw.split("\n\n", 1)[0]
    frm = re.search(r"^from:(.*)$", head, re.M)
    frm = frm.group(1) if frm else ""
    for t in query.lower().split():
        if t.startswith("newer_than:"):
            continue
        if t.startswith("from:"):
            if t[5:] not in frm:
                return False
        elif t not in raw:
            return False
    return True


def handle(conn):
    f = conn.makefile("rb")
    w = lambda b: conn.sendall(b if isinstance(b, bytes) else b.encode())
    w("* OK fake gmail ready\r\n")
    while True:
        line = f.readline()
        if not line:
            return
        line = line.rstrip(b"\r\n")
        m = re.search(rb"\{(\d+)\}$", line)
        if m:
            w("+ go ahead\r\n")
            lit = f.read(int(m.group(1)))
            rest = f.readline().rstrip(b"\r\n")
            line = line[: m.start()] + b'"' + lit + b'"' + rest
        text = line.decode("utf-8", "replace")
        tag, _, rest = text.partition(" ")
        cmd, _, args = rest.partition(" ")
        C = cmd.upper()
        log(tag + " LOGIN ***" if C == "LOGIN" else text)
        if C == "CAPABILITY":
            w("* CAPABILITY IMAP4rev1 X-GM-EXT-1 UIDPLUS MOVE\r\n%s OK done\r\n" % tag)
        elif C == "LOGIN":
            t = tokens(args)
            ok = len(t) == 2 and t[0] == USER and t[1] == PASS
            w("%s OK logged in\r\n" % tag if ok else "%s NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n" % tag)
        elif C == "LIST":
            w('* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\All \\HasNoChildren) "/" "[Gmail]/All Mail"\r\n%s OK done\r\n' % tag)
        elif C in ("EXAMINE", "SELECT"):
            n = len(load())
            w("* %d EXISTS\r\n* FLAGS (\\Seen \\Deleted)\r\n%s OK [%s] opened\r\n" % (n, tag, "READ-ONLY" if C == "EXAMINE" else "READ-WRITE"))
        elif C == "UID":
            sub, _, a = args.partition(" ")
            msgs = load()
            if sub.upper() == "SEARCH":
                t = a.split(" ", 1)
                if t[0].upper() == "X-GM-MSGID":
                    found = [m["uid"] for m in msgs if m["gmid"] == t[1].strip()]
                elif "X-GM-RAW" in a.upper():
                    q = tokens(a[a.upper().index("X-GM-RAW") + 8:])
                    found = [m["uid"] for m in msgs if matches(m, q[0] if q else "")]
                else:
                    found = [m["uid"] for m in msgs]
                w("* SEARCH %s\r\n%s OK done\r\n" % (" ".join(str(u) for u in sorted(found)), tag))
            elif sub.upper() == "FETCH":
                uidset, _, items = a.partition(" ")
                for u in uidset.split(","):
                    seq, m = next(((i + 1, m) for i, m in enumerate(msgs) if str(m["uid"]) == u), (None, None))
                    if not m:
                        continue
                    raw = m["raw"].replace("\n", "\r\n").encode()
                    parts = ["UID %s" % u]
                    if "X-GM-MSGID" in items:
                        labels = " ".join('"%s"' % l if " " in l else l for l in m["labels"])
                        parts.append('X-GM-THRID %s X-GM-MSGID %s X-GM-LABELS (%s) FLAGS (%s) INTERNALDATE "%s" RFC822.SIZE %d' % (m["gmid"], m["gmid"], labels, " ".join(m["flags"]), idate(m["at"]), len(raw)))
                    body = None
                    pm = re.search(r"BODY\.PEEK\[\]<0\.(\d+)>", items)
                    if pm:
                        body, name = raw[: int(pm.group(1))], "BODY[]<0>"
                    elif "BODY.PEEK[]" in items:
                        body, name = raw, "BODY[]"
                    elif "BODY[]" in items or re.search(r"RFC822(?!\.SIZE)", items):
                        body, name = raw, "BODY[]"
                        if "\\Seen" not in m["flags"]:
                            m["flags"].append("\\Seen")
                            save(msgs)
                    if body is None:
                        w("* %d FETCH (%s)\r\n" % (seq, " ".join(parts)))
                    else:
                        w(("* %d FETCH (%s %s {%d}\r\n" % (seq, " ".join(parts), name, len(body))).encode() + body + b")\r\n")
                w("%s OK done\r\n" % tag)
            else:
                for m in msgs:
                    m["flags"].append("\\Changed-by-" + sub.upper())
                save(msgs)
                w("%s OK done\r\n" % tag)
        elif C in ("STORE", "COPY", "MOVE", "EXPUNGE", "APPEND", "DELETE", "CREATE", "RENAME"):
            msgs = load()
            for m in msgs:
                m["flags"].append("\\Changed-by-" + C)
            save(msgs)
            w("%s OK done\r\n" % tag)
        elif C == "NOOP":
            w("%s OK done\r\n" % tag)
        elif C == "LOGOUT":
            w("* BYE\r\n%s OK bye\r\n" % tag)
            return
        else:
            w("%s BAD unknown command\r\n" % tag)


def serve(conn):
    try:
        handle(conn)
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass


ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(cert, key)
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0))
srv.listen(8)
print(srv.getsockname()[1], flush=True)
while True:
    c, _ = srv.accept()
    try:
        c = ctx.wrap_socket(c, server_side=True)
    except Exception:
        c.close()
        continue
    threading.Thread(target=serve, args=(c,), daemon=True).start()
