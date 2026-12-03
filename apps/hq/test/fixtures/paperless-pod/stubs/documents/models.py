# Just enough of Paperless's workflow models for scripts/paperless-setup.py: the workflow already exists.
class _Rel:
    def add(self, *a):
        pass


class _Action:
    def __init__(self):
        self.assign_view_users = _Rel()
        self.assign_change_users = _Rel()


class _Workflow:
    class actions:
        @staticmethod
        def all():
            return [_Action()]


class Workflow:
    class objects:
        @staticmethod
        def filter(name):
            class Q:
                @staticmethod
                def first():
                    return _Workflow()

            return Q


class WorkflowTrigger:
    pass


class WorkflowAction:
    pass
