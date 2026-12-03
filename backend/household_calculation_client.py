"""Submit-and-poll client for API v2's /v2/household-calculations.

API v1's service (the address in POLICYENGINE_API_URL) serves API v2's /v2/
routes. ``calculate_household`` submits a household given in the request with
``POST /v2/household-calculations``, which answers 202 with the calculation's
ID, then reads ``GET /v2/household-calculations/{id}`` until the calculation
succeeds or fails, or the deadline passes: every second for the first ten
seconds after the submission is accepted, when a warm calculation usually
finishes, then every two seconds. API v2 saves no household or policy record
for it, but keeps the household it was sent and the result with the
calculation's job.

The read timing and when a request is sent again follow policyengine-app-v2's
TypeScript helper (``packages/public-api-forwarding``):

- A submission is sent again only when no calculation can exist: the
  connection failed before the request was sent, or API v2 answered 503 with
  its own error body (``{"status": "error", "message": ...}``), which it gives
  only when no calculation will run. A 502, a load balancer's
  503, a timeout while waiting for the answer, or a connection that broke
  after the request was sent is not retried, since the calculation may exist
  and a second submission would start a second one.
- A read is given at most 30 seconds, and is retried after 429, 502, 503 or
  504, or a request that failed in transport (a refused or broken connection,
  a timeout), until the deadline. It waits two seconds first, or for
  Retry-After after a 429 or 503 when that is longer. A submission is given
  the time left before the deadline, since timing it out sooner would leave a
  calculation that may exist.

Every error raised after the submission was accepted names the calculation's
ID, so its job can be found in API v2's logs and records. Each request is
given the time left before the deadline, at least one second, and httpx
applies that to each connection and each read separately, so a request in
progress can end a little after the deadline.
"""

from __future__ import annotations

import math
import re
import time
from collections.abc import Mapping
from typing import Any, NamedTuple

import httpx

SUBMISSION_PATH = "/v2/household-calculations"
# The wait between reads once EARLY_POLL_PERIOD_SECONDS have passed since the
# submission was accepted, and before trying again after a retried answer or
# a request that failed.
POLL_INTERVAL_SECONDS = 2.0
# The wait before each read during the first EARLY_POLL_PERIOD_SECONDS after
# the submission is accepted.
EARLY_POLL_INTERVAL_SECONDS = 1.0
EARLY_POLL_PERIOD_SECONDS = 10.0
# The longest a read may take, as in policyengine-app-v2's helper; a read
# that stalls is given up and sent again.
READ_TIMEOUT_SECONDS = 30.0
# No request is given less time than this, even at the deadline.
MINIMUM_REQUEST_TIMEOUT_SECONDS = 1.0
RETRIED_READ_STATUSES = frozenset({429, 502, 503, 504})
RETRY_AFTER_STATUSES = frozenset({429, 503})
UNFINISHED_STATUSES = frozenset({"pending", "running"})
FINISHED_STATUSES = frozenset({"succeeded", "failed"})
# A calculation ID is a UUID; this also keeps it one segment of the read's path.
CALCULATION_ID_PATTERN = re.compile(r"[0-9A-Fa-f-]{1,64}")


class CalculatedHousehold(NamedTuple):
    """A succeeded calculation: its ID and the household it calculated."""

    calculation_id: str
    household: dict[str, Any]


class HouseholdCalculationError(Exception):
    """A calculation that gave no result; ``calculation_id`` once API v2 gave one."""

    def __init__(self, message: str, calculation_id: str | None = None) -> None:
        super().__init__(message)
        self.calculation_id = calculation_id


class HouseholdCalculationUnavailable(HouseholdCalculationError):
    """API v2 could not be reached, or its answer could not be read."""


class HouseholdCalculationRefused(HouseholdCalculationError):
    """API v2 answered an error status, ``status_code``, that is not retried.

    API v2's own message is not kept: it can quote the household's input
    values.
    """

    def __init__(
        self,
        message: str,
        status_code: int,
        calculation_id: str | None = None,
    ) -> None:
        super().__init__(message, calculation_id)
        self.status_code = status_code


class HouseholdCalculationFailed(HouseholdCalculationError):
    """The calculation ran and failed with API v2's error ``code`` (null when
    the household function raised or was cancelled).

    API v2's error message is not kept: it can quote the household's input
    values.
    """

    def __init__(
        self,
        message: str,
        calculation_id: str,
        code: str | None,
    ) -> None:
        super().__init__(message, calculation_id)
        self.code = code


class HouseholdCalculationTimedOut(HouseholdCalculationError):
    """The deadline passed before the calculation finished.

    ``last_status`` is the status last read, or None when no submission was
    accepted.
    """

    def __init__(
        self,
        message: str,
        calculation_id: str | None,
        last_status: str | None,
    ) -> None:
        super().__init__(message, calculation_id)
        self.last_status = last_status


def calculate_household(
    api_url: str,
    headers: Mapping[str, str],
    request_body: Mapping[str, Any],
    deadline: float,
) -> CalculatedHousehold:
    """Submit a household calculation and read it until it finishes.

    ``api_url`` is API v1's service address without a trailing slash,
    ``headers`` go with every request (this backend's credential),
    ``request_body`` is the submission's body and ``deadline`` the
    ``time.monotonic()`` value after which nothing is submitted or retried; a
    calculation accepted at the deadline is still read once.
    Returns the succeeded calculation's ID and calculated household
    (``result.household``).

    Raises a HouseholdCalculationError subclass for every other outcome.
    """
    submission_url = f"{api_url}{SUBMISSION_PATH}"
    calculation_id, calculation_status = _submit(
        submission_url, headers, request_body, deadline
    )
    return _read_until_finished(
        f"{submission_url}/{calculation_id}",
        headers,
        calculation_id,
        calculation_status,
        deadline,
    )


def request_timeout(deadline: float) -> float:
    """The time left before ``deadline``, but at least one second."""
    return max(deadline - time.monotonic(), MINIMUM_REQUEST_TIMEOUT_SECONDS)


def _json_body(response: httpx.Response) -> Any:
    try:
        return response.json()
    except ValueError:
        # Not JSON, such as a load balancer's error page; the status still tells.
        return None


def _is_api_v2_error_body(body: Any) -> bool:
    return (
        isinstance(body, dict)
        and body.get("status") == "error"
        and isinstance(body.get("message"), str)
    )


def _result_item(body: Any) -> dict[str, Any] | None:
    result = body.get("result") if isinstance(body, dict) else None
    item = result.get("item") if isinstance(result, dict) else None
    return item if isinstance(item, dict) else None


def _retry_wait_seconds(response: httpx.Response) -> float:
    """Retry-After for a 429 or 503, but never less than one interval."""
    if response.status_code not in RETRY_AFTER_STATUSES:
        return POLL_INTERVAL_SECONDS
    try:
        retry_after_seconds = float(response.headers.get("Retry-After", ""))
    except ValueError:
        return POLL_INTERVAL_SECONDS
    if not math.isfinite(retry_after_seconds):
        return POLL_INTERVAL_SECONDS
    return max(retry_after_seconds, POLL_INTERVAL_SECONDS)


def _wait_to_submit_again(wait_seconds: float, deadline: float) -> bool:
    """Wait, and True; or False without waiting when the wait would reach the
    deadline, since a calculation submitted then could not be read."""
    if time.monotonic() + wait_seconds >= deadline:
        return False
    time.sleep(wait_seconds)
    return True


def _submission_timed_out(message: str) -> HouseholdCalculationTimedOut:
    return HouseholdCalculationTimedOut(message, None, None)


def _submit(
    submission_url: str,
    headers: Mapping[str, str],
    request_body: Mapping[str, Any],
    deadline: float,
) -> tuple[str, str]:
    while True:
        if time.monotonic() >= deadline:
            raise _submission_timed_out(
                "The household calculation could not be submitted in time."
            )
        try:
            response = httpx.post(
                submission_url,
                json=request_body,
                headers=dict(headers),
                timeout=request_timeout(deadline),
                follow_redirects=False,
            )
        except (httpx.ConnectError, httpx.ConnectTimeout) as error:
            # Nothing was sent, so no calculation exists.
            if _wait_to_submit_again(POLL_INTERVAL_SECONDS, deadline):
                continue
            if time.monotonic() >= deadline:
                raise _submission_timed_out(
                    "API v2 could not be reached before the deadline "
                    f"({error.__class__.__name__})."
                ) from error
            raise HouseholdCalculationUnavailable(
                f"API v2 could not be reached: {error.__class__.__name__}."
            ) from error
        except httpx.HTTPError as error:
            # The submission had the time left, so a timeout here usually
            # means the deadline has passed.
            if time.monotonic() >= deadline:
                raise _submission_timed_out(
                    "API v2 did not answer the household calculation submission "
                    f"before the deadline ({error.__class__.__name__}); the "
                    "calculation may exist."
                ) from error
            raise HouseholdCalculationUnavailable(
                "API v2's answer to the household calculation submission was "
                f"lost ({error.__class__.__name__}); the calculation may exist."
            ) from error
        body = _json_body(response)
        if response.is_success:
            return _accepted_calculation(body)
        if (
            response.status_code == 503
            and _is_api_v2_error_body(body)
            and _wait_to_submit_again(_retry_wait_seconds(response), deadline)
        ):
            continue
        raise HouseholdCalculationRefused(
            "API v2 refused the household calculation with HTTP "
            f"{response.status_code}.",
            response.status_code,
        )


def _accepted_calculation(body: Any) -> tuple[str, str]:
    item = _result_item(body)
    calculation_id = item.get("calculation_id") if item else None
    calculation_status = item.get("status") if item else None
    if (
        not isinstance(calculation_id, str)
        or CALCULATION_ID_PATTERN.fullmatch(calculation_id) is None
        or not isinstance(calculation_status, str)
        or calculation_status not in UNFINISHED_STATUSES | FINISHED_STATUSES
    ):
        raise HouseholdCalculationUnavailable(
            "API v2 accepted the household calculation, but its answer names "
            "no readable calculation."
        )
    return calculation_id, calculation_status


def _read_until_finished(
    read_url: str,
    headers: Mapping[str, str],
    calculation_id: str,
    calculation_status: str,
    deadline: float,
) -> CalculatedHousehold:
    accepted_at = time.monotonic()

    def read_interval_seconds() -> float:
        # Reads come sooner while a warm calculation is likely to finish, so
        # its result isn't held for a whole interval.
        if time.monotonic() - accepted_at < EARLY_POLL_PERIOD_SECONDS:
            return EARLY_POLL_INTERVAL_SECONDS
        return POLL_INTERVAL_SECONDS

    # A calculation the submission's answer says has finished is read at once,
    # for its result or error. Otherwise: wait, read, then stop if the
    # deadline has come, so that the last read happens at the deadline.
    next_wait_seconds = (
        0.0 if calculation_status in FINISHED_STATUSES else read_interval_seconds()
    )
    last_status: str | None = calculation_status
    while True:
        wait_seconds = min(next_wait_seconds, max(deadline - time.monotonic(), 0.0))
        if wait_seconds > 0:
            time.sleep(wait_seconds)
        # After a retried answer or a request that failed, wait a whole
        # interval before trying again.
        next_wait_seconds = POLL_INTERVAL_SECONDS
        try:
            response = httpx.get(
                read_url,
                headers=dict(headers),
                timeout=min(READ_TIMEOUT_SECONDS, request_timeout(deadline)),
                follow_redirects=False,
            )
        except httpx.TransportError as error:
            if time.monotonic() >= deadline:
                raise _timed_out(calculation_id, last_status) from error
            continue
        except httpx.HTTPError as error:
            # Such as a body whose content encoding is broken.
            raise HouseholdCalculationUnavailable(
                f"A read of household calculation {calculation_id} gave an "
                f"unreadable answer ({error.__class__.__name__}).",
                calculation_id,
            ) from error
        if response.status_code in RETRIED_READ_STATUSES:
            if time.monotonic() >= deadline:
                raise _timed_out(calculation_id, last_status)
            next_wait_seconds = _retry_wait_seconds(response)
            continue
        body = _json_body(response)
        if not response.is_success:
            raise HouseholdCalculationRefused(
                f"API v2 answered HTTP {response.status_code} to a read of "
                f"household calculation {calculation_id}.",
                response.status_code,
                calculation_id,
            )
        item = _result_item(body)
        if item is None or item.get("calculation_id") != calculation_id:
            raise HouseholdCalculationUnavailable(
                f"API v2's answer to a read of household calculation "
                f"{calculation_id} names no calculation or another one.",
                calculation_id,
            )
        read_status = item.get("status")
        last_status = read_status if isinstance(read_status, str) else None
        if last_status == "succeeded":
            result = item.get("result")
            household = result.get("household") if isinstance(result, dict) else None
            if not isinstance(household, dict):
                raise HouseholdCalculationUnavailable(
                    f"Household calculation {calculation_id} succeeded, but its "
                    "result could not be read.",
                    calculation_id,
                )
            return CalculatedHousehold(calculation_id, household)
        if last_status == "failed":
            error = item.get("error")
            error = error if isinstance(error, dict) else {}
            code = error.get("code")
            raise HouseholdCalculationFailed(
                f"Household calculation {calculation_id} failed.",
                calculation_id,
                code if isinstance(code, str) else None,
            )
        if last_status not in UNFINISHED_STATUSES:
            raise HouseholdCalculationUnavailable(
                f"A read of household calculation {calculation_id} gave no "
                "readable status.",
                calculation_id,
            )
        if time.monotonic() >= deadline:
            raise _timed_out(calculation_id, last_status)
        next_wait_seconds = read_interval_seconds()


def _timed_out(
    calculation_id: str, last_status: str | None
) -> HouseholdCalculationTimedOut:
    return HouseholdCalculationTimedOut(
        f"Household calculation {calculation_id} did not finish in time "
        f"(last status: {last_status}).",
        calculation_id,
        last_status,
    )
