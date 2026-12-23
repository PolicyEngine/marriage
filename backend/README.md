# Marriage calculator household API

This app-owned service runs `policyengine-us==1.824.1`, verified against the
[PyPI release](https://pypi.org/project/policyengine-us/1.824.1/) on September 8,
2026. The model and transitive dependencies are pinned by `uv.lock`. The public
v1 API's older model does not yet expose the same nationwide childcare programs
and current Head Start household treatment. UK calculations run on PolicyEngine's
UK model outside this service: on API v2's household calculations in
production, as `POST /uk/calculate` below describes.

From the repository root:

```sh
uv sync --project backend --frozen
uv run --project backend uvicorn backend.web:web_app --port 8012
uv run --project backend pytest backend/tests
uv run --project backend python -m backend.simulation --metadata /tmp/marriage-current-metadata.json
```

`POST /us/calculate` accepts:

```json
{"household": {"people": {}, "families": {}, "marital_units": {}, "tax_units": {}, "spm_units": {}, "households": {}}, "include_head_start_benefits": false}
```

Populate those entity collections with the existing v1 household shape. Set a
variable's annual value to `null` to request its calculated result. The response
is `{ "status": "ok", "result": <same household with outputs filled>,
"model_version": "1.824.1" }`. One or two employment-income axes return arrays
for each requested entity; the first axis varies fastest. Annual requests for
monthly money variables sum the 12 months through the model; annual categorical
inputs are dispatched to each month through the model's input rules.

Without versioned accounting, `include_head_start_benefits` controls the model's parameter for counting the
noncash value of Head Start and Early Head Start in net income. It does not
change the programs' calculated eligibility or amounts. Arbitrary reforms are
not accepted.

Add `"accounting_version": 1` to receive an `accounting` object alongside the
raw model `result`. Its `series` contains annual numeric arrays aggregated to
the household: one value for a scalar request, or one per income-axis point.
Boolean outputs are numeric counts. The object also identifies its `version`,
calculation `year`, `model_version`, and `axis_order: "first_axis_fastest"`.

The accounting separates `financial_resources`, `healthcare_service_value`,
and `early_education_service_value`. Their sum is `combined_resources`.
`household_net_income` aliases financial resources, while
`household_net_income_including_health_benefits` adds only healthcare value.
Head Start and Early Head Start remain available as `head_start_service_value`
and `early_head_start_service_value`; their financial-benefit entries are zero.
This version does not change when `include_head_start_benefits` changes.

Financial resources equal model `household_market_income`, plus normalized
`household_benefits` and `household_refundable_tax_credits`, less
`household_tax_before_refundable_credits`, `household_health_costs`, and
`childcare_cost_deducted`. The benefits exclude healthcare/education service
values and replace state childcare payments with the reduction in family
spending. The accounting resolves state-benefit composition from the model's
parameters for the requested year. `childcare_provider_payment` preserves the
full payment, `child_care_subsidies` is the recognized spending reduction,
`childcare_out_of_pocket` is the model's actual family cost, and
`childcare_cost_deducted` is that cost plus the recognized subsidy. This deducts
childcare once, including Vermont's collectible family share.

`POST /uk/calculate` accepts `household` and optional `accounting_version: 1`.
With this backend's own credential (see below), it submits the household to
API v2's `POST /v2/household-calculations` on API v1's service
(`POLICYENGINE_API_URL`): each value as a plain value for the household's one
year (`null` for a value to calculate), and the axes in the request's own
`axes` field. It then reads `GET /v2/household-calculations/{id}` until the
calculation succeeds or fails (`household_calculation_client.py`): every second
for the first 10 seconds after the submission is accepted, when a warm
calculation usually finishes, then every 2 seconds, as policyengine-app-v2's
helper does. API v2 saves no household or policy record for these
calculations, but keeps the household it was sent and the result with the
calculation's job. The request has 110 seconds from its start, token request included, which leaves
time within the Modal function's 120-second timeout and the page's own
120-second limit; a calculation that has not finished by then is answered with
a 500. Each request to API v1's service is given the time left, at least 1
second, and at most 30 seconds for a read, as in policyengine-app-v2's helper;
httpx applies that to each connection and each read separately, so a request
in progress can end a little after the limit. A submission is sent
again only when no calculation can exist: a connection that failed before the
request was sent, or API v2's own 503. Reads are retried after 429, 502, 503,
504, a refused or broken connection or a timeout, 2 seconds later or after
Retry-After when that is longer. Each failure after the submission is logged
with the calculation's ID, including a succeeded calculation whose result lacks
a value the accounting needs. API v2's error messages are not logged, since they
can quote the household's input values.

The calculated household comes back with each value keyed by the year, as
`/calculate` answered it, and stays in `result`. The versioned series subtracts
entered rent from net income only for renters, exposes that deduction as
`rent_deducted`, and aliases the result as `financial_resources` and
`combined_resources`. This preserves the calculator's existing UK rent
treatment; the backend applies no new policy rules.

Send `ccdf_participation_filter: true` when a funded childcare slot is available.
The filter immediately returns for households outside Vermont. Vermont's
model eligible-child set also determines participating children for payments
and copayment allocation. The adapter calculates the model's monthly eligibility
for every person, then restricts participation to those with positive entered
`pre_subsidy_childcare_expenses`. It preserves all model eligibility tests and
never forces an ineligible child eligible. The flag changes only simulation
inputs, not shared model definitions. Explicit Vermont child eligibility inputs
are rejected when this filter is enabled.

The same Vermont adapter assumes providers collect the model-computed family
share. For each month, actual childcare expense is the larger of zero, gross
price less the provider payment, and the collectible family share when a funded
payment and positive paid-care expenses exist. The adapter sums those amounts
into the model's annual `childcare_expenses` input, so SNAP deductions and CDCC
expense allocation use the corrected cost. Raw provider payments and the
model's `vt_ccfap_family_share` remain unchanged outputs. A zero final state
payment for an unavailable funded place preserves the family's gross expenses.

`GET /us/metadata` exposes all variables and the parameter values needed to
resolve aggregate composition. `?full=true` additionally exposes documentation
and all scalar parameters. `GET /health` returns the pinned model version.
All requested calculations must succeed: invalid inputs return 422, or 400 when a
US number variable is given text that isn't a number; calculation errors return
500 with the variable name. No missing results become zero.

Requests support one household, at most 12 people, 512 requested outputs, one
year from 2022 through 2035, and at most two axes of 33 points each. The JSON body
limit is 256 KiB. The service neither stores nor logs household inputs.

## API v1 credential

The UK adapter sends this backend's own Auth0 client-credentials token to API
v1's service in `Authorization: Bearer`, with each submission and each read.
API v1's service serves API v2's `/v2/` routes too. The Modal secret
`marriage-household-api-policyengine-api` (workspace `policyengine`) provides
five variables at run time:

| Variable | Production value |
| --- | --- |
| `POLICYENGINE_API_URL` | `https://api.policyengine.org` |
| `POLICYENGINE_API_AUTH0_DOMAIN` | `policyengine-api.uk.auth0.com`, a host name without a scheme |
| `POLICYENGINE_API_AUTH0_AUDIENCE` | `https://api.policyengine.org/` |
| `POLICYENGINE_API_AUTH0_CLIENT_ID` | the `marriage-household-api (Modal)` client |
| `POLICYENGINE_API_AUTH0_CLIENT_SECRET` | that client's secret |

`modal_app.py` attaches the secret to `HouseholdAPI`, and deploying fails if
the secret or any of its five keys is missing. `public_api_token.py`, copied
from the policyengine-api-access skill, requests one token and keeps it until
five minutes before it expires (tokens last 24 hours): in memory, and in the
Modal Dict `marriage-household-api-public-api-token`, which the first UK
request creates if it does not exist yet. So containers share one token
instead of each asking Auth0 for its own. Only the token and its replacement
time are stored.

A token request that Auth0 refuses, redirects, breaks off or answers without a
token, or that times out, returns the usual 500 "unavailable" error and sends
nothing to API v1's service. The 10-second token timeout applies to each
connection and each read of the token request; the 110-second limit counts from
the start of the UK request, so the token request's time comes out of it.
A 401 from API v1's service is logged with the client ID and is never answered
with a new token: a new token would carry the same grant from Auth0, so it
would be refused too until the grant changes. Check that the client's grant in
Auth0 holds the `internal_api:access` permission, and that its tenant and
audience match. Once the grant is corrected, the stored token still lacks the
permission until it is replaced, up to 24 hours later, so clear the token Dict
and redeploy, as "To stop using a token before it expires" below says.
Neither the client secret nor the token is logged.

Outside Modal, without any of the five variables, as in local runs and the
manual live UK workflow, the adapter posts each UK household to
www.policyengine.org's household calculation route (`POST
/api/household/calculate`, in policyengine-app-v2's website) as
`{"country": "uk", "household": ...}`. That route needs no credential from its
caller, adds the website's own, and answers as `/calculate` does. It has the
same 110 seconds. The website's firewall allows 30 household calculations a
minute from one IP address, counted in fixed 60-second windows, and answers 429
without `Retry-After` over that. The adapter then waits 60 seconds, or for a
`Retry-After` the answer gives (at least 2 seconds), and posts again, unless the
wait would reach the 110-second limit.
Inside a Modal container the five are required, so empty values in the secret
fail every UK request instead of silently dropping the credential. Setting
only some of them is refused everywhere, and so is a `POLICYENGINE_API_URL`
that is not an https URL. Each of these failures is a 500 whose log names the
variables and no value.

Containers restored from a memory snapshot keep the environment the snapshot
was taken with, so redeploy after changing the secret. To stop using a token
before it expires, clear the Dict
(`modal dict clear marriage-household-api-public-api-token`) and redeploy.

Don't run `modal serve` on this app. It attaches the same production secret
and token Dict, so code under development would call production API v1's
service with the production client. No staging client exists for this backend.

## Deployment

Deploy with the intended PolicyEngine Modal workspace selected:

```sh
env -u MODAL_TOKEN_ID -u MODAL_TOKEN_SECRET uv run --project backend modal deploy backend/modal_app.py
```

Read the actual endpoint URL from that command's output. The app uses 2 CPUs and
8 GiB per container, at most 8 containers, three simultaneous requests per
container, and a 120-second timeout. No container runs while the app is idle:
containers scale down after 300 seconds without requests, so the first request
after that waits for a cold start. Memory snapshots retain the initialized
model for those cold starts, so a new container restores it instead of
rebuilding it.
