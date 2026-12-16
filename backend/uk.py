"""UK household calculations, with the calculator's existing rent accounting.

The UK model runs outside this backend. With this backend's credential (the
five POLICYENGINE_API_* settings, backend/public_api.py), each UK household is
calculated on API v2: it is submitted to /v2/household-calculations on API v1's
service and read until the calculation finishes
(backend/household_calculation_client.py). Without the settings, as in local
runs and the manual live UK workflow, it is posted to www.policyengine.org's
household calculation route, which adds the website's own credential. Only the
calculator's household-cost reconciliation happens here.
"""

import json
import logging
import math
import re
import time
from copy import deepcopy
from typing import Any

import httpx

from backend.household_calculation_client import (
    CalculatedHousehold,
    HouseholdCalculationError,
    HouseholdCalculationFailed,
    HouseholdCalculationRefused,
    HouseholdCalculationTimedOut,
    calculate_household,
    request_timeout,
)
from backend.public_api import TOKEN_STORE_NAME, public_api_tokens
from backend.public_api_token import (
    PublicApiSettingsError,
    PublicApiTokenError,
    PublicApiTokenProvider,
)
from backend.simulation import (
    MAX_AMOUNT,
    MAX_AXIS_COUNT,
    MAX_INPUTS,
    MAX_OUTPUTS,
    MAX_PAYLOAD_BYTES,
    MAX_PEOPLE,
    CalculationError,
    InvalidHousehold,
    _year,
)

LOGGER = logging.getLogger(__name__)
WEBSITE_HOUSEHOLD_CALCULATION_URL = (
    "https://www.policyengine.org/api/household/calculate"
)
# Seconds from the start of a request, the token request included, after which
# a UK calculation is given up: nothing is submitted or retried after it,
# though a calculation accepted at the limit is still read once. Each request
# is given the time left (at least one second), which httpx applies to each
# connection and each read separately, so one in progress can end a little
# later. It leaves time within the Modal function's 120-second timeout and the
# page's own 120-second limit (see backend/README.md).
UK_CALCULATION_TIME_LIMIT_SECONDS = 110
# www.policyengine.org's firewall allows 30 household calculations a minute
# from one IP address, counted in fixed 60-second windows, and over that
# answers 429 without Retry-After before the route runs. So a 429 is posted
# again once the window has ended, or after the Retry-After an answer gives.
WEBSITE_RATE_LIMIT_WAIT_SECONDS = 60
MINIMUM_WEBSITE_RETRY_WAIT_SECONDS = 2
UNAVAILABLE_MESSAGE = "The UK calculation service is unavailable. Try again."
NOT_COMPLETED_MESSAGE = "The UK calculation service could not complete the request."
TIME_LIMIT_MESSAGE = "The UK calculation took too long. Try again."
UK_PLURALS = ("people", "benunits", "households")
RENTED_TENURES = {"RENT_PRIVATELY", "RENT_FROM_COUNCIL", "RENT_FROM_HA"}


def validate_uk_household(household):
    if not isinstance(household, dict):
        raise InvalidHousehold("household must be an object.")
    try:
        size = len(json.dumps(household, allow_nan=False).encode())
    except (TypeError, ValueError) as error:
        raise InvalidHousehold("Inputs must be finite JSON values.") from error
    if size > MAX_PAYLOAD_BYTES:
        raise InvalidHousehold("Household exceeds the request size limit.")
    if set(household) - {"people", "benunits", "households", "axes"}:
        raise InvalidHousehold("Unknown entity collection.")
    people = household.get("people")
    if not isinstance(people, dict) or not 1 <= len(people) <= MAX_PEOPLE:
        raise InvalidHousehold(f"Provide between 1 and {MAX_PEOPLE} people.")
    requested, years, inputs = [], set(), 0
    for plural in ("people", "benunits", "households"):
        group = household.get(plural)
        if not isinstance(group, dict) or not 1 <= len(group) <= len(people):
            raise InvalidHousehold(f"Invalid {plural} collection.")
        if plural == "households" and len(group) != 1:
            raise InvalidHousehold("Provide exactly one household per request.")
        for name, values in group.items():
            if not isinstance(name, str) or not 1 <= len(name) <= 120:
                raise InvalidHousehold("Entity identifiers must be short strings.")
            if not isinstance(values, dict):
                raise InvalidHousehold("Entity inputs must be objects.")
            for variable, periods in values.items():
                if variable == "members" and plural != "people":
                    if not isinstance(periods, list) or len(periods) > len(people):
                        raise InvalidHousehold("Invalid entity membership.")
                    if any(not isinstance(p, str) or p not in people for p in periods):
                        raise InvalidHousehold("Unknown person in entity membership.")
                    continue
                if not re.fullmatch(r"[a-z][a-z0-9_]{0,119}", variable):
                    raise InvalidHousehold("Invalid variable name.")
                if not isinstance(periods, dict) or not periods:
                    raise InvalidHousehold("Variables must contain annual values.")
                for period, value in periods.items():
                    years.add(_year(period))
                    if value is None:
                        requested.append((plural, name, variable, str(period)))
                    else:
                        inputs += 1
                        if isinstance(value, (int, float)):
                            if not math.isfinite(value) or abs(value) > MAX_AMOUNT:
                                raise InvalidHousehold("Input is outside the range.")
                        elif not isinstance(value, str) or len(value) > 200:
                            raise InvalidHousehold("Inputs must be scalar values.")
    if len(years) != 1 or not requested:
        raise InvalidHousehold("Request outputs for one calculation year.")
    if len(requested) > MAX_OUTPUTS or inputs > MAX_INPUTS:
        raise InvalidHousehold("Too many inputs or outputs.")
    year = next(iter(years))
    count = 1
    axes = household.get("axes", [])
    if not isinstance(axes, list) or len(axes) > 2:
        raise InvalidHousehold("At most two income axes are supported.")
    for group in axes:
        if not isinstance(group, list) or len(group) != 1:
            raise InvalidHousehold("Each axis must be a single dimension.")
        axis = group[0]
        if not isinstance(axis, dict) or axis.get("name") != "employment_income":
            raise InvalidHousehold("Only employment_income axes are supported.")
        if set(axis) - {"name", "count", "index", "min", "max", "period"}:
            raise InvalidHousehold("Unknown income axis option.")
        points, index = axis.get("count"), axis.get("index", 0)
        if type(points) is not int or not 1 <= points <= MAX_AXIS_COUNT:
            raise InvalidHousehold("Invalid number of income axis points.")
        if type(index) is not int or not 0 <= index < len(people):
            raise InvalidHousehold("Unknown income axis person.")
        if _year(axis.get("period")) != year:
            raise InvalidHousehold("Income axes must use the calculation year.")
        low, high = axis.get("min"), axis.get("max")
        if (
            type(low) not in (int, float)
            or type(high) not in (int, float)
            or not math.isfinite(low)
            or not math.isfinite(high)
            or not 0 <= low <= high <= MAX_AMOUNT
        ):
            raise InvalidHousehold("Invalid income axis bounds.")
        count *= points
    return requested, year, count


def reconcile_uk_result(household, result, requested, year, count):
    """Return annual household series; reject partial or malformed responses."""
    series = {}
    for plural, name, variable, period in requested:
        value = result.get(plural, {}).get(name, {}).get(variable, {}).get(period)
        values = value if isinstance(value, list) else [value]
        if len(values) != count or any(
            not isinstance(v, (int, float)) or not math.isfinite(v) for v in values
        ):
            raise CalculationError("The UK service returned incomplete results.")
        total = series.setdefault(variable, [0.0] * count)
        for i, value in enumerate(values):
            total[i] += float(value)
    if "household_net_income" not in series:
        raise CalculationError("The UK service did not return household net income.")
    hh = next(iter(household["households"].values()))
    tenure = hh.get("tenure_type", {}).get(year, "OWNED_OUTRIGHT")
    rent = hh.get("rent", {}).get(year, 0) if tenure in RENTED_TENURES else 0
    if not isinstance(rent, (int, float)) or rent < 0:
        raise InvalidHousehold("Rent must be a nonnegative amount.")
    series["rent_deducted"] = [float(rent)] * count
    series["household_net_income"] = [v - rent for v in series["household_net_income"]]
    series["financial_resources"] = list(series["household_net_income"])
    series["healthcare_service_value"] = [0.0] * count
    series["early_education_service_value"] = [0.0] * count
    series["combined_resources"] = list(series["financial_resources"])
    return {
        "version": 1,
        "year": year,
        "axis_order": "first_axis_fastest",
        "series": series,
    }


def api_v2_request_body(situation: dict[str, Any], year: str) -> dict[str, Any]:
    """The inline calculation request API v2 takes: plain values for ``year``.

    validate_uk_household has checked that every value is keyed by ``year``,
    the one year the household names, so each becomes its plain value, and
    ``null`` asks for the value to be calculated. Groups' ``members`` lists are
    sent as they are. API v2 takes the axes in the request's own ``axes``
    field, not inside the household.
    """
    household = {
        plural: {
            name: {
                variable: (
                    values
                    if plural != "people" and variable == "members"
                    else values[year]
                )
                for variable, values in entity.items()
            }
            for name, entity in situation[plural].items()
        }
        for plural in UK_PLURALS
    }
    request_body = {"country_id": "uk", "year": int(year), "household": household}
    if situation.get("axes"):
        request_body["axes"] = situation["axes"]
    return request_body


def _api_v2_credential() -> tuple[PublicApiTokenProvider | None, dict[str, str]]:
    """This backend's token provider and the headers that carry its token.

    Returns (None, {}) without the five settings, outside Modal.
    """
    try:
        tokens = public_api_tokens()
        if tokens is None:
            return None, {}
        return tokens, {"Authorization": f"Bearer {tokens.access_token()}"}
    except PublicApiSettingsError as error:
        LOGGER.error("The API v1 settings are missing or unusable. %s", error)
        raise CalculationError(
            "The UK calculation service is not configured."
        ) from None
    except PublicApiTokenError as error:
        LOGGER.error("No API v1 token for a UK calculation: %s", error)
        raise CalculationError(UNAVAILABLE_MESSAGE) from None


def calculate_on_api_v2(
    tokens: PublicApiTokenProvider,
    headers: dict[str, str],
    situation: dict[str, Any],
    year: str,
    deadline: float,
) -> CalculatedHousehold:
    """Returns the calculation's ID and the household API v2 calculated, its
    values keyed by ``year``.

    API v2 puts each plain value it is sent under the request's year, so the
    household comes back in the form /calculate answered for this backend's
    year-keyed values. A 401 is logged and returned like any other refusal. No
    new token is requested: it would carry the same grant from Auth0, so API v1
    would refuse it too until the grant changes (backend/public_api_token.py).

    API v2's error messages are not logged: they can quote the household's
    input values, which this backend does not log. The calculation's ID finds
    its job, and the message with it, in API v2's records.
    """
    try:
        return calculate_household(
            tokens.settings.api_url,
            headers,
            api_v2_request_body(situation, year),
            deadline,
        )
    except HouseholdCalculationRefused as error:
        if error.status_code == 401:
            LOGGER.error(
                "%s API v1's service refused client %s. Check that the client's "
                "grant in Auth0 holds the internal_api:access permission, and "
                "that its tenant and audience match. No new token is requested: "
                "it would carry the same grant and be refused too. Once the "
                "grant is corrected, the stored token still lacks the "
                "permission, so clear the token store (modal dict clear %s) and "
                "redeploy, as backend/README.md says.",
                error,
                tokens.settings.client_id,
                TOKEN_STORE_NAME,
            )
            raise CalculationError(UNAVAILABLE_MESSAGE) from error
        LOGGER.error("%s", error)
        if 400 <= error.status_code < 500 and error.status_code != 429:
            raise CalculationError(NOT_COMPLETED_MESSAGE) from error
        raise CalculationError(UNAVAILABLE_MESSAGE) from error
    except HouseholdCalculationFailed as error:
        LOGGER.error(
            "UK household calculation %s failed with code %s.",
            error.calculation_id,
            error.code,
        )
        raise CalculationError(NOT_COMPLETED_MESSAGE) from error
    except HouseholdCalculationTimedOut as error:
        LOGGER.error(
            "%s It did not finish within %s seconds of the request's start.",
            error,
            UK_CALCULATION_TIME_LIMIT_SECONDS,
        )
        raise CalculationError(TIME_LIMIT_MESSAGE) from error
    except HouseholdCalculationError as error:
        LOGGER.error("A UK household calculation gave no result: %s", error)
        raise CalculationError(UNAVAILABLE_MESSAGE) from error


def _website_retry_wait_seconds(response: httpx.Response) -> float:
    """Retry-After in whole seconds (at least 2), or the firewall's window."""
    retry_after = response.headers.get("Retry-After", "").strip()
    if re.fullmatch(r"[0-9]{1,4}", retry_after):
        return max(int(retry_after), MINIMUM_WEBSITE_RETRY_WAIT_SECONDS)
    return WEBSITE_RATE_LIMIT_WAIT_SECONDS


def calculate_through_website(situation: dict[str, Any], deadline: float) -> Any:
    """Returns the household www.policyengine.org's route calculated.

    The route takes /calculate's household, axes included, and answers as
    /calculate does: {status, message, result}. A 429 is posted again after
    its wait when that leaves time before ``deadline``.
    """
    while True:
        try:
            response = httpx.post(
                WEBSITE_HOUSEHOLD_CALCULATION_URL,
                json={"country": "uk", "household": situation},
                timeout=request_timeout(deadline),
                follow_redirects=False,
            )
            if response.status_code == 429:
                wait_seconds = _website_retry_wait_seconds(response)
                if time.monotonic() + wait_seconds < deadline:
                    LOGGER.warning(
                        "www.policyengine.org's household calculation route "
                        "answered 429; posting again in %s seconds.",
                        wait_seconds,
                    )
                    time.sleep(wait_seconds)
                    continue
            response.raise_for_status()
            data = response.json()
        except httpx.HTTPError as error:
            # The request had the time left, so failing at the deadline means
            # the time limit was reached.
            if time.monotonic() >= deadline:
                raise CalculationError(TIME_LIMIT_MESSAGE) from error
            raise CalculationError(UNAVAILABLE_MESSAGE) from error
        except ValueError as error:
            raise CalculationError(UNAVAILABLE_MESSAGE) from error
        break
    if not isinstance(data, dict) or data.get("status") == "error":
        raise CalculationError(NOT_COMPLETED_MESSAGE)
    return data.get("result", data)


def calculate_uk_household(household, accounting_version=None):
    if accounting_version is not None and (
        type(accounting_version) is not int or accounting_version != 1
    ):
        raise InvalidHousehold("Unsupported accounting version.")
    requested, year, count = validate_uk_household(household)
    situation = deepcopy(household)
    if accounting_version == 1 and not any(
        v == "household_net_income" for _, _, v, _ in requested
    ):
        name = next(iter(situation["households"]))
        situation["households"][name]["household_net_income"] = {year: None}
        requested.append(("households", name, "household_net_income", year))
    deadline = time.monotonic() + UK_CALCULATION_TIME_LIMIT_SECONDS
    tokens, headers = _api_v2_credential()
    calculation_id = None
    if tokens is None:
        result = calculate_through_website(situation, deadline)
    else:
        calculated = calculate_on_api_v2(tokens, headers, situation, year, deadline)
        calculation_id, result = calculated.calculation_id, calculated.household
    if not isinstance(result, dict):
        raise CalculationError("The UK service returned incomplete results.")
    output = {"status": "ok", "result": result}
    if accounting_version == 1:
        try:
            output["accounting"] = reconcile_uk_result(
                situation, result, requested, year, count
            )
        except CalculationError as error:
            if calculation_id is not None:
                # Its job's warnings in API v2's records say which values
                # could not be calculated.
                LOGGER.error(
                    "UK household calculation %s succeeded, but its result "
                    "could not be used: %s",
                    calculation_id,
                    error,
                )
            raise
    return output
