"""The life of a recurring plan: which status changes are allowed and what each one does.

    (created) ──▶ active ──pause──▶ paused
                  active ◀─resume── paused
                  active ──cancel─▶ cancelled ◀─cancel── paused

``cancelled`` is final. Asking for the status a plan already has changes nothing, so a client can
retry a pause or resume safely. Every status change after creation goes through `transition`; no
other code writes ``Plan.status`` (tests/test_plan_lifecycle.py checks this).

What a pause means for runs:

* Nothing posts while a plan is paused. That includes a run that fell due just before the pause
  but that the scheduler hadn't reached yet: pausing stops every run that hasn't posted.
* Resuming never makes up runs. The plan picks up at its first run time at or after the moment of
  the resume, and never at a run time the scheduler has already handled.
"""

from datetime import datetime
from enum import StrEnum

from token_ninja_api.models import Plan, PlanStatus
from token_ninja_api.schedule import Cadence, next_run_at_or_after


class PlanAction(StrEnum):
    PAUSE = "pause"
    RESUME = "resume"
    CANCEL = "cancel"


# Every allowed change: (status now, action) -> status after. Anything missing is refused.
TRANSITIONS: dict[tuple[PlanStatus, PlanAction], PlanStatus] = {
    (PlanStatus.ACTIVE, PlanAction.PAUSE): PlanStatus.PAUSED,
    (PlanStatus.PAUSED, PlanAction.RESUME): PlanStatus.ACTIVE,
    (PlanStatus.ACTIVE, PlanAction.CANCEL): PlanStatus.CANCELLED,
    (PlanStatus.PAUSED, PlanAction.CANCEL): PlanStatus.CANCELLED,
}

# The status each action leads to. Asking for it again when the plan is already there is a no-op.
TARGET: dict[PlanAction, PlanStatus] = {
    PlanAction.PAUSE: PlanStatus.PAUSED,
    PlanAction.RESUME: PlanStatus.ACTIVE,
    PlanAction.CANCEL: PlanStatus.CANCELLED,
}


class TransitionError(Exception):
    """The plan can't make this change from its current status."""

    def __init__(self, current: PlanStatus, action: PlanAction) -> None:
        super().__init__(f"Can't {action} a plan that is {current}")
        self.current = current
        self.action = action


def transition(plan: Plan, action: PlanAction, now: datetime) -> bool:
    """Applies `action` to `plan` at `now`. Returns False if the plan was already there.

    The caller holds the plan's row lock and commits. Raises TransitionError for a change the
    table above doesn't allow.
    """
    current = PlanStatus(plan.status)
    target = TARGET[action]
    if current == target:
        return False
    if TRANSITIONS.get((current, action)) != target:
        raise TransitionError(current, action)

    if action is PlanAction.PAUSE:
        plan.paused_at = now
    elif action is PlanAction.RESUME:
        resume_at = next_run_at_or_after(plan.anchor_at, Cadence(plan.cadence), now)
        # next_run_at is only later than resume_at if runs up to it were already handled: the
        # owner skipped them, or the scheduler's clock ran ahead of this server's. Going back
        # would only hit recorded runs.
        plan.next_run_at = max(plan.next_run_at, resume_at)
        plan.paused_at = None
    else:  # cancel
        plan.paused_at = None
    plan.status = target
    return True
