# Household journey browser checks

The `Household journey browser checks` workflow runs Chromium on a hosted Linux
runner at desktop and mobile sizes. It covers step focus, retained answers on
Back, repeated validation errors, US childcare follow-ups, UK housing and other
income, and focus restoration after edit Save, Cancel, and Escape. The workflow
uploads screenshots, an HTML report, and traces for failures.

The tests run the real production frontend and intercept calculation requests
with the committed synthetic accounting fixture. They verify inputs and request
construction, not tax or benefit amounts. They never send test households or
income grids to a production calculation service. The existing `Calculator
checks` workflow tests the pinned US engine separately.

Run browser checks in CI, away from the active desktop. A manual workflow can
set `target_url` to an existing preview or public calculator URL. Without a
URL, the workflow builds and serves the reviewed checkout. On policyengine.org,
the tests visit the actual `/us/marriage` and `/uk/marriage` routes; previews use
the app's `country` query parameter. Deployed checks exercise that deployment's
UI with the same synthetic response scope.

The browser context blocks Google Analytics before navigation for both local
and deployed checks. Only root API paths `/us/calculate` and `/uk/calculate`
receive fixture responses. A page prefix such as `/us/marriage` is fine. If
the deployment's API URL has a path prefix such as `/api`, update
`calculationRoute` in `journey-fixture.mjs` to include it. The guard aborts
and reports every other non-analytics POST.
