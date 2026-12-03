# Just enough of Django's auth models for scripts/paperless-setup.py's account step. A group's permissions are kept in the test's JSON
# file (fakedb), under "group_perms", so a test can see what the account step granted.
import fakedb


class _GroupPerms:
    def __init__(self, group):
        self.group = group

    def set(self, perms):
        db = fakedb.load()
        db.setdefault("group_perms", {})[self.group] = sorted(p.codename for p in perms)
        fakedb.save(db)


class _Rel:
    def add(self, *a):
        pass

    def set(self, *a):
        pass

    def clear(self):
        pass


class Group:
    def __init__(self, name):
        self.name = name
        self.permissions = _GroupPerms(name)

    class objects:
        @staticmethod
        def get_or_create(name):
            return Group(name), False


class _Perm:
    def __init__(self, codename):
        self.codename = codename


class Permission:
    class objects:
        @staticmethod
        def filter(codename__in, **_):
            return [_Perm(c) for c in codename__in]


class User:
    def __init__(self, username, is_superuser=False, is_staff=False, is_active=True):
        self.username = username
        self.is_superuser = is_superuser
        self.is_staff = is_staff
        self.is_active = is_active
        self.groups = _Rel()
        self.user_permissions = _Rel()

    def set_password(self, _):
        pass

    def save(self):
        pass

    class objects:
        @staticmethod
        def filter(username):
            class Q:
                @staticmethod
                def first():
                    return User(username)

            return Q
