# What leaves your machine

With a local model (llama.cpp, Ollama, LM Studio on this machine) and the default settings, the
extension makes no requests to the internet on its own. Everything below happens only when you
configure it or ask for it. This is a reading of the source; it was not measured with a packet
capture, and MCP servers, terminal commands and `config.ts` run code this list cannot cover.

## Requests that can leave the machine

| Source                                                                                     | When                                                                | Destination                                                                           | What is sent                                                                                | How to avoid it                |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------ |
| Model providers (`core/llm`)                                                               | chat, edit, autocomplete, embeddings, rerank                        | the `apiBase` of each model                                                           | prompts, which contain your code                                                            | use local models               |
| Model status item and model switching                                                      | you change or click the chat model                                  | only a server on this machine or your private network                                 | the model name, or nothing (`GET /models`)                                                  | nothing leaves the network     |
| Commit message command                                                                     | you run it                                                          | the chat model's `apiBase`                                                            | the staged diff, credentials masked, secret files withheld                                  | use a local model              |
| `web_search` tool (`tools/implementations/webResearch.ts`)                                 | the agent asks, **you approve**                                     | html.duckduckgo.com                                                                   | the query; refused if it looks like code or a credential                                    | decline, or disable the tool   |
| `@web` context provider                                                                    | you list it under `context:` and pick it                            | html.duckduckgo.com                                                                   | your message as the query, with the same refusal                                            | do not configure it            |
| `fetch_url` tool                                                                           | the agent asks, **you approve**                                     | the URL; public hosts only                                                            | the URL                                                                                     | decline, or disable the tool   |
| `research` tool                                                                            | the agent asks, **you approve**                                     | html.duckduckgo.com, then up to 6 public pages it found                               | up to 4 short queries with the same refusal as `web_search`; the URLs                       | decline, or disable the tool   |
| `research` with `kind` versions, advisories, issues                                        | the agent asks, **you approve**                                     | registry.npmjs.org, pypi.org, crates.io; api.osv.dev; api.github.com                  | name of the package and, for advisories, its installed version; for issues the search words |
| Databases (`core/database`)                                                                | you connect one in the settings, or **approve** that the agent does | the host you typed in, or the one of the project's configuration that the card showed | your login, SQL and its values                                                              | do not add a connection        |
| `api_request` tool                                                                         | the agent asks, **you approve each one**                            | the address on the card, no redirects                                                 | method, headers and body as on the card (secrets are covered there)                         |
| `fetch_url_content` tool (experimental)                                                    | the agent asks, **you approve**                                     | the URL                                                                               | the URL                                                                                     | leave experimental tools off   |
| `@url` context provider, favicons                                                          | you give a URL                                                      | that site                                                                             | the URL                                                                                     | do not use it                  |
| Docs indexing, local crawler                                                               | you add a docs site                                                 | that site only                                                                        | page requests                                                                               | do not add docs                |
| Docs indexing, GitHub                                                                      | the docs site is on github.com                                      | api.github.com                                                                        | repository name, your token if set                                                          | do not add such a site         |
| Docs indexing, **hosted** crawler                                                          | a docs entry says `useLocalCrawling: false`                         | proxy-server-blue-l6vsfbzhba-uw.a.run.app                                             | the start URL and crawl limits, extension version, OS, an install id                        | leave `useLocalCrawling` unset |
| Chromium for crawling                                                                      | you accept the prompt to install it                                 | the Chromium download host                                                            | nothing of yours                                                                            | decline                        |
| Add Model form                                                                             | you select Ollama or OpenRouter, or press fetch models              | ollama.com, openrouter.ai, or the provider                                            | the API key for providers that need one                                                     | type the model name by hand    |
| Ollama "install model"                                                                     | you press it                                                        | registry.ollama.ai                                                                    | the model name                                                                              | pull the model yourself        |
| Context providers `google`, `discord`, `issue`, `gitlab-mr`, `jira`, `greptile`, `http`    | you configure them with a key or URL and use them                   | serper.dev, discord.com, GitHub, GitLab, your Jira, greptile.com, your URL            | the query and your token                                                                    | do not configure them          |
| `data:` destinations in `config.yaml`                                                      | you configure them                                                  | your URL                                                                              | development events at the level you chose                                                   | do not configure them          |
| `continue.remoteConfigServerUrl` with `continue.userToken` (no longer offered in Settings) | both are set by hand                                                | your server                                                                           | chunk hashes and repository name for a shared index                                         | do not set them                |
| MCP servers                                                                                | you configure them                                                  | whatever they talk to                                                                 | whatever tools are given                                                                    | review each server             |

## Changes made to get there

- The hosted `search_web` tool, which ran **without asking**, is removed. `web_search` does the
  job from your machine and asks first.
- `@web` no longer goes through a hosted proxy.
- Docs indexing no longer sends the site's address to a hosted crawler by default.
- The Add Model form no longer contacts ollama.com and openrouter.ai when it is opened.
- There is no telemetry. The `continue.telemetryEnabled` setting, which switched nothing, is
  removed; `allowAnonymousTelemetry` is still accepted in config files and ignored.

The local crawler reads `robots.txt`, stays on the site's host (redirects elsewhere are not
followed into the index), stops at the request limit, and says why when it could read nothing.

## Kept on your disk

**Databases:** `~/.continue/databases.json` holds names, hosts and users of your connections, never a password;
those are with the editor, encrypted. The rows of a query are part of the saved chat like every result of a
tool. Datasets are in a temporary file that is gone with the window.

**Autocomplete cache** (`~/.continue/index/autocompleteCache.sqlite`):

- per entry: the completion text, a hash and length of the code before the cursor, the model,
  language and settings it belongs to (including a hash of the code after the cursor), a time,
  and the paths of the files used as context;
- the completion is the only source text, stored in plain form (no encryption);
- entries whose line or completion looks like a credential stay in memory only (a rough test);
- entries expire after 30 minutes and are dropped when a file used as context is saved;
- cached text is never written to logs.

Settings under `tabAutocompleteOptions` (`autocompleteOptions` in YAML):
`cachePersist: false` keeps the cache in memory only and empties the file;
`cacheRetentionMinutes` changes the 30 minutes. The command
**Continue: Clear Autocomplete Cache** removes everything at once.

**Development log** (`~/.continue/dev_data`): no prompts or code by default. See the README.
