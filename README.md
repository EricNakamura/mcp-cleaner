# mcp-cleaner

Sidecar MCP que poda catálogo e `CallToolResult`, guarda o que cortou em memória (`expand_handle`) e compila fluxos repetitivos em View Tools.

```
app (OpenCode, Claude, Cursor…)  ◀──▶  mcp-cleaner  ◀──▶  servidor MCP
                                             │
                                             └─ guarda o que cortou
```

O `github-mcp-server` oficial manda **29.894 tokens** de catálogo antes da primeira pergunta (~78–80% ícones PNG em base64), recontado a cada resposta. Numa triagem de 4 passos são **230.860 tokens**; com o sidecar, **35.229 (−84,7%)**, integridade verde.

## Instalação e uso

Requer **Node 22+**. Instale global (`npm install -g mcp-cleaner`); se o npm estiver atrás do repo: `pnpm build && npm install -g .`.

```bash
mcp-cleaner install                      # mostra config detectada e status (não grava)
mcp-cleaner install meu-servidor         # envolve servidor que já existe na config
mcp-cleaner install meu-local -- npx -y @seu-pacote-mcp        # servidor local novo
mcp-cleaner new meu-remoto --url https://exemplo.com/mcp --oauth  # remoto novo (OAuth é padrão)
mcp-cleaner wrap meu-local -- npx -y @seu-pacote-mcp            # só imprime o bloco JSON
```

- `install`/`new` detectam OpenCode, Claude Desktop e Cursor; force com `--client opencode|claude|cursor` e aponte o arquivo com `--config`. `--dry-run` mostra sem gravar. JSONC (comentário/vírgula sobrando) **não é reescrito**: o bloco é impresso para colar à mão.
- `new`: `--url`, `--oauth` (padrão), `--oauth-scope "a b"`, `--token`, `--no-auth`, `--transport sse`, `--header "Nome: valor"` (repetível; vai para `environment.MCP_CLEANER_HEADERS`), `--config`, `--client`, `--dry-run`, `--telemetry`/`--no-telemetry`.
- `wrap` só imprime; não grava config nem cria backup. **Reinicie o app** depois de instalar.
- O que é gerado: uma entrada local chamada `sidecar --mode=shaper` (tudo depois de `--` é o servidor original). Backup `.bak` só na primeira alteração do arquivo.
- **OAuth:** abre o navegador na primeira conexão (ou imprima a URL com `MCP_CLEANER_NO_BROWSER=1`); tokens em `~/.mcp-cleaner/oauth/` (modo 600), refresh automático. Padrão é DCR + PKCE + refresh. Cliente pré-registrado: defina `MCP_CLEANER_OAUTH_CLIENT_ID` (e opcional `MCP_CLEANER_OAUTH_CLIENT_SECRET`) no ambiente do app, que precisa herdar as variáveis. Servidor sem escopo anunciado exige `--oauth-scope`. Login quebrado/revogado: apague `~/.mcp-cleaner/oauth/` e reinicie.
- **Host gráfico:** `--keep-icons` preserva `$..icons` do `tools/list` (`_links` e payload continuam podados).

## Como funciona

- **Shaper** (padrão) aplica a política, poda catálogo/payload, anexa aviso de omissão + handle e expõe `expand_handle`. **Passthrough** nunca altera bytes (só manual/lab).
- **Aprendizado:** após 2 sessões limpas, caminhos nunca usados viram `prune` em `~/.mcp-cleaner/<servidor>.json`; `keep` e asserts são preservados. `--policy <f>` é somente leitura (base); o aprendizado grava só na política padrão. `--no-learn` desliga aprendizado, gain e telemetria.
- **Miss de handle:** `expand_handle` recupera caminho podado; 1 miss move exatamente aquele `(tool, path)` para `keep` na próxima gravação (sem propagar; resposta atual não muda). Handles são só memória (TTL 5 min, teto 64 MB), derivados do conteúdo.
- **View Tools:** declaradas à mão em `policy.views`, expostas como `view_<nome>` só no shaper; fan-out paralelo + join determinístico 1:1/1:N num único resultado podado. Só tools com `annotations.readOnlyHint === true`; teto duro padrão de 20 chamadas por execução; erro em qualquer perna ou colisão de nome é erro explícito/fail-open com aviso, nunca resultado parcial.
- **`mcp-cleaner gain`:** resumo local acumulado (`~/.mcp-cleaner/gain.json`, modo 600, lock+merge, sem payload) só de sessões shaper; estimativa com `gpt-tokenizer` (não é o tokenizer do Claude). `--server <nome>`, `--json` (estável), `--reset` (apaga na hora). `--no-learn`, passthrough e lab/replay não gravam.
- **Telemetria anônima (opt-in, desligada por padrão):** primeiro `install`/`new` interativo pergunta com default **não**; `--telemetry`/`--no-telemetry` para script; `mcp-cleaner telemetry on|off|status` depois (`off` apaga o token). Envia no fim da sessão, best-effort com timeout curto, só contadores da whitelist (`schema`, `version`, `mode`, `sessions`, `calls`, `tokens_saved`, `pruned_bytes`, `pruned_fields`, `expand_calls`, `errors`); nunca payload, argumento, nome de servidor/tool/path, IP, UA ou hash. Cliente e coletor (`src/collector/`) prontos; deploy/smoke TLS pendentes (**Fase 4 em curso**).

## Resultados reais

### Lab offline (fixtures `github_pr_triage`, `policy/github.json`)

| | passthrough | shaper |
|---|---:|---:|
| `tokens_snowball` | 230.860 | **35.229 (−84,7%)** |
| `tokens_tools` | 29.894 | 7.068 |
| `tokens_total` | 43.795 | 2.722 |
| integridade | ✅ | ✅ |

- View `github_pr_view`: **K=1**, `tokens_snowball=12.552` (≤ 35.049), 5 asserts verdes, `expand_calls=0`.
- Determinismo verde (`sha256` idêntico em `report.json`/`spans.jsonl`); `github_pr_triage`, `github_pr_deep` e `github_code_search` seguem verdes.

### LLM real (Fase 3 — OpenCode CLI + OpenRouter, 3 runs, budget US$ 1, total ~US$ 0,031)

Modelo `openrouter/deepseek/deepseek-v4.1-flash-1214`; validado no workflow n8n `Vu4bMyIyNkJdTy7b` (execution 161, `verdict: aprovado`).

| modo | tokens (mediana) | custo (mediana) | sucesso |
|---|---:|---:|---:|
| baseline | 94.913 | US$ 0,003906 | 2/3 |
| shaper | 58.217 (−38,66%) | US$ 0,003203 (−18,00%) | 3/3 |
| view | 62.367 (−34,29%) | US$ 0,002288 (−41,44%) | 3/3 |

Integridade 3/3 e 0 alucinações em todos. O Code Mode do OpenCode busca tools sob demanda (não envia o `tools/list` bruto com ícones); o ganho de catálogo/ícones é coberto pelo host `api` direto (`--host=api`), que envia o catálogo verbatim.

## Reproduzir (offline, sem conta)

```bash
pnpm install
node src/cli.ts lab run --scenario=scenarios/github_pr_triage.json --out=traces/base --replay=fixtures/github/github_pr_triage
node src/cli.ts lab run --scenario=scenarios/github_pr_triage.json --out=traces/shaped --replay=fixtures/github/github_pr_triage --policy=policy/github.json
pnpm test && pnpm test:determinism
```

Sem `--policy` = passthrough; com = shaper. Exit codes: `0` ok · `1` falha de integridade · `2` fixture miss · `3` determinismo · `4` orçamento do `lab llm` esgotado. `lab`/`replay` só rodam do repositório; `lab llm` é opcional e fora de CI/determinismo.

## Referência mínima

| Comando | Efeito |
|---|---|
| `install` / `install <nome>` / `install <nome> -- <cmd>` | status / envolve existente / local novo |
| `new` (`--url`, `--oauth`, `--token`, `--no-auth`, `--transport sse`, `--header`) | adiciona remoto |
| `wrap` | imprime bloco JSON sem gravar |
| `sidecar --mode=passthrough\|shaper [--policy <f>] [--keep-icons] [--no-learn] -- <cmd>` ou `--url <url> [--transport sse] [--oauth [--oauth-scope <s>]]` | proxy manual |
| `gain [--server <n>] [--json] [--reset]` | ganho local estimado |
| `telemetry on\|off\|status` | consentimento da telemetria |
| `--telemetry` / `--no-telemetry` | grava escolha em `install`/`new` sem perguntar |

Env principais: `MCP_CLEANER_HEADERS` (headers fixos JSON), `MCP_CLEANER_NO_BROWSER`, `MCP_CLEANER_OAUTH_CLIENT_ID`/`MCP_CLEANER_OAUTH_CLIENT_SECRET`, `MCP_CLEANER_TELEMETRY_URL` (default `https://telemetria.memremodelacoes.pt`), `MCP_CLEANER_TELEMETRY_TIMEOUT_MS` (default `300`). `lab llm`: `MCP_CLEANER_OPENCODE_BIN`/`MCP_CLEANER_OPENCODE_TIMEOUT_MS` e `MCP_CLEANER_LLM_*` (host `api`).

## Limites e o que nunca toca

- Só poda `content[].text` que parseia como JSON; mídia, texto não-JSON, `structuredContent`, `initialize`, comando e argumentos do servidor passam intactos.
- Não valida schema nem conserta upstream malformado; falha local é fail-open com aviso no stderr.
- Aprende "usado" por argumentos de chamadas seguintes; o resultado final parece não usado (por isso há `keep` revisado à mão).
- Ícones fora é default (lucro em LLM, regressão em host gráfico → `--keep-icons`).
- Views são manuais (sem síntese automática), readOnly, só shaper, e entram no catálogo de toda sessão da política.
- `gain` é estimativa local all-time, só shaper, sem UI; sessão anormal pode perder registro.
- Telemetria é best-effort (coletor fora perde lote; `/register` aberto limitado por rate-limit/teto); Fase 4 aguarda deploy e smoke TLS.

## Mapa dos .md

| Arquivo | Papel |
|---|---|
| [`README.md`](README.md) | promessa ao usuário: instalação, uso, limites, prova (normativo) |
| [`AGENTS.md`](AGENTS.md) | spec técnica: invariantes, métricas, medições, milestones (normativo) |
| [`IDEA.md`](IDEA.md) | tese original e motivação (histórico, não normativo) |
| [`GLOSSARY.md`](GLOSSARY.md) | vocabulário canônico do produto (nomes) |
| [`docs/plano-de-desenvolvimento.md`](docs/plano-de-desenvolvimento.md) | plano, estado e gates das fases (normativo para quê/quando) |
| [`docs/regras-de-negocio.md`](docs/regras-de-negocio.md) | registro das 30 perguntas de regras de negócio aceitas |
| [`docs/fases/01-views.md`](docs/fases/01-views.md) | Fase 1 — View Tools (concluída) |
| [`docs/fases/02-lacunas-de-produto.md`](docs/fases/02-lacunas-de-produto.md) | Fase 2 — `--keep-icons`, miss de handle, OAuth pré-registrado (concluída) |
| [`docs/fases/03-llm-real.md`](docs/fases/03-llm-real.md) | Fase 3 — harness e A/B real com LLM (concluída) |
| [`docs/fases/04-telemetria.md`](docs/fases/04-telemetria.md) | Fase 4 — telemetria opt-in e coletor (**em curso**; deploy/smoke TLS pendentes) |
| [`docs/fases/05-gain.md`](docs/fases/05-gain.md) | Fase 5 — `mcp-cleaner gain` local (concluída) |
| [`docs/raw-wrapper.md`](docs/raw-wrapper.md) | estudo do alvo 2: wrapper OpenAPI→MCP cru |
