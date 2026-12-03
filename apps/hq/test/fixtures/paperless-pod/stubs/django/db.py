# transaction.atomic for the test's stand-in database: everything inside is undone if it raises.
import contextlib

import fakedb


class transaction:
    @staticmethod
    @contextlib.contextmanager
    def atomic():
        before = fakedb.load()
        try:
            yield
        except BaseException:
            fakedb.save(before)
            raise
