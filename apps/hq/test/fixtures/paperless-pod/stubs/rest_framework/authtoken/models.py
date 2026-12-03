# Django REST framework's Token as Paperless has it: one per user, its key the primary key. Kept in the test's JSON file.
import binascii
import os

import fakedb


class Token:
    def __init__(self, key, user):
        self.key = key
        self.user = user

    @classmethod
    def generate_key(cls):
        return binascii.hexlify(os.urandom(20)).decode()

    class objects:
        @staticmethod
        def filter(user):
            class Q:
                @staticmethod
                def first():
                    key = fakedb.load().get("tokens", {}).get(user.username)
                    return Token(key, user) if key else None

                @staticmethod
                def delete():
                    db = fakedb.load()
                    n = 1 if db.setdefault("tokens", {}).pop(user.username, None) else 0
                    fakedb.save(db)
                    return n, {}

            return Q

        @staticmethod
        def create(key, user):
            db = fakedb.load()
            tokens = db.setdefault("tokens", {})
            if user.username in tokens:
                raise RuntimeError("one token per user")
            if os.environ.get("FAKE_PAPERLESS_FAIL_CREATE") == "1":
                raise RuntimeError("database went away")
            tokens[user.username] = key
            fakedb.save(db)
            return Token(key, user)
