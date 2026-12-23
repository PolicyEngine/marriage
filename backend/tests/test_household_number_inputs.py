"""The US route gives the model numbers and refuses other text."""

from copy import deepcopy

import policyengine_us
import pytest
from backend.simulation import get_system
from backend.web import web_app
from fastapi.testclient import TestClient


def household(income=15000):
    return {
        "people": {
            "you": {
                "age": {"2026": 40},
                "employment_income": {"2026": income},
                "is_ssi_disabled": {"2026": True},
            },
            "child": {"age": {"2026": 3}},
        },
        "families": {"family": {"members": ["you", "child"]}},
        "marital_units": {
            "you": {"members": ["you"]},
            "child": {"members": ["child"], "marital_unit_id": {"2026": 1}},
        },
        "tax_units": {"tax": {"members": ["you", "child"], "eitc": {"2026": None}}},
        "spm_units": {"spm": {"members": ["you", "child"]}},
        "households": {
            "home": {"members": ["you", "child"], "state_name": {"2026": "CA"}}
        },
    }


@pytest.fixture
def given_to_the_model(monkeypatch):
    """The households the route builds a simulation from."""
    received = []
    get_system()

    class Simulation(policyengine_us.Simulation):
        def __init__(self, tax_benefit_system, situation):
            received.append(deepcopy(situation))
            super().__init__(tax_benefit_system=tax_benefit_system, situation=situation)

    monkeypatch.setattr("backend.simulation.Simulation", Simulation)
    return received


def post(source, **options):
    return TestClient(web_app).post(
        "/us/calculate", json={"household": source, **options}
    )


def eitc(response):
    return response.json()["result"]["tax_units"]["tax"]["eitc"]["2026"]


def test_an_ordinary_household_is_unchanged(given_to_the_model):
    response = post(household())
    assert response.status_code == 200
    assert eitc(response) > 0
    assert given_to_the_model == [household()]


@pytest.mark.parametrize("text", ["15000", " 15000 "])
def test_number_text_reaches_the_model_as_a_number(given_to_the_model, text):
    response = post(household(text))
    assert response.status_code == 200
    assert eitc(response) == eitc(post(household()))
    assert given_to_the_model == [household(), household()]
    # The answer repeats the request's own values.
    you = response.json()["result"]["people"]["you"]
    assert you["employment_income"]["2026"] == text


@pytest.mark.parametrize("ccdf_participation_filter", [False, True])
@pytest.mark.parametrize("text", ["abc", "12 apples", "1,200", "nan", ""])
def test_other_text_is_refused_before_the_model(
    given_to_the_model, text, ccdf_participation_filter
):
    response = post(
        household(text), ccdf_participation_filter=ccdf_participation_filter
    )
    assert response.status_code == 400
    assert response.json() == {
        "status": "error",
        "message": "Value at `people/you/employment_income/2026` must be a number, "
        "but it is text.",
    }
    assert given_to_the_model == []


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (
            {"unknown": {"2026": "abc"}},
            "Unknown or misplaced variable: unknown.",
        ),
        ({"age": {"abc": 40}}, "Years must be between 2022 and 2035."),
        ({"age": {"2026": ["abc"]}}, "age must be a scalar input."),
    ],
)
def test_the_apps_own_errors_are_unchanged(given_to_the_model, change, message):
    source = household()
    source["people"]["you"].update(change)
    response = post(source)
    assert response.status_code == 422
    assert response.json() == {"status": "error", "message": message}
    assert given_to_the_model == []


def test_a_model_that_does_not_start_is_still_a_422(monkeypatch):
    get_system()

    def fail(**_):
        raise ValueError("a detail of the model")

    monkeypatch.setattr("backend.simulation.Simulation", fail)
    response = post(household())
    assert response.status_code == 422
    assert response.json() == {
        "status": "error",
        "message": "The model could not initialize this household.",
    }
