# Embedding provider configuration

Agent-Memory supports web configuration for an embedding provider.

OpenAI is the first provider.

The configuration is disabled until an administrator saves a valid HTTP or HTTPS endpoint, API key, model and positive vector dimension.

The endpoint must not name the server itself (for example `localhost` or `127.0.0.1`), and must not have credentials, a query or a fragment. An address of a private network is accepted. With `http`, the API key and the texts travel without encryption.

Saving a configuration sends one probe request before enabling it.

The API key is never returned by the API or displayed by the Panel.

A runtime HTTP 401 or 403 disables the configuration version that made the request.

The search for repeated tasks uses this provider. It is off unless the Core setting `memory.skillSuggestions.enabled` is true. For each task it sends two texts that the server model wrote: the kind of work and a summary. A text with a URL, an IP address, an email address, a ticket key or a path of a machine is not sent. A path of a machine begins at its root or home folder, such as `/srv/app/x`, `~/x` or `C:\x`. A path from a leading slash that is not a route of an API (`/api/…`, `/v1/…`) is not sent either, and an import alias such as `@/app/x` is not sent, because `app` is also a root folder. A path inside a project, such as `src/main.ts`, and an API route, such as `/v3/skill/list`, can be sent. After a call to this provider fails, the search waits, and then sends one fixed word as a test, with no text of a session, before it sends the texts of a task again. While no provider is on, the task waits. While the search is off, a save or turning the provider on sends only the probe.

Conversations and memories are never sent to this provider. Memory search uses the `memory.embedding` section of the Core configuration file.
