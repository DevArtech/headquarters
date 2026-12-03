# The test's stand-in for Paperless's database: a JSON file named by FAKE_PAPERLESS_DB, holding garth's API token (if any).
import json
import os


def load():
    with open(os.environ["FAKE_PAPERLESS_DB"]) as f:
        return json.load(f)


def save(db):
    with open(os.environ["FAKE_PAPERLESS_DB"], "w") as f:
        json.dump(db, f)
