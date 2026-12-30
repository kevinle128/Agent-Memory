# Decision provider configuration

Agent-Memory supports web configuration for a decision provider.

JEV is the first provider.

The configuration is disabled until a System Admin saves a valid HTTPS endpoint, API key and model.

Saving a configuration sends one probe request before enabling it.

The API key is never returned by the API, shown in the Panel, or written to request traces.

A runtime HTTP 401 or 403 disables the configuration version that made the request.

The Model Provider page provides separate controls for the Decision Provider and Embedding Provider.

Decision audit records are available through the System Admin decision-records API.

While a System Admin has chosen JEV for the step "Confirm repeated work" (`/v3/meta/skill-pair/update`), the search for repeated tasks (`memory.skillSuggestions.enabled`) asks this provider whether two tasks are the same kind of work, and checks each group of tasks. It sends the kind of work and the summary of each task, and the name of one skill of the team. It never sends a conversation. After a call to this provider fails, the search waits, and then sends one short fixed test question, with no text of a session, before it asks for a session again. While no provider is on, the task waits. With a model of a source chosen for that step, the search does not call this provider and does not need it.
