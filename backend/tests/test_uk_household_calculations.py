"""The UK adapter's calculations on API v2's /v2/household-calculations.

With the five POLICYENGINE_API_* settings, as the Modal secret provides them,
the adapter submits each UK household to /v2/household-calculations on API v1's
service, then reads the calculation every two seconds until it succeeds or
fails, for at most 110 seconds from the start of the request. Without them, as
in local runs and the manual live UK workflow, it posts the household to
www.policyengine.org's household calculation route, which adds the website's
own credential. These tests replace the token provider, httpx and the clock
with in-process fakes.
"""

import logging
import time
from copy import deepcopy
from types import SimpleNamespace

import backend.uk as uk_module
import httpx
import pytest
from backend.simulation import CalculationError
from backend.uk import calculate_uk_household

API_URL = "https://public-api.example.test"
SUBMISSION_URL = f"{API_URL}/v2/household-calculations"
CALCULATION_ID = "3f2b0c9e-5d1a-4c55-9a51-0e6f1b2c7d84"
READ_URL = f"{SUBMISSION_URL}/{CALCULATION_ID}"
WEBSITE_URL = "https://www.policyengine.org/api/household/calculate"
CLIENT_ID = "client-for-these-tests"
ACCESS_TOKEN = "token-for-these-tests"
UNAVAILABLE_MESSAGE = "The UK calculation service is unavailable. Try again."
NOT_COMPLETED_MESSAGE = "The UK calculation service could not complete the request."
TIME_LIMIT_MESSAGE = "The UK calculation took too long. Try again."
STARTING_MONOTONIC_SECONDS = 1000.0
CALCULATED_NET_INCOME = 40000
CALCULATED_UNIVERSAL_CREDIT = 1200


def uk_household(axis_points=None):
    """A UK household as the page sends it: every value keyed by the year."""
    household = {
        "people": {
            "you": {"age": {"2026": 35}, "employment_income": {"2026": 30000}}
        },
        "benunits": {
            "family": {"members": ["you"], "universal_credit": {"2026": None}}
        },
        "households": {
            "home": {
                "members": ["you"],
                "rent": {"2026": 12000},
                "tenure_type": {"2026": "RENT_PRIVATELY"},
                "household_net_income": {"2026": None},
            }
        },
    }
    if axis_points is not None:
        household["axes"] = [
            [
                {
                    "name": "employment_income",
                    "count": axis_points,
                    "index": 0,
                    "min": 0,
                    "max": 60000,
                    "period": "2026",
                }
            ]
        ]
    return household


def submitted_household(household):
    """The household as API v2 takes it: plain values, no axes."""
    plain_household = {}
    for plural, records in household.items():
        if plural == "axes":
            continue
        plain_household[plural] = {
            record_name: {
                variable_name: (
                    value if variable_name == "members" else value["2026"]
                )
                for variable_name, value in record.items()
            }
            for record_name, record in records.items()
        }
    return plain_household


class FakeClock:
    """Stands in for time.monotonic and time.sleep; sleeping moves it forward."""

    def __init__(self):
        self.monotonic_seconds = STARTING_MONOTONIC_SECONDS
        self.sleeps = []

    def monotonic(self):
        return self.monotonic_seconds

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.monotonic_seconds += seconds


class FakeTokenProvider:
    settings = SimpleNamespace(api_url=API_URL, client_id=CLIENT_ID)

    def access_token(self):
        return ACCESS_TOKEN


def json_answer(status_code, body, method, url, headers=None):
    return httpx.Response(
        status_code,
        json=body,
        headers=headers,
        request=httpx.Request(method, url),
    )


def accepted_answer(calculation_id=CALCULATION_ID, calculation_status="pending"):
    item = {
        "calculation_id": calculation_id,
        "status": calculation_status,
        "country_id": "uk",
        "household_id": None,
        "policy_id": None,
        "dynamic_id": None,
        "year": 2026,
    }
    return json_answer(
        202,
        {"status": "ok", "message": None, "result": {"item": item}},
        "POST",
        SUBMISSION_URL,
    )


def api_v2_error_answer(status_code, method="POST", url=SUBMISSION_URL, **extra):
    return json_answer(
        status_code,
        {"status": "error", "message": f"Answered {status_code}", **extra},
        method,
        url,
    )


class FakeApiV2:
    """Stands in for httpx.post and httpx.get on /v2/household-calculations.

    Each list of answers is used in order: an httpx.Response, an exception to
    raise, or a calculation status for a read. Once a list is used up, a
    submission is accepted and a read finds the calculation succeeded.
    """

    def __init__(self, clock):
        self.clock = clock
        self.submissions = []
        self.reads = []
        self.submission_answers = []
        self.read_answers = []

    def post(self, url, **options):
        self.submissions.append(
            {"url": url, "at": self.clock.monotonic_seconds, **options}
        )
        answer = self.submission_answers.pop(0) if self.submission_answers else None
        if isinstance(answer, Exception):
            raise answer
        return answer if answer is not None else accepted_answer()

    def get(self, url, **options):
        self.reads.append({"url": url, "at": self.clock.monotonic_seconds, **options})
        answer = self.read_answers.pop(0) if self.read_answers else "succeeded"
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, httpx.Response):
            return answer
        return self.calculation_answer(answer)

    def calculation_answer(self, calculation_status, error=None):
        result = None
        if calculation_status == "succeeded":
            result = {
                "household": self.calculated_household(),
                "warnings": [],
                "spm_config": None,
                "spm_provenance": None,
            }
        item = {
            "calculation_id": CALCULATION_ID,
            "country_id": "uk",
            "household_id": None,
            "policy_id": None,
            "dynamic_id": None,
            "year": 2026,
            "catalog_version_id": "0b8d7c55-0b3c-4a3e-8d6c-9f1a2b3c4d5e",
            "country_package_version": "2.174.1",
            "policyengine_version": "6.20.4",
            "status": calculation_status,
            "created_at": "2026-12-02T10:00:00Z",
            "started_at": None,
            "completed_at": None,
            "result": result,
            "error": error,
        }
        return json_answer(
            200,
            {"status": "ok", "message": None, "result": {"item": item}},
            "GET",
            READ_URL,
        )

    def calculated_household(self):
        """The submitted household as sim answers it: each value keyed by year,
        with the requested values calculated, a list per point with axes."""
        submission = self.submissions[-1]["json"]
        year = str(submission["year"])
        axes = submission.get("axes") or []
        points = 1
        for axis_group in axes:
            points *= axis_group[0]["count"]
        calculated = {
            "households": {"home": {"household_net_income": CALCULATED_NET_INCOME}},
            "benunits": {"family": {"universal_credit": CALCULATED_UNIVERSAL_CREDIT}},
        }
        household = {}
        for plural, records in submission["household"].items():
            household[plural] = {}
            for record_name, record in records.items():
                household[plural][record_name] = {}
                for variable_name, value in record.items():
                    if variable_name == "members":
                        household[plural][record_name][variable_name] = value
                        continue
                    if value is None:
                        value = calculated[plural][record_name][variable_name]
                    if axes:
                        value = [value] * points
                    household[plural][record_name][variable_name] = {year: value}
        return household


@pytest.fixture
def clock(monkeypatch):
    fake_clock = FakeClock()
    monkeypatch.setattr(time, "monotonic", fake_clock.monotonic)
    monkeypatch.setattr(time, "sleep", fake_clock.sleep)
    return fake_clock


@pytest.fixture
def credentials(monkeypatch):
    """This backend's credential, as the Modal secret's five settings give it."""
    monkeypatch.setattr(uk_module, "public_api_tokens", FakeTokenProvider)


@pytest.fixture
def api_v2(monkeypatch, clock):
    fake_api_v2 = FakeApiV2(clock)
    monkeypatch.setattr(httpx, "post", fake_api_v2.post)
    monkeypatch.setattr(httpx, "get", fake_api_v2.get)
    return fake_api_v2


def test_household_is_submitted_as_plain_values_for_its_year(
    credentials, api_v2, clock
):
    household = uk_household(axis_points=2)
    original_household = deepcopy(household)

    response = calculate_uk_household(household, 1)

    [submission] = api_v2.submissions
    assert submission["url"] == SUBMISSION_URL
    assert submission["json"] == {
        "country_id": "uk",
        "year": 2026,
        "household": submitted_household(household),
        "axes": household["axes"],
    }
    assert submission["headers"] == {"Authorization": f"Bearer {ACCESS_TOKEN}"}
    assert submission["follow_redirects"] is False
    assert submission["timeout"] == pytest.approx(110)
    assert household == original_household
    assert response["result"]["households"]["home"]["household_net_income"] == {
        "2026": [CALCULATED_NET_INCOME] * 2
    }
    assert response["accounting"]["series"]["household_net_income"] == [28000] * 2


def test_household_net_income_is_requested_for_the_accounting(credentials, api_v2):
    household = uk_household()
    del household["households"]["home"]["household_net_income"]

    response = calculate_uk_household(household, 1)

    [submission] = api_v2.submissions
    home = submission["json"]["household"]["households"]["home"]
    assert home["household_net_income"] is None
    assert "axes" not in submission["json"]
    assert response["accounting"]["series"]["financial_resources"] == [28000]


def test_calculation_is_read_every_two_seconds_until_it_succeeds(
    credentials, api_v2, clock
):
    api_v2.read_answers = ["running", "running", "succeeded"]

    response = calculate_uk_household(uk_household(), 1)

    assert [read["url"] for read in api_v2.reads] == [READ_URL] * 3
    assert clock.sleeps == [2, 2, 2]
    assert all(
        read["headers"] == {"Authorization": f"Bearer {ACCESS_TOKEN}"}
        and read["follow_redirects"] is False
        for read in api_v2.reads
    )
    assert len(api_v2.submissions) == 1
    assert response["status"] == "ok"
    assert response["result"]["benunits"]["family"]["universal_credit"] == {
        "2026": CALCULATED_UNIVERSAL_CREDIT
    }
    assert response["accounting"]["series"]["universal_credit"] == [
        CALCULATED_UNIVERSAL_CREDIT
    ]


def test_failed_calculation_is_reported_with_its_id(credentials, api_v2, caplog):
    api_v2.read_answers = [
        api_v2.calculation_answer(
            "failed",
            error={
                "code": "invalid_inputs",
                "message": "Unrecognized inputs",
                "input_errors": [],
                "spm_error": None,
            },
        )
    ]

    with caplog.at_level(logging.INFO), pytest.raises(CalculationError) as raised:
        calculate_uk_household(uk_household(), 1)

    assert str(raised.value) == NOT_COMPLETED_MESSAGE
    assert CALCULATION_ID in caplog.text
    assert "invalid_inputs" in caplog.text
    assert len(api_v2.submissions) == 1


def test_calculation_that_does_not_finish_stops_110_seconds_after_the_start(
    credentials, api_v2, clock, caplog
):
    api_v2.read_answers = ["running"] * 1000

    with caplog.at_level(logging.INFO), pytest.raises(CalculationError) as raised:
        calculate_uk_household(uk_household(), 1)

    assert str(raised.value) == TIME_LIMIT_MESSAGE
    assert len(api_v2.submissions) == 1
    assert api_v2.reads[-1]["at"] == pytest.approx(STARTING_MONOTONIC_SECONDS + 110)
    assert clock.monotonic_seconds == pytest.approx(STARTING_MONOTONIC_SECONDS + 110)
    assert all(
        read["timeout"] <= 110 for read in api_v2.reads
    )
    assert CALCULATION_ID in caplog.text


@pytest.mark.parametrize(
    "first_answer",
    [
        httpx.ConnectError("Connection refused"),
        httpx.ConnectTimeout("Timed out while connecting"),
        api_v2_error_answer(503),
    ],
    ids=["connection-refused", "connect-timeout", "api-v2-503"],
)
def test_submission_is_sent_again_only_when_no_calculation_can_exist(
    credentials, api_v2, clock, first_answer
):
    api_v2.submission_answers = [first_answer]

    response = calculate_uk_household(uk_household(), 1)

    assert len(api_v2.submissions) == 2
    assert api_v2.submissions[1]["at"] >= api_v2.submissions[0]["at"] + 2
    assert len(api_v2.reads) == 1
    assert response["status"] == "ok"


@pytest.mark.parametrize(
    "first_answer",
    [
        api_v2_error_answer(502),
        httpx.Response(
            503,
            text="Service Unavailable",
            request=httpx.Request("POST", SUBMISSION_URL),
        ),
        httpx.ReadTimeout("Timed out while reading"),
        httpx.RemoteProtocolError("Server disconnected without sending a response"),
    ],
    ids=["api-v2-502", "load-balancer-503", "read-timeout", "disconnected"],
)
def test_submission_is_not_sent_again_when_a_calculation_may_exist(
    credentials, api_v2, first_answer
):
    api_v2.submission_answers = [first_answer]

    with pytest.raises(CalculationError) as raised:
        calculate_uk_household(uk_household(), 1)

    assert str(raised.value) == UNAVAILABLE_MESSAGE
    assert len(api_v2.submissions) == 1
    assert api_v2.reads == []


@pytest.mark.parametrize(
    "first_answer",
    [
        api_v2_error_answer(429, "GET", READ_URL),
        api_v2_error_answer(502, "GET", READ_URL),
        api_v2_error_answer(503, "GET", READ_URL),
        api_v2_error_answer(504, "GET", READ_URL),
        httpx.ReadTimeout("Timed out while reading"),
        httpx.ConnectError("Connection refused"),
    ],
    ids=["429", "502", "503", "504", "read-timeout", "connection-refused"],
)
def test_read_is_retried_after_a_brief_outage(credentials, api_v2, first_answer):
    api_v2.read_answers = [first_answer, "succeeded"]

    response = calculate_uk_household(uk_household(), 1)

    assert [read["url"] for read in api_v2.reads] == [READ_URL] * 2
    assert len(api_v2.submissions) == 1
    assert response["status"] == "ok"


def test_read_waits_out_retry_after(credentials, api_v2, clock):
    api_v2.read_answers = [
        json_answer(
            503,
            {"status": "error", "message": "Busy"},
            "GET",
            READ_URL,
            headers={"Retry-After": "7"},
        ),
        "succeeded",
    ]

    calculate_uk_household(uk_household(), 1)

    assert clock.sleeps == [2, 7]


def test_refused_credential_is_reported_without_another_token(
    credentials, api_v2, caplog
):
    api_v2.submission_answers = [api_v2_error_answer(401)]

    with caplog.at_level(logging.INFO), pytest.raises(CalculationError) as raised:
        calculate_uk_household(uk_household(), 1)

    assert str(raised.value) == UNAVAILABLE_MESSAGE
    assert CLIENT_ID in caplog.text
    assert "401" in caplog.text
    assert ACCESS_TOKEN not in caplog.text
    assert len(api_v2.submissions) == 1


def test_refused_household_is_not_completed(credentials, api_v2, caplog):
    api_v2.submission_answers = [
        api_v2_error_answer(
            422, code="missing_parameters", missing_parameters=["gov.example"]
        )
    ]

    with caplog.at_level(logging.INFO), pytest.raises(CalculationError) as raised:
        calculate_uk_household(uk_household(), 1)

    assert str(raised.value) == NOT_COMPLETED_MESSAGE
    assert "422" in caplog.text
    assert api_v2.reads == []


@pytest.mark.parametrize(
    "acceptance",
    [
        accepted_answer(calculation_id=None),
        accepted_answer(calculation_id="../../v2/policies"),
        accepted_answer(calculation_status="unknown"),
        httpx.Response(
            202, text="not json", request=httpx.Request("POST", SUBMISSION_URL)
        ),
    ],
    ids=["no-id", "id-with-a-path", "unknown-status", "not-json"],
)
def test_unreadable_acceptance_is_not_read(credentials, api_v2, acceptance):
    api_v2.submission_answers = [acceptance]

    with pytest.raises(CalculationError) as raised:
        calculate_uk_household(uk_household(), 1)

    assert str(raised.value) == UNAVAILABLE_MESSAGE
    assert api_v2.reads == []


def test_without_settings_the_household_goes_to_the_website_route(api_v2, clock):
    household = uk_household(axis_points=2)
    calculated_household = deepcopy(household)
    calculated_household["households"]["home"]["household_net_income"]["2026"] = [
        CALCULATED_NET_INCOME
    ] * 2
    calculated_household["benunits"]["family"]["universal_credit"]["2026"] = [0, 0]
    api_v2.submission_answers = [
        json_answer(
            200,
            {"status": "ok", "message": None, "result": calculated_household},
            "POST",
            WEBSITE_URL,
        )
    ]

    response = calculate_uk_household(household, 1)

    [website_call] = api_v2.submissions
    assert website_call["url"] == WEBSITE_URL
    assert website_call["json"] == {"country": "uk", "household": household}
    assert "Authorization" not in (website_call.get("headers") or {})
    assert website_call["follow_redirects"] is False
    assert website_call["timeout"] == pytest.approx(110)
    assert api_v2.reads == []
    assert response["accounting"]["series"]["household_net_income"] == [28000] * 2
