# Paperless-ngx side of G.A.R.T.H.'s Paperless tools (docs/credentials.md, "Paperless"). apps/hq/src/paperless-save-token.ts runs it in
# the Paperless pod as `python3 manage.py shell -c <this file>` (Django's own shell, so it acts with the database's full rights, as
# Paperless's admin would) on every run of scripts/paperless-setup.sh, and talks to it over the pod's stdin and stdout, one line at a
# time. Nothing else reads that pipe, and no shell variable, argv or trace ever holds the token.
#
#   1. the account, group (with every permission the tools need, "view user" included) and workflow are made or kept, and committed;
#      no token changes here;
#   2. HQTOKEN? is asked. HQ answers KEEP when its saved token works (then nothing more happens), or NEW when it holds none;
#   3. on NEW, a new key is offered to HQ on a line starting HQTOKEN:, and HQSAVE? asked; the saver, which already proved it can write
#      HQ's store, saves it and answers SAVED, or ABORT;
#   4. only on SAVED does the database change: garth's token, if it has one, is replaced by the new key in one transaction. HQ had no
#      token, so nothing that works can be broken by that.
# Anything but NEW then SAVED, including the pipe closing, changes no token. There is no automatic rotation: see docs/credentials.md for
# the manual procedure.
import sys
import secrets

from django.contrib.auth.models import Group, Permission, User
from django.db import transaction
from rest_framework.authtoken.models import Token

from documents.models import Workflow, WorkflowAction, WorkflowTrigger

USER = "garth"
GROUP = "garth-api"
WORKFLOW = "Share new documents with G.A.R.T.H."
# add, view and change documents, tags, correspondents and document types; view saved views; follow its own upload tasks; look up
# users by name, so an upload can name the operator as its owner and share it with him (apps/hq/src/paperless.ts, userId)
CODENAMES = [f"{verb}_{model}" for model in ("document", "tag", "correspondent", "documenttype") for verb in ("add", "view", "change")]
CODENAMES += ["view_savedview", "view_paperlesstask", "view_user"]


def say(line):
    print(line, flush=True)


def ask(question):
    say(question)
    return sys.stdin.readline().strip()


with transaction.atomic():
    group, made = Group.objects.get_or_create(name=GROUP)
    perms = list(Permission.objects.filter(codename__in=CODENAMES, content_type__app_label__in=["documents", "auth"]))
    missing = sorted(set(CODENAMES) - {p.codename for p in perms})
    if missing:
        raise SystemExit(f"these permissions don't exist in this Paperless: {missing}")
    group.permissions.set(perms)
    say(f"group {GROUP}: {'made' if made else 'kept'}, {len(perms)} permissions")

    user = User.objects.filter(username=USER).first()
    if user is None:
        user = User(username=USER, is_superuser=False, is_staff=False, is_active=True)
        user.set_password(secrets.token_urlsafe(48))  # nobody needs it once the token exists
        user.save()
        say(f"user {USER}: made")
    else:
        changed = user.is_superuser or user.is_staff or not user.is_active
        user.is_superuser = user.is_staff = False
        user.is_active = True
        user.save()
        say(f"user {USER}: kept{' (made a plain user again)' if changed else ''}")
    user.groups.add(group)
    user.user_permissions.clear()

    # Documents the operator adds himself are his; this grants garth view and change on each new one, so the tools can find them
    wf = Workflow.objects.filter(name=WORKFLOW).first()
    if wf is None:
        wf = Workflow.objects.create(name=WORKFLOW, order=100, enabled=True)
        trigger = WorkflowTrigger.objects.create(type=WorkflowTrigger.WorkflowTriggerType.DOCUMENT_ADDED)
        action = WorkflowAction.objects.create(type=WorkflowAction.WorkflowActionType.ASSIGNMENT)
        wf.triggers.add(trigger)
        wf.actions.add(action)
        say(f"workflow '{WORKFLOW}': made")
    else:
        say(f"workflow '{WORKFLOW}': kept")
    for action in wf.actions.all():
        action.assign_view_users.add(user)
        action.assign_change_users.add(user)

# ── the token, after the account is committed ──

want = ask("HQTOKEN?")
if want != "NEW":
    say("token: unchanged (HQ keeps the one it holds)" if want == "KEEP" else "token: unchanged (HQ didn't ask for one)")
    say("HQEND")
    raise SystemExit(0)

offered = Token.generate_key()
say("HQTOKEN:" + offered)
if ask("HQSAVE?") != "SAVED":
    say("token: unchanged (HQ didn't save the new one)")
    say("HQEND")
    raise SystemExit(0)

with transaction.atomic():
    replaced = Token.objects.filter(user=user).delete()[0]
    Token.objects.create(key=offered, user=user)
say("token: made" + (", in place of garth's old one, which HQ didn't hold" if replaced else ""))
say("HQEND")
