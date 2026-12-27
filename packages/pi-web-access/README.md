# pi-web-access

![pi-web-access preview](https://raw.githubusercontent.com/TGYD-helige/pi/master/packages/pi-web-access/preview.png)

Pi extension for web search and URL content extraction.

## Tools

### `web_search`

Search the web for information. Also available via `/web-search <query>`. Registered when a keyed search provider is available, or when the keyless `parallel` or `keenable` provider is explicitly selected.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | yes | The search query |
| `maxResults` | number | no | Max results to return (default 5) |
| `topic` | `"general"` \| `"news"` | no | Topic category |
| `timeRange` | `"day"` \| `"week"` \| `"month"` \| `"year"` | no | Recency filter |
| `includeDomains` | string[] | no | Only include results from these domains |
| `excludeDomains` | string[] | no | Exclude results from these domains |

### `web_fetch`

Fetch a URL and return its content. Also available via `/web-fetch <url> [extraction instructions]`; instructions default to “Summarize this page.” when omitted. When `fetch.summary` is configured, the summary model processes the content using `prompt`; otherwise the fetched content is returned directly and `prompt` is retained for compatibility but ignored. Only registered when `fetch.provider` or `fetch.summary` is configured.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | string | yes | Public HTTP(S) URL; private, loopback, link-local, metadata, credentialed, and unsafe redirect destinations are rejected |
| `prompt` | string | yes | Instructions for the configured summary model; retained for compatibility but ignored when `fetch.summary` is not configured |

### `x_search`

Search X (Twitter) for posts and social media content. Only registered when xai provider has an API key. Also available via `/x-search <query>`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | yes | The search query on X |
| `allowedHandles` | string[] | no | Only include posts from these handles (max 20) |
| `excludedHandles` | string[] | no | Exclude posts from these handles (max 20) |
| `fromDate` | string | no | Start date (YYYY-MM-DD) |
| `toDate` | string | no | End date (YYYY-MM-DD) |

### `image_search`

Search the web for images. Only registered when an image search provider (`dashscope`, `unsplash`, or `deepseek`) has an API key. Also invocable directly via the `/image-search <query>` command.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | unless `image` is supplied | Image description or optional text to refine a reverse search |
| `image` | object | no | DeepSeek only. Supply a local `path` and optionally a `region` |

Set `"pi-web-access": { "imageSearch": { "provider": "deepseek" } }` and configure `DEEPSEEK_API_KEY` or `providers.deepseek.apiKey`. Automatic selection checks DashScope, Unsplash, then DeepSeek. Use `/image-search red panda` for text or `/image-search --image "photos/red panda.jpg" bamboo` for a workspace file.

The [DeepSeek Search API](https://api-docs.deepseek.com/zh-cn/api/search/) receives the query and any supplied image. Text alone uses `text_to_image`. Adding `image` selects `image_to_image`. For example, this tool call searches the left half of a photo.

```json
{
  "image": { "path": "photos/red panda.jpg", "region": { "x_max": 0.5 } },
  "query": "red panda"
}
```

Reverse search requires macOS or Linux with procfs. Use a path without symlinks. For a remote image, have the agent download it to the session workspace first using an authorized method for the site. Pass a relative or absolute path to a regular file inside that workspace. The plugin reads the file and sends DeepSeek its Base64 contents. Only use images you intend to share.

The [image limits](https://api-docs.deepseek.com/zh-cn/guides/search/) are 32 MiB and 10–8,192 pixels per side for JPEG, PNG, GIF (first frame), or WebP. Region coordinates `x_min`, `y_min`, `x_max`, and `y_max` range from 0 to 1 and default to the full image. A supplied query must contain 1–10,000 Unicode characters and include non-whitespace text.

Each result links to the image and lists its source page in `content`. DeepSeek image links expire after seven days. When the main link is missing, the tool tries the original URL, then the thumbnail, and skips results without any image link.

## Structured tool results

On Pi runtimes with structured tool support, codemode receives objects from these tools instead of parsing their Markdown. `web_search`, `x_search`, and `image_search` return `{ provider, query, answer?, results, truncated }`, where each source has `title`, `url`, `content`, and an optional `score`. `web_fetch` returns `{ url, title, content, truncated }`; content is the summary when a summary model is configured. Readable tool results remain available.

Results are bounded and `truncated` indicates shortened text or omitted sources; retained source URLs are never shortened. Failed calls return `{ error: { code, message } }` with `isError: true`, so scripts must check for `error` before reading result fields. Cancellation still aborts the call. See the [tool error migration guide](../../README.md#tool-error-migration) for existing scripts and older Pi versions.

## Providers

| Provider | Search | Fetch | X Search | Image Search | Default Base URL | Env Var | Default Model |
|----------|:------:|:-----:|:--------:|:------------:|------------------|---------|---------------|
| `cloudflare` | ✓ | ✗ | ✗ | ✗ | `https://api.cloudflare.com/client/v4` | `CLOUDFLARE_API_TOKEN` | - |
| `parallel` | ✓ | ✗ | ✗ | ✗ | `https://search.parallel.ai/mcp` | no key | - |
| `keenable` | ✓ | ✗ | ✗ | ✗ | `https://api.keenable.ai` | `KEENABLE_API_KEY` (optional) | - |
| `tinyfish` | ✓ | ✗ | ✗ | ✗ | `https://api.search.tinyfish.ai` | `TINYFISH_API_KEY` | - |
| `searchapi` | ✓ | ✗ | ✗ | ✗ | `https://www.searchapi.io/api/v1` | `SEARCHAPI_API_KEY` | - |
| `tavily` | ✓ | ✓ | ✗ | ✗ | `https://api.tavily.com` | `TAVILY_API_KEY` | - |
| `brave` | ✓ | ✗ | ✗ | ✗ | `https://api.search.brave.com` | `BRAVE_API_KEY` | - |
| `firecrawl` | ✓ | ✓ | ✗ | ✗ | `https://api.firecrawl.dev` | `FIRECRAWL_API_KEY` | - |
| `kimi` | ✓ | ✓ | ✗ | ✗ | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` | `kimi-k3` (Formula only) |
| `mimo` | ✓ | ✗ | ✗ | ✗ | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` | `mimo-v2.5-pro` |
| `zai` | ✓ | ✓ | ✗ | ✗ | `https://api.z.ai` | `ZAI_API_KEY` | - |
| `gemini` | ✓ | ✗ | ✗ | ✗ | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` | `gemini-2.5-flash` |
| `perplexity` | ✓ | ✓ | ✗ | ✗ | `https://api.perplexity.ai` | `PERPLEXITY_API_KEY` | `openai/gpt-5.5` |
| `deepseek` | ✓ | ✓ | ✗ | ✓ | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` | - |
| `openrouter` | ✓ | ✓ | ✗ | ✗ | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | `openai/gpt-4.1-mini` |
| `xai` | ✓ | ✗ | ✓ | ✗ | `https://api.x.ai/v1` | `XAI_API_KEY` | `grok-4.3` |
| `openai` | ✓ | ✗ | ✗ | ✗ | `https://api.openai.com/v1` | `OPENAI_API_KEY` | `gpt-5.5` |
| `anthropic` | ✓ | ✓ | ✗ | ✗ | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` |
| `dashscope` | ✓ | ✓ | ✗ | ✓ | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` | `qwen3.8-flash` |
| `unsplash` | ✗ | ✗ | ✗ | ✓ | `https://api.unsplash.com` | `UNSPLASH_ACCESS_KEY` | - |
| `you` | ✓ | ✓ | ✗ | ✗ | `https://ydc-index.io` | `YDC_API_KEY` | - |

### Kimi Search and Fetch

Set `search.provider` or `fetch.provider` to `"kimi"` and supply `MOONSHOT_API_KEY` or `providers.kimi.apiKey`. Choose the [search API](https://platform.kimi.com/docs/guide/best-practices-for-web-search) with `providers.kimi.searchMode`. Existing configurations without this setting now use Basic, including when Pi selects Kimi automatically. Set it to `"formula"` to keep the previous answer format or use a gateway that only supports [Formula tools](https://platform.kimi.com/docs/guide/use-official-tools).

| `searchMode` | What `web_search` returns | Filters |
|---|---|---|
| `basic` (default) | Titles, links and snippets from `/v1/tools/search` with `include_content=false` | Local domain filters. Ignores `timeRange`. |
| `pro` | Relevant passages and links from `/v1/tools/search_pro`, with the snippet as a fallback | Sends up to five distinct included sites and a UTC date window for `timeRange`. With more sites Pi applies the full list locally. |
| `formula` | A model-generated answer using `/v1/formulas/*` and `/v1/chat/completions` | No separate source list or domain and date filtering. Only this mode uses `model`. |

Basic and Pro request up to 20 results (default 5). Pi checks all returned links against both domain lists. Kimi ignores `topic`. Filters and errors never switch the selected mode. With `fetch.provider` set to `"kimi"`, `web_fetch` requests Markdown from [`/v1/tools/fetch`](https://platform.kimi.com/docs/api/tools-fetch) independently of the search mode. These REST endpoints accept a configured API root with or without `/v1`.

### DeepSeek Search and Fetch

DeepSeek uses the [Search and Fetch APIs](https://api-docs.deepseek.com/zh-cn/guides/search/): `POST /v1/tools/search` returns ranked sources with long summaries, and `POST /v1/tools/fetch` returns Markdown. Set `search.provider` and/or `fetch.provider` to `"deepseek"` and supply `DEEPSEEK_API_KEY` or `providers.deepseek.apiKey`. Existing DeepSeek settings continue to work; `model` is ignored and search no longer returns a synthesized `answer`. Both root and `/v1` base URLs are supported.

Search requests use `count` (default 5, API limit 50) and `need_content: false`; fetch a result URL for its full body. Domain filters become `site:` / `-site:` syntax, and `timeRange` becomes an `after:YYYY-MM-DD` filter (1/7/30/365 days, UTC). The complete query, including filters, must contain 1–128 Unicode characters. `topic` is ignored; use query terms to search for news. Pi checks the returned source URLs against the requested domains before applying the count. Raw DeepSeek search syntax can also be included directly in the query.

### Cloudflare Web Search

Set `search.provider` to `"cloudflare"`. The [Cloudflare Web Search REST API](https://developers.cloudflare.com/web-search/how-to-use/) requires an account ID, an API token with **Workers AI: Read** and **AI Gateway: Read** permissions, and an AI Gateway with credits or a stored provider key. The default gateway is `default`; the default search provider is `ceramic`.

```json
{
  "pi-web-access": {
    "search": { "provider": "cloudflare" },
    "providers": {
      "cloudflare": {
        "apiKey": "${CLOUDFLARE_API_TOKEN}",
        "accountId": "${CLOUDFLARE_ACCOUNT_ID}",
        "gatewayId": "default",
        "searchProvider": "ceramic"
      }
    }
  }
}
```

`apiKey` and `accountId` fall back to `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Cloudflare is also eligible for automatic selection when both are available, after the existing search providers. Configure interpolated values in user or agent settings; trusted project settings do not expand environment variables.

Cloudflare-only provider settings:

| Field | Description |
|-------|-------------|
| `accountId` | Cloudflare account ID (required; environment fallback supported). |
| `gatewayId` | AI Gateway ID (default `default`). |
| `searchProvider` | `ceramic`, `exa`, or `linkup` (default `ceramic`). |
| `byokAlias` | Optional alias of a provider key stored in AI Gateway. If it is missing on the gateway, the API fails rather than falling back to credits. |

Requests use `POST {baseUrl}/accounts/{accountId}/ai/websearch/`. Queries must contain 1–1024 characters. `maxResults` defaults to 5 and is capped at 10. Cloudflare ignores `topic` and `timeRange`. Pi applies domain filters locally. Results contain titles, URLs, and description snippets, without a synthesized answer; large snippets are truncated. Cloudflare supports search only.

You.com search returns web and news results in one call; `topic: "news"` prefers news results and applies a one-week freshness window. The Contents API (`/v1/contents`) returns clean Markdown for `web_fetch`. Get a key at [you.com/platform/api-keys](https://you.com/platform/api-keys).

Custom DashScope base URLs must point to an OpenAI-compatible Responses API root — `${baseUrl}/responses` is called for all capabilities. For the international site or a dedicated workspace endpoint, use e.g. `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. DashScope fetch uses the `web_extractor` tool and image search uses `web_search_image`; both are agent-style tools and can take minutes per call (default timeout 5 min, tune via `timeoutMs`). DashScope supports basic web search. Pi applies domain filters locally to its source URLs.

**Fetch fallback** (when `fetch.provider` is not set): Jina Reader (`r.jina.ai`, free, JS-rendered) → local HTTP GET + turndown. Both stages, including destination and redirect DNS validation, share one `timeoutMs` deadline (30 seconds by default); Jina receives at most half that budget so a slow reader still leaves time for local fallback. Jina and local response bodies are capped at 2 MiB before text/HTML conversion, and oversized responses return a marked partial prefix. The partial flag survives summarization; use a focused search or browser inspection to recover missing evidence rather than repeat the same full fetch. Configured provider adapters retain their own response and timeout policies.

## Configuration

Settings key: `pi-web-access`

Project `.pi/settings.json` values are loaded only after project trust is accepted and are not environment-interpolated. User and agent settings retain environment interpolation.

```json
{
  "pi-web-access": {
    "search": {
      "provider": "kimi"
    },
    "fetch": {
      "provider": "zai",
      "summary": {
        "provider": "amaster",
        "model": "deepseek-v4-flash"
      }
    },
    "providers": {
      "kimi": {
        "apiKey": "${MOONSHOT_API_KEY}",
        "searchMode": "basic"
      },
      "zai": {
        "apiKey": "${ZAI_API_KEY}"
      },
      "xai": {
        "apiKey": "${XAI_API_KEY}"
      }
    }
  }
}
```

### `search`

| Field | Description |
|-------|-------------|
| `provider` | Which provider to use for web search. Not set = auto-select first provider with key. Explicitly selecting `parallel` or `keenable` enables keyless search; otherwise no key means the tool is not registered. |

### `fetch`

| Field | Description |
|-------|-------------|
| `provider` | Which provider to use for URL fetching. Not set = Jina Reader → local fallback. |
| `summary` | Model config for summarizing fetched content. |
| `summary.provider` | Model provider name (resolved via pi model registry). |
| `summary.model` | Model id. |

If neither `fetch.provider` nor `fetch.summary` is configured, `web_fetch` is not registered.

### `imageSearch`

| Field | Description |
|-------|-------------|
| `provider` | Which provider to use for image search (`dashscope`, `unsplash`, or `deepseek`). Not set = auto-select first provider with key. No key at all = tool not registered. |

### `providers`

Per-provider configuration. Each provider supports:

| Field | Description |
|-------|-------------|
| `apiKey` | API key. User and agent settings support `$ENV_VAR` and `${ENV_VAR}`; only the braced form supports `:-fallback`. Project settings keep placeholders literal. |
| `baseUrl` | Override the default API endpoint. |
| `model` | Override the default model. |
| `headers` | Extra headers merged into every request. |

Environment variables serve as fallbacks when `apiKey` is not set in config.

Parallel is opt-in and supports search only: it never enables image search or `web_fetch`, and it does not perform URL fetching or extraction. When selected, search objectives and queries leave the machine for `https://search.parallel.ai/mcp`; this can include agent-generated repository context and user-supplied URLs contained in those objectives or queries. Existing automatic provider selection, provider order, and keyed provider behavior are unchanged.

Keenable is also opt-in and supports search only (no `web_fetch` or image search). Without an API key it calls the free keyless endpoint `/v1/search/public` and identifies itself as `pi-web-access`; Keenable limits keyless calls per IP address (see its [rate limits](https://docs.keenable.ai/rate-limits)). With `KEENABLE_API_KEY` or `providers.keenable.apiKey` it uses `/v1/search` with `X-API-Key`. A set `KEENABLE_API_KEY` does not make Keenable the automatic choice: select it with `search.provider: "keenable"`. `timeRange` maps to Keenable's `published_after`, `excludeDomains` to `exclude_domains`, and a single `includeDomains` entry to `site`. Multiple domains use `site:` terms joined by `OR`. Results are restricted to the requested hosts and their subdomains. Responses larger than 2 MiB are rejected. `topic` has no equivalent and is ignored. Result cards are turned off so results keep real URLs. When selected, search queries leave the machine for `https://api.keenable.ai`, and on Keenable's default data policy requests are logged with or without a key (see [data privacy](https://docs.keenable.ai/data-privacy)).

TinyFish (`tinyfish`) is opt-in and supports search only (no `web_fetch` or image search) through TinySearch, TinyFish's web search API. It needs `TINYFISH_API_KEY` or `providers.tinyfish.apiKey`; a set key does not make it the automatic choice, so select it with `search.provider: "tinyfish"`. Requests are `GET` with the key in `X-API-Key`, plus an `X-TF-Client-Name: pi-web-access` header that identifies this integration. `timeRange` maps to `recency_minutes` (1,440, 10,080, 43,200 or 525,600), `topic: "news"` to `domain_type=news`, and `includeDomains`/`excludeDomains` to comma-separated `include_domains`/`exclude_domains` (hostnames only, 1,000 characters in total). Queries are limited to 2,000 characters. TinySearch has no result-count parameter: one page of results is requested and trimmed to `maxResults`. Location and language are left unset, so TinySearch defaults to `US` and `en`. Redirects and responses larger than 2 MiB are rejected. When selected, search queries leave the machine for `https://api.search.tinyfish.ai` (see the [TinySearch reference](https://docs.tinyfish.ai/tinysearch/api/search)), and TinyFish may log queries and use them to improve its service.

SearchApi (`searchapi`) is opt-in and supports search only (no `web_fetch` or image search) through its [Google Search API](https://www.searchapi.io/docs/google). It needs `SEARCHAPI_API_KEY` or `providers.searchapi.apiKey`; a set key does not make it the automatic choice, so select it with `search.provider: "searchapi"`. Requests are `GET {baseUrl}/search?engine=google` with the key in an `Authorization: Bearer` header. `timeRange` maps to `time_period` (`last_day`, `last_week`, `last_month` or `last_year`). `includeDomains` and `excludeDomains` (hostnames only) become `site:` and `-site:` terms in the query, and results are then checked again so only the requested hosts and their subdomains remain. `topic` is ignored; use query terms to search for news. One page of results (at most 10) is requested and trimmed to `maxResults`. Location and language are left unset. Google returns some links as `google.com/goto` redirects, which may not open the source page: they are kept as they are, and the title shows the source site when SearchApi reports it, as in `Title (example.com)`. While a domain filter is active, redirects without a reported site are dropped. HTTP redirects of the API request and responses larger than 2 MiB are rejected. When selected, search queries leave the machine for `https://www.searchapi.io`.

## Search results and request limits

`includeDomains` and `excludeDomains` take hostnames. A hostname matches itself and its subdomains. Exclusions take precedence. Pi sends filters to providers where supported and checks returned HTTP(S) links locally before applying `maxResults` (default 5). A filtered page can have fewer results, including none. Pi does not request extra pages to fill the limit. URLs over 8 KiB when encoded as JSON are skipped to leave room in the tool result. Cloudflare retains its 2,048-byte URL limit. For Google SearchApi and Gemini grounding redirects, Pi checks the reported source hostname and drops unidentified redirects when a filter is active. A nonempty source list with no usable links produces `invalid_response`.

Domain filters constrain the source list only. A provider may consult other sites or mention them in a generated answer. Kimi Formula returns an answer without a separate source list. For domain-restricted research, verify the claims against the returned sources.

Provider API requests reject HTTP redirects and limit each successful response to 2 MiB before parsing. HTTP errors retain the status and up to 4 KiB of upstream diagnostics. Set `timeoutMs` to override the provider default. Kimi applies `timeoutMs` to each request (60 seconds by default). Its Formula mode also limits the entire search to two minutes. For provider-backed `web_fetch`, destination DNS checks count toward this timeout.

## Adding a provider

All reverse image search providers use the same [local file reader](src/utils/image.ts). Accept only `image.path` as the image source. The agent handles authentication and downloads remote images to the workspace before calling the tool. Keep URLs, cookies and inline Base64 out of tool arguments. Encode the file for the provider inside the plugin.

1. Add the ID to [BuiltInProviderId](src/types.ts), set its endpoint, credentials and defaults in [providerDefaults](src/config.ts), and register it in the [provider registry](src/providers/index.ts). Add it to an automatic selection list only when intended.
2. Extend [BaseProvider](src/providers/base.ts). Implement `runSearch` for web searches, `fetch` for page extraction or `imageSearch` for images. The public `search` method validates domains and selects sources. Use `params.limit` for the outgoing count, set `resultCap` for a lower provider maximum and use the original `params.maxResults` for strict validation when required.
3. Use [requestJson](src/providers/http.ts) for JSON requests and pass the caller signal. Keep protocol details in the adapter. For example, Kimi Formula shares a deadline across calls and Parallel uses the lower-level HTTP helpers for MCP sessions and event streams.
4. Map provider fields into search results, preserving answers and scores where available. [mapSources](src/providers/search-results.ts) handles common result arrays. Keep explicit empty responses and opaque redirects in the adapter. Return the full candidate list so filters run before the limit.
5. Add a fixture to the [source tests](src/__tests__/search-sources.test.ts) and cover request mapping and valid empty responses. The [HTTP tests](src/__tests__/provider-http.test.ts) run against every registered provider.

## Tool Registration Rules

- `web_search` and `/web-search <query>` — registered when a search provider has an API key, or when keyless `parallel` or `keenable` is explicitly selected.
- `web_fetch` and `/web-fetch <url> [extraction instructions]` — registered when `fetch.provider` or `fetch.summary` is configured.
- `x_search` and `/x-search <query>` — registered when xai provider has an API key.
- `image_search` — registered when an image search provider (dashscope, unsplash, deepseek) has an API key; `/image-search` command is registered alongside it. An `imageSearch.provider` that doesn't support image search (e.g. `"openai"`) is treated as unconfigured.
- If none are configured, the extension loads silently with no tools registered.

## Install

```bash
pi install npm:@amaster.ai/pi-web-access
```

## Development

```bash
pnpm build      # tsc -b
pnpm typecheck  # tsc -b --pretty false
pnpm test       # vitest run src
```

### Tool failures

`web_search`, `web_fetch`, `x_search`, and `image_search` return `isError: true` with an `error` object containing `code` and `message`, plus `errorCategory`: `timeout` for request deadlines, `http_error` for recognized HTTP failures (with numeric `httpStatus`), `network_error` for recognized transport failures, `cancelled` for an upstream cancellation, `configuration_error` / `invalid_request` / `invalid_response` for vetted local validation failures, or `request_failed` for unclassified failures. When available, `error.cause.message` contains bounded upstream error text. Providers control that text, including any information they echo. Diagnostic logs include the category and HTTP status when available and omit upstream bodies and credentials. Caller cancellation propagates to the runtime. The `/web-search`, `/web-fetch`, `/x-search`, and `/image-search` commands use the same safe messages and log categories. A timeout does not imply invalid provider configuration.

## Pi Roam

On the Pi Roam 1.12 server, register the package directory shown by `pi list` using `pi-roam plugin install /path/to/@amaster.ai/pi-web-access`, then run `pi-roam apply`. To install without Pi CLI, run:

```sh
npm install --prefix "$HOME/.pi/roam-packages" @amaster.ai/pi-web-access
pi-roam plugin install "$HOME/.pi/roam-packages/node_modules/@amaster.ai/pi-web-access"
pi-roam apply
```

Grant Work on the selected machine (local or remote). It needs Node.js 24+ on PATH as `node`. Settings, files and subprocesses use that machine. Pi CLI is optional.

Roam exposes configured tools such as `pi_web_access__tools__web_search` and `pi_web_access__tools__web_fetch`. The machine’s settings determine which providers and tools are active. Summary models use the Roam task’s model catalog.
