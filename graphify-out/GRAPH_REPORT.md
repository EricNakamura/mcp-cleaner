# Graph Report - mcp-telemetry  (2026-12-26)

## Corpus Check
- 116 files · ~142,950 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 5 file(s) not represented in the graph (top: (none) 4, .example 1)

## Summary
- 1055 nodes · 2207 edges · 74 communities (47 shown, 27 thin omitted)
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 68 edges (avg confidence: 0.84)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- CLI commands and entrypoints
- LLM lab harness
- Metrics, locks and gain tracking
- Handle store and expansion
- Telemetry client
- Collector server and storage
- View Tools execution
- HTTP transport and OAuth tests
- Package manifest and dependencies
- LLM harness tests
- Lineage digest and learning
- Collector Docker deployment
- Lab runner and scenarios
- Policy persistence
- Proxy transport and schema
- Runtime policy learning
- LLM A/B real results
- Handle miss recalibration tests
- GitHub REST mock
- Gain tests
- Shaping concepts and handles docs
- View Tool rules
- Filesystem utilities and lineage tests
- TypeScript config
- Changesets config
- Handle miss recalibration rules
- Telemetry and gain rules
- CLI and proxy tests
- Metrics and milestone tracker
- Raw OpenAPI wrapper target
- Design thesis and lab architecture
- Replay fixture server
- Result shaping and pruning
- Determinism tests
- Expand handle regression tests
- CLI and operation modes docs
- Sidecar spec and invariants
- Workflow diagram concepts
- Collector operations docs
- Gain feature docs
- Keep-icons tests
- Shape regression tests
- Token savings evidence
- Central thesis and proof
- Telemetry overview docs
- OAuth pre-registered client
- N+1 and View Tool concepts
- Test scenario utilities
- Sidecar learning tests
- Hero banner concepts
- pnpm workspace config
- Release versioning
- Stack and module layout
- Upstream fetch script
- Upstream fetch script 2
- Recording script
- Fixture artifacts
- Trace artifacts
- Omission notice concept
- Catalog concept
- Phase concept
- Gate concept
- Integrity concept
- Round-trips K concept
- Keep concept
- Milestone concept
- Payload concept
- tokens_total concept

## God Nodes (most connected - your core abstractions)
1. `runSidecar()` - 63 edges
2. `install()` - 24 edges
3. `die()` - 22 edges
4. `createOAuthSession()` - 22 edges
5. `wrapServerInFile()` - 19 edges
6. `sortKeys()` - 18 edges
7. `createNew()` - 17 edges
8. `runOpencodeSession()` - 16 edges
9. `flushTelemetryBatch()` - 16 edges
10. `@modelcontextprotocol/sdk` - 15 edges

## Surprising Connections (you probably didn't know these)
- `Tese central: Auto-Curadoria de Contexto para MCP guiada por telemetria` --semantically_similar_to--> `Tese central: corte ≥40% em github_pr_triage sem perder valor usado`  [INFERRED] [semantically similar]
  dump/IDEA.md → AGENTS.md
- `Pilar 3: Compilação Declarativa de View Tools` --semantically_similar_to--> `View Tools (policy.views, view_<name>, fan-out paralelo + join 1:1/1:N)`  [INFERRED] [semantically similar]
  dump/IDEA.md → AGENTS.md
- `Pilar 1: Linhagem de Valores por Trace (Trace-Driven Value Lineage)` --semantically_similar_to--> `Aprendizado de runtime (applySession, LEARN_MIN_BYTES=300, keep e regras estáticas)`  [INFERRED] [semantically similar]
  dump/IDEA.md → AGENTS.md
- `4 métricas essenciais do Host (snowball, integridade, K/expand, latência)` --semantically_similar_to--> `Métricas: tokens_snowball, integridade, round-trips K, overhead de latência`  [INFERRED] [semantically similar]
  dump/IDEA.md → AGENTS.md
- `Pilar 2: Shaping de CallToolResult com Self-Healing Handles` --semantically_similar_to--> `Handles e expand_handle (miss recalibra prune para keep)`  [INFERRED] [semantically similar]
  dump/IDEA.md → AGENTS.md

## Import Cycles
- None detected.

## Hyperedges (group relationships)
- **Mecanismos centrais do shaper (política, Views, handles, aprendizado)** — agents_view_tools, agents_handles, agents_runtime_learning, agents_policy_schema, glossary_view_tool, glossary_handle [INFERRED 0.85]
- **Pipeline de telemetria anônima (cliente opt-in, token de ingestão, coletor)** — agents_telemetry_client, agents_collector, glossary_telemetria_anonima, glossary_token_de_ingestao, glossary_coletor [INFERRED 0.85]
- **Três pilares da tese: linhagem, shaping com handles, View Tools** — dump_idea_central_thesis, dump_idea_value_lineage, dump_idea_shaping_handles, dump_idea_view_tools [EXTRACTED 1.00]
- **Fluxo de execução da View Tool (fan-out, join, limites e fail-open)** — dump_docs_fases_01_views_view_tool, dump_docs_fases_01_views_policy_views_schema, dump_docs_fases_01_views_fanout_join, dump_docs_fases_01_views_readonly_guard, dump_docs_fases_01_views_max_calls, dump_docs_fases_01_views_fail_open, dump_docs_fases_01_views_shaper_only [EXTRACTED 1.00]
- **Avaliação A/B com LLM real (harness, hosts, modos e relatório)** — dump_docs_fases_03_llm_real_lab_llm, dump_docs_fases_03_llm_real_opencode_host, dump_docs_fases_03_llm_real_api_host, dump_docs_fases_03_llm_real_modes, dump_docs_fases_03_llm_real_report_ab, dump_docs_fases_03_llm_real_n8n_workflow [EXTRACTED 1.00]
- **Pipeline de telemetria opt-in (cliente, schema, coletor e flush)** — dump_docs_fases_04_telemetria_optin, dump_docs_fases_04_telemetria_schema_v1, dump_docs_fases_04_telemetria_collector, dump_docs_fases_04_telemetria_auth_token, dump_docs_fases_04_telemetria_non_critical [EXTRACTED 1.00]
- **mcp-cleaner Value Proposition** — dump_assets_readme_hero_mcp_cleaner, dump_assets_readme_hero_reversible_pruning, dump_assets_readme_hero_github_triage_proof [EXTRACTED 1.00]
- **MCP traffic flow: app MCP ↔ mcp-cleaner ↔ servidor MCP** — dump_assets_readme_workflow_app_mcp, dump_assets_readme_workflow_mcp_cleaner, dump_assets_readme_workflow_servidor_mcp [EXTRACTED 1.00]
- **Prune and recover flow: sidecar prune → in-memory handle → expand_handle** — dump_assets_readme_workflow_mcp_cleaner, dump_assets_readme_workflow_poda_catalogo_payload, dump_assets_readme_workflow_handle_memoria, dump_assets_readme_workflow_expand_handle [INFERRED 0.85]

## Communities (74 total, 27 thin omitted)

### Community 0 - "CLI commands and entrypoints"
Cohesion: 0.06
Nodes (93): cliPath, lab(), labLearn(), labLlm(), labRecord(), labRun(), main(), replay() (+85 more)

### Community 1 - "LLM lab harness"
Cohesion: 0.05
Nodes (70): addOpenCodeTokens(), Budget, buildOpencodeConfig(), chat(), ChatMessage, ChatResult, ChatUsage, checkIntegrity() (+62 more)

### Community 2 - "Metrics, locks and gain tracking"
Cohesion: 0.06
Nodes (52): countTokens(), snowball(), createLockOwner(), pidAlive(), releaseFileLock(), tryAcquireFileLock(), addCounters(), addGainRemoved() (+44 more)

### Community 3 - "Handle store and expansion"
Cohesion: 0.08
Nodes (39): addGainCall(), finalizeGain(), expand(), EXPAND_TOOL, HandleStore, omissionNotice(), oauthErrorMessage(), createLineSplitter() (+31 more)

### Community 4 - "Telemetry client"
Cohesion: 0.06
Nodes (39): DEFAULT_TELEMETRY_TIMEOUT_MS, DEFAULT_TELEMETRY_URL, defaultTelemetryPath(), dispose(), flushTelemetryBatch(), active(), register(), remaining() (+31 more)

### Community 5 - "Collector server and storage"
Cohesion: 0.07
Nodes (37): [command, ...rest], db, bearerToken(), clientIp(), Collector, CollectorDailyRow, CollectorOptions, CollectorStats (+29 more)

### Community 6 - "View Tools execution"
Cohesion: 0.08
Nodes (36): withViewTools(), bind(), buildCatalogue(), Catalogue, checkTemplatePlaceholders(), DEFAULT_MAX_CALLS, executeView(), extractForEach() (+28 more)

### Community 7 - "HTTP transport and OAuth tests"
Cohesion: 0.08
Nodes (17): cli, closeServer(), connectWithOAuth(), listen(), oauthEnv(), OAuthServerOptions, policyFile(), readBody() (+9 more)

### Community 8 - "Package manifest and dependencies"
Cohesion: 0.07
Nodes (32): bin, mcp-cleaner, description, devDependencies, @changesets/cli@^3.2.0, gpt-tokenizer@4.1.2, jsonpath-plus@10.4.0, @modelcontextprotocol/sdk@1.32.2 (+24 more)

### Community 9 - "LLM harness tests"
Cohesion: 0.09
Nodes (26): AnswerPr, callAction(), CapturedOpencode, childEnv(), cli, FAKE_OPENCODE, filesByPr(), finalAction() (+18 more)

### Community 10 - "Lineage digest and learning"
Cohesion: 0.15
Nodes (23): CallDigest, digestPaths(), PathDigest, compareRules(), isAsserted(), KeepRule, laterArgumentKeys(), learnPolicy() (+15 more)

### Community 11 - "Collector Docker deployment"
Cohesion: 0.08
Nodes (24): context, dockerfile, build, cap_drop, environment, expose, healthcheck, restart (+16 more)

### Community 12 - "Lab runner and scenarios"
Cohesion: 0.14
Nodes (21): CallRecord, evaluate(), RunOutcome, Upstream, bind(), Call, expandStep(), fail() (+13 more)

### Community 13 - "Policy persistence"
Cohesion: 0.15
Nodes (13): defaultPolicyPath(), emptyPolicy(), policyExists(), savePolicy(), sleepSync(), STATIC_RULES, updatePolicy(), withPolicyLock() (+5 more)

### Community 14 - "Proxy transport and schema"
Cohesion: 0.13
Nodes (15): createHttpTransport(), Direction, JsonRpc, Pending, Tap, withExpandTool(), BATCH_KEY_SET, isPlainObject() (+7 more)

### Community 15 - "Runtime policy learning"
Cohesion: 0.21
Nodes (13): applySession(), hasDescendantEvidence(), overlapsKeep(), isDescendant(), key(), laterArgKeys(), canonicalMatchPath(), keepToolPath() (+5 more)

### Community 16 - "LLM A/B real results"
Cohesion: 0.15
Nodes (16): Resultado A/B real 2026-12-25, Host api OpenAI-compatible, Protocolo chat-completions-json-tools-v1, --budget-usd (exit 4), Limitação Code Mode (tools/list sob demanda), expand_handle (LLM), verifyAnswer/checkIntegrity e detecção de alucinações, lab llm harness (+8 more)

### Community 17 - "Handle miss recalibration tests"
Cohesion: 0.17
Nodes (15): cli, defaultPolicyFile(), firstSessionWithMiss(), githubFixtures, githubPolicy, LIST_PR_ARGS, parseListResult(), PolicyShape (+7 more)

### Community 18 - "GitHub REST mock"
Cohesion: 0.24
Nodes (14): Overhead de indentação (+22%), Medição no mock (61.489 B vs 14.174 B), branch(), diffEntry(), json(), links(), PORT, pullRequest() (+6 more)

### Community 19 - "Gain tests"
Cohesion: 0.13
Nodes (8): cli, COUNTER_KEYS, execFileAsync, githubFixtures, githubPolicy, LIST_PR_ARGS, root, selftestFixtures

### Community 20 - "Shaping concepts and handles docs"
Cohesion: 0.21
Nodes (8): Schema da política tests/policy/<server>.json, Riscos e limites conhecidos, expand_handle, Handle, Miss de handle, Poda aprendida, Política, Como funciona (shaper, expand_handle, aprendizado local, View Tools)

### Community 21 - "View Tool rules"
Cohesion: 0.18
Nodes (7): Fail-open local de policy, Fan-out paralelo com join determinístico, max_calls fan-out cap (default 20), policy.views schema, readOnlyHint guard, View só no modo shaper, View Tool (view_<name>)

### Community 23 - "TypeScript config"
Cohesion: 0.14
Nodes (13): compilerOptions, allowImportingTsExtensions, lib, module, moduleResolution, noEmit, noUncheckedIndexedAccess, skipLibCheck (+5 more)

### Community 24 - "Changesets config"
Cohesion: 0.17
Nodes (11): access, baseBranch, changelog, commit, fixed, format, ignore, linked (+3 more)

### Community 25 - "Handle miss recalibration rules"
Cohesion: 0.23
Nodes (6): expand_handle, Miss de handle da view recalibra (view_<name>, path), --keep-icons flag, Recalibração automática de miss de handle, Recalibração só em payload de tools/call, --policy somente leitura

### Community 26 - "Telemetry and gain rules"
Cohesion: 0.22
Nodes (9): Gate automatizado (163 testes), ~/.mcp-cleaner/telemetry.json, Flush best-effort fora do caminho crítico, Telemetria opt-in, Campos proibidos no payload de telemetria, Schema v1 do lote de telemetria, ~/.mcp-cleaner/gain.json, Escrita atômica com lock + merge do gain (+1 more)

### Community 27 - "CLI and proxy tests"
Cohesion: 0.20
Nodes (5): cli, run, cli, fixtures, root

### Community 28 - "Metrics and milestone tracker"
Cohesion: 0.20
Nodes (10): Gain (~/.mcp-cleaner/gain.json, contadores locais por servidor), Métricas: tokens_snowball, integridade, round-trips K, overhead de latência, Ordem de milestones M0–M4 e Fases (status e gates), Schema report.json (tokens_snowball, integridade, expand_calls), Estado das fases (M0–M2b, Fases 1–3, 5 concluídas; Fase 4 em curso), Tabela de fases, milestones, entregas e gates, Gain, tokens_snowball (+2 more)

### Community 29 - "Raw OpenAPI wrapper target"
Cohesion: 0.20
Nodes (7): dump/specs/github-mini.yaml, @ivotoby/openapi-mcp-server@1.18.0, raw_github_pr_triage, Alvo 2: wrapper OpenAPI→MCP cru, API_BASE_URL, API_HEADERS, record-raw.sh script

### Community 30 - "Design thesis and lab architecture"
Cohesion: 0.22
Nodes (6): Duas fases do Host: scriptado determinístico vs LLM real, Arquitetura de laboratório: Host Instrumentado, Sidecar, MCP Server Alvo, Suíte de Cenários, 4 métricas essenciais do Host (snowball, integridade, K/expand, latência), Exemplo de cenário declarativo scenario_pr_triage.json, Linhagem, Trace

### Community 31 - "Replay fixture server"
Cohesion: 0.40
Nodes (8): canonicalJSON(), findResult(), FixtureCall, fixtureKey(), Fixtures, loadFixtures(), serveFixtures(), fixtures

### Community 32 - "Result shaping and pruning"
Cohesion: 0.27
Nodes (9): CallToolResult, ContentItem, deleteMatches(), Evidence, Match, pruneTree(), Shaped, shapeResult() (+1 more)

### Community 33 - "Determinism tests"
Cohesion: 0.22
Nodes (7): cli, fixtures, root, Run, run(), runAt(), scenario

### Community 34 - "Expand handle regression tests"
Cohesion: 0.20
Nodes (5): cli, fixtures, PolicyShape, root, ToolResult

### Community 35 - "CLI and operation modes docs"
Cohesion: 0.29
Nodes (8): CLI mcp-cleaner (new, install, wrap, sidecar, lab, replay, gain, telemetry) e exit codes, Modos passthrough (byte-idêntico) e shaper (aplica política), Adoção gradual: Raio-X (passthrough), Context Shaper, Auto-Views, Passthrough, Poda, Shaper, Configuração avançada (OAuth, sidecar manual, flags, env vars), Instalação e primeiro uso (install/new, OpenCode/Claude Desktop/Cursor)

### Community 36 - "Sidecar spec and invariants"
Cohesion: 0.36
Nodes (6): mcp-cleaner Sidecar (spec técnica), Fontes de verdade (README, AGENTS, IDEA, GLOSSARY, dump/docs), Plano de desenvolvimento — índice do plano, Determinismo, Glossário — mcp-cleaner (vocabulário canônico), README — mcp-cleaner (promessa ao usuário)

### Community 37 - "Workflow diagram concepts"
Cohesion: 0.29
Nodes (8): App MCP (OpenCode, Claude, Cursor), Como funciona o mcp-cleaner (workflow diagram), expand_handle, Handle em memória, mcp-cleaner sidecar, Poda de catálogo e payload, Política aprendida com as sessões, Servidor MCP (github-mcp-server)

### Community 38 - "Collector operations docs"
Cohesion: 0.25
Nodes (8): Admin local stats/revoke-all, Token write-only SHA-256, Coletor (src/collector/), Deploy Dokploy telemetria.memremodelacoes.pt, Variáveis de ambiente da telemetria, Rate-limits e tetos do coletor, Retenção 90 dias UTC, Rotas do coletor

### Community 39 - "Gain feature docs"
Cohesion: 0.29
Nodes (6): Baseline do gain (230.860 → 35.453), Comando mcp-cleaner gain, Rótulo estimativa (gpt-tokenizer), --reset do gain, Escopo do gain (só shaper, sem lab/replay), Fórmula de tokens do gain (snowball + gpt-tokenizer)

### Community 40 - "Keep-icons tests"
Cohesion: 0.25
Nodes (6): @modelcontextprotocol/sdk, cli, githubFixtures, githubPolicy, root, run

### Community 41 - "Shape regression tests"
Cohesion: 0.29
Nodes (5): digestCall(), hash(), composeOne, projectAll, session()

### Community 42 - "Token savings evidence"
Cohesion: 0.33
Nodes (7): Determinismo de sha256, Cenário github_pr_view (K=1), tokens_snowball, view_github_pr_triage, Catálogo do wrapper é mais barato (361 vs 4.934), Critérios de falsificação da hipótese, Hipótese: wrapper cru custa mais contexto

### Community 43 - "Central thesis and proof"
Cohesion: 0.33
Nodes (3): Template de doc de fase, Cenário de teste github-mcp-server, Prova: triagem GitHub determinística (230.860 → 35.453 tokens, −84,6%)

### Community 44 - "Telemetry overview docs"
Cohesion: 0.40
Nodes (6): Coletor HTTP/SQLite (src/collector/, register/events/healthz, admin), Cliente de telemetria opt-in (~/.mcp-cleaner/telemetry.json, lote v1), Coletor, Telemetria anônima, Token de ingestão, Privacidade e limites

### Community 45 - "OAuth pre-registered client"
Cohesion: 0.40
Nodes (4): MCP_CLEANER_OAUTH_CLIENT_ID, MCP_CLEANER_OAUTH_CLIENT_SECRET, OAuth cliente pré-registrado (env), Escopo OAuth ausente é erro explícito

### Community 46 - "N+1 and View Tool concepts"
Cohesion: 0.40
Nodes (3): Fan-out, Join, View Tool

### Community 49 - "Hero banner concepts"
Cohesion: 1.00
Nodes (3): mcp-cleaner Hero Banner, GitHub Triage Proof (4 Steps), mcp-cleaner

## Knowledge Gaps
- **63 isolated node(s):** `API_BASE_URL`, `API_HEADERS`, `Stack TypeScript ESM / Node 26 / pnpm`, `Layout de módulos src/ (sidecar, lab, replay, lineage, telemetry, collector)`, `Artefatos tests/fixtures/<server>/<scenario>/ (tools.json, calls.json, meta.json)` (+58 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 423 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **27 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `@modelcontextprotocol/sdk` connect `Keep-icons tests` to `LLM lab harness`, `Metrics, locks and gain tracking`, `Telemetry client`, `View Tools execution`, `HTTP transport and OAuth tests`, `Package manifest and dependencies`, `Lab runner and scenarios`, `Proxy transport and schema`, `Handle miss recalibration tests`, `Gain tests`, `CLI and proxy tests`, `Replay fixture server`, `Expand handle regression tests`?**
  _High betweenness centrality (0.052) - this node is a cross-community bridge._
- **Are the 4 inferred relationships involving `runSidecar()` (e.g. with `.get()` and `.latest()`) actually correct?**
  _`runSidecar()` has 4 INFERRED edges - model-reasoned connections that need verification._
- **What connects `API_BASE_URL`, `API_HEADERS`, `Stack TypeScript ESM / Node 26 / pnpm` to the rest of the system?**
  _63 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `CLI commands and entrypoints` be split into smaller, more focused modules?**
  _Cohesion score 0.061153174140943505 - nodes in this community are weakly interconnected._
- **Why does `runSidecar()` connect `Handle store and expansion` to `CLI commands and entrypoints`, `Metrics, locks and gain tracking`, `Telemetry client`, `View Tools execution`, `Lineage digest and learning`, `Policy persistence`, `Proxy transport and schema`, `Runtime policy learning`, `Result shaping and pruning`, `Shape regression tests`?**
  _High betweenness centrality (0.037) - this node is a cross-community bridge._
- **Should `LLM lab harness` be split into smaller, more focused modules?**
  _Cohesion score 0.05352112676056338 - nodes in this community are weakly interconnected._
- **Why does `createOAuthSession()` connect `Metrics, locks and gain tracking` to `Handle store and expansion`, `Proxy transport and schema`, `Filesystem utilities and lineage tests`?**
  _High betweenness centrality (0.029) - this node is a cross-community bridge._