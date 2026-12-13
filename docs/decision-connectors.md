# Decision connectors (not wired into ForgeHands)

The dependency-free `DecisionClient` covers the shared text subset of [System One](https://docs.system-one.dev/en/docs/api) and [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions): boolean probabilities, categorical choices, and an ordered scoring rubric. This is the native OpenAI Decisions endpoint, not structured generation through Responses. Configure the protocol, full endpoint (for example `https://api.openai.com/v1/decisions` or `https://system-one.dev/v1/systemone`), and model explicitly. Supply a credential only through trusted application configuration. There is no automatic provider fallback, network request at initialization, or ForgeHands environment option in this patch.

## Future ForgeHands composition

Use **ModelServices** as a working design name: one instance per application bootstrap, injected into consumers, not a process-wide singleton. It can expose separate decision and language-model capabilities later; do not make generation implement the decision interface. Keep account settings, credentials and model selection at that composition boundary. Validate evidence independently of confidence, minimize what is sent, and do not send private tickets to public services without authorization.

For the catalog, a provider-backed classification would be an advisory input, not a label, closure or worker trigger. Full catalog integration, OpenHands profiles, deployment and real requests are out of scope here.
