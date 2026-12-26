## Shell e tokens

- Respostas curtas: bullets, sem repetir código ou docs; citar caminhos e linhas.
- Explorar com `rg` e `sed -n` em intervalos; nunca `cat` de ficheiro grande inteiro.
- Excluir `node_modules`, `.next`, `graphify-out`, `.git`, `dist` e `coverage` em buscas.
- Só inspecionar `node_modules` quando a API não puder ser confirmada de outra forma.
- Agrupar chamadas independentes em paralelo; truncar saídas longas com `tail` ou `head`.
- Não colar ficheiros, planos ou logs enormes no chat; resumir.
- Carregar skills, docs e subagentes só quando necessário; evitar extração semântica pesada sem pedido.
- Usar `graphify query` para perguntas sobre o código e `graphify update` incremental no fim de cada fase.
- Testar apenas o relevante e mostrar só o resultado final das verificações.

## Graphify

- Depois de concluir cada fase, atualizar o grafo em `graphify-out/` com o fluxo de update incremental.

# AGENTS.md

Sidecar MCP que poda `CallToolResult` e compila fluxos N+1 em View Tools,
guiado por telemetria. Tese e motivação em `IDEA.md`; este arquivo é a spec.

## A afirmação a provar

> Para o cenário `github_pr_triage`, o sidecar corta ≥40% dos tokens acumulados
> de sessão sem perder nenhum valor que o agente usa no passo seguinte.

Tudo abaixo existe para provar ou refutar essa frase. Se ela cair, o projeto cai.

Medido no alvo real (`github-mcp-server` v2.4.1, `tools/list` offline):

| toolset | tools | tokens | sem ícones | ícones |
|---|---|---|---|---|
| `pull_requests` | 3 | 4.934 | 1.413 | 71% |
| `pull_requests,repos` | 16 | 16.861 | 4.578 | 73% |
| `default` | 27 | 32.139 | 7.096 | 78% |
| `all` | 58 | 70.841 | 14.885 | 79% |

O catálogo domina a sessão antes da primeira chamada, e ~78% dele é PNG em
base64. Poda de payload sozinha otimiza a minoria do custo.

Medido com `policy/github.json` (80 prune, 13 keep, 1 view declarada:
23 regras `view_github_pr_triage` + base aprendida em 3 cenários), toolset
`default`, integridade verde nos três:

| cenário | K | base | shaper | corte | catálogo no base |
|---|---|---|---|---|---|
| `pr_triage` | 4 | 230.860 | 35.453 | 84,6% | 52% |
| `pr_deep` | 3 | 119.765 | 46.059 | 61,5% | 75% |
| `code_search` | 1 | 32.751 | 8.418 | 74,3% | 91% |

O catálogo do shaper cresceu +51 tokens com a View Tool declarada (7.073 →
7.124 em `tokens_tools`); o corte continua bem acima do piso de 40%.

O aviso de omissão custa 1–3% do ganho (+1,0k, +0,6k, +0,2k tokens): é o preço
de a poda ser reversível.

Só o payload, sem tocar no catálogo: `pr_triage` 94,6%, `pr_deep` **8,1%**,
`code_search` 56,2%. Mesmo servidor, mesmos campos, desperdício oposto — é a
prova de que desperdício é relativo à tarefa e não ao campo.

Política global ≈ política por tarefa (85,5% vs 85,4%, 62,4% vs 62,4%, 75,3% vs
75,1%) porque a granularidade é por ferramenta: `body` é morto em
`list_pull_requests` e essencial em `pull_request_read`.

### Os dois alvos, medidos

O `github-mcp-server` oficial é curado à mão; o wrapper `@ivotoby/openapi-mcp-server`
serve a spec crua. Mesma sessão de triagem (4 chamadas, 3 PRs, dado real):

| | tools | payload | snowball | integ |
|---|---|---|---|---|
| oficial puro | 29.894 | 43.795 | 230.860 | ✅ |
| oficial + sidecar | 7.124 | 2.722 | 35.453 | ✅ |
| cru puro | 361 | 77.411 | 222.236 | ✅ |
| cru + sidecar | 467 | 3.151 | 10.514 | ✅ |

Sem sidecar os dois custam quase o mesmo (0,96×), por motivos opostos: o oficial
carrega um catálogo caro e devolve payload limpo; o wrapper faz o contrário. Com
sidecar o ranking vira — o cru fica **0,30×** do oficial.

No payload, `list_pull_requests` é 5,17× maior no cru (14.661 → 75.829 B) e a
diferença é metadado puro: os `body` são idênticos (11.729 B), o metadado é
2.565 B contra 49.732 B. Em `get_files` a razão cai para 1,26–1,36× porque os
dois devolvem o mesmo `patch` — curadoria por seleção de campo não ajuda quando
um campo só é o payload inteiro.

### De onde vem a diferença de catálogo

Mesma métrica nos dois, por ferramenta:

| | oficial (25) | wrapper (30) |
|---|---|---|
| bytes | 2.682 | 722 |
| `icons` | 1.491 | 0 |
| `inputSchema` | 970 | 594 |
| `description` | 124 | 24 |
| outros | 97 | 104 |

O excesso do oficial é 76% ícone, 19% schema mais verboso, 5% descrição. O
wrapper tem o próprio lixo: `originalPath` e `x-original-path` duplicados, 9,4%
do catálogo dele.

Conclusão: **todo servidor embarca metadado que o modelo não usa.** A identidade
muda (ícone vs path duplicado), a doença é a mesma. Remover ícone é 56% do
catálogo oficial, sem perda de informação — o maior ganho isolado de todo o
estudo.

O custo de catálogo escala com o número de parâmetros, não com o número de
ferramentas: 3 → 30 ferramentas deu 361 → 4.533 tokens (12,6×) porque os
endpoints novos têm mais parâmetros (4,93 vs 3,67). Não há overhead fixo por
ferramenta.

## Determinismo é o produto

Não é disciplina de código: é o que torna o A/B confiável. O lab inteiro é uma
função pura de (fixtures, traces, policy). Consequências, todas testadas:

- Sem relógio de parede, sem `Math.random`, sem UUID em artefato.
- Sem dependência de ordem de iteração de `Map`/`Object`: tudo ordenado por chave.
- Latência é a única métrica não-determinística: vai para `latency.jsonl`,
  arquivo separado, nunca entra em diff nem em gate.
- `pnpm test:determinism` roda cada cenário 2x por modo e exige `sha256` igual
  em `report.json` e `spans.jsonl`. Falhou = milestone não fecha.

## Stack

TypeScript, ESM, Node 26, pnpm. Um pacote só.

| Peça       | Escolha                                              |
|------------|------------------------------------------------------|
| Proxy MCP  | `@modelcontextprotocol/sdk` (client + server, stdio) |
| Telemetria | `@opentelemetry/api` + exporter JSONL próprio        |
| JSONPath   | `jsonpath-plus`                                      |
| Tokens     | `gpt-tokenizer` (offline; proxy, não o do Claude)    |
| Testes     | `node --test`                                        |

Python não entra. Se a análise virar notebook, aí sim um `analysis/` — depois.

## Layout

```
src/sidecar/    proxy: MCP server downstream, MCP client upstream
src/lab/        HostRunner, cenários, métricas, relatório A/B
src/replay/     mock MCP server sobre fixtures gravadas
src/lineage/    spans -> estatística por JSONPath (quente/morto/N+1)
src/telemetry/  schema v1 do lote + cliente opt-in (consentimento, token, flush)
src/collector/  coletor HTTP/SQLite separado (register, events, healthz, admin)
collector/      Dockerfile, docker-compose.yml e healthcheck do coletor
scenarios/      *.json declarativos
fixtures/       respostas gravadas do servidor alvo
policy/         política aprendida, commitada
traces/         saída (gitignored)
```

## Artefatos (schemas fixos)

**`fixtures/<server>/<scenario>/`** — `tools.json` (resultado de `tools/list` verbatim),
`calls.json` (array ordenado de `{ request: { tool, arguments }, result }`) e
`meta.json` (`{ upstream, version, sha256, toolsets }`).
Replay casa por `(tool, canonicalJSON(arguments))`. Miss = exit 2, nunca fallback.

**`traces/<run>/`** — `calls.jsonl` (payload completo por chamada, insumo do
`learn`), `spans.jsonl` (métricas) e `meta.json` (cenário e `assert_paths`).
Um span por `tools/call`:
`{ trace_id, span_id, parent_span_id, tool, direction, start_ns, args_bytes,
result_bytes, result_sha256, status }`. `start_ns` vem de um contador fixo
(`seq * 1_000_000`), nunca do relógio. Sem duração.

**`policy/<server>.json`** — a política aprendida, **commitada**:
`{ version, server, generated_from: { runs, spans_sha256 },
prune: [{ tool, path, reason, bytes }], keep: [...], views: [...] }`.
Ordenado por `(tool, path)`. Mesmos traces → mesmos bytes.

`views` é declarado à mão (`learn` continua emitindo `views: []` e
`applySession` preserva o campo). Cada view tem `name` (exposto em `tools/list`
como `view_<name>`), `description`, `max_calls` opcional (padrão 20; teto duro
de chamadas de fan-out por execução), `root: { tool, arguments }` e
`leg: { tool, arguments, for_each: { from: "root", path, as }, join: "1:1" |
"1:N" }`. Argumentos da chamada sobrescrevem `root.arguments`; `for_each` extrai
um valor por item raiz e `${as}` é substituído nos argumentos da perna (string
inteira preserva tipo). `1:1` mescla o objeto da perna em cada item raiz; `1:N`
achata o array da perna repetindo os campos do item raiz em ordem determinística
(campos da perna vencem em colisão). A chamada devolve um único
`CallToolResult` com o payload unido, podado pelas regras cujo `tool` é
`view_<name>`; o handle guarda o payload unido original.

`views` só existe e executa no modo shaper; no passthrough não aparece em
`tools/list` e não há fan-out. Colisão do nome exposto como `view_<name>` com
tool do upstream, `expand_handle` ou outra view, tool inexistente ou tool sem
`annotations.readOnlyHint === true` é erro de política explícito: a policy não
carrega. Colisões entre views/`expand_handle` falham no load; as demais dependem
do catálogo e são checadas no `tools/list`; em qualquer falha de policy o
sidecar faz fail-open local (aviso no stderr, tráfego intacto, sem view). Falha
em qualquer perna do fan-out, argumento obrigatório faltando ou teto estourado
viram erro JSON-RPC explícito no id da chamada da view, nunca resultado parcial.

Miss de handle: `expand_handle` aceita `path` (string) ou `paths` (array de
strings, devolvendo os valores na mesma ordem) e só conta miss quando o handle
é válido (não expirado) e o caminho pedido (normalizado, índice → `[*]`) se
sobrepõe a uma regra ativa de `prune` para a tool que gerou o handle — igual,
ancestral, descendente ou `$` (wildcards são resolvidos contra o payload
guardado e canonicalizados); `tools/list` nunca. Na próxima gravação da
política padrão, cada regra sobreposta sai de `prune` e seu caminho entra em
`keep` (`reason: "handle_miss"`), bloqueando a poda para sempre. A resposta da
sessão atual não muda; `--policy` continua somente leitura.

Aprendizado de runtime: `applySession` só cria regra `never_read` nova para
caminho com pelo menos 300 bytes (`LEARN_MIN_BYTES`), nunca para caminho
todo vazio/nulo nem para container que tenha evidência de filho; evidência de
bytes guarda o máximo entre sessões. Regras existentes só são removidas se
sobrepuserem `keep`/miss ou se houver evidência de filho. `keep` (manual,
`hot_arg`, `handle_miss`) é aplicado também no shaping: `rulesFor` descarta
qualquer regra que se sobreponha a um `keep` da mesma tool (igual, pai, filho
ou raiz). As regras estáticas de `tools/list` são `$..icons`, `$.._links` e
`$..$schema`.

**`report.json`** — métricas do run, diffável:
`{ scenario, mode, steps, tokens_total, tokens_snowball,
integrity: { passed, failed: [] }, expand_calls }`. Sem tempo, sem path.

**`~/.mcp-cleaner/telemetry.json`** — consentimento e token write-only da
telemetria (modo 600; diretório 700 se criado):
`{ version: 1, enabled: boolean, token?: string }`. Ausente/inválido = desligado;
`telemetry off` grava `enabled: false` e apaga `token`; `--telemetry`/
`--no-telemetry` (install/new) e o prompt interativo (default não) gravam a
escolha; sem TTY e sem flag não pergunta nem grava. Lote v1 enviado (uma vez no
fim da sessão, fora do caminho crítico, timeout curto best-effort):
`{ schema: 1, version, mode: "shaper"|"passthrough", sessions, calls,
tokens_saved, pruned_bytes, pruned_fields, expand_calls, errors }`, chaves
fechadas; sem nome de servidor/tool, path, payload, argumento, valor, hash,
IP ou UA. Endpoint base `MCP_CLEANER_TELEMETRY_URL` (default
`https://telemetria.memremodelacoes.pt`), timeout
`MCP_CLEANER_TELEMETRY_TIMEOUT_MS` (default 300ms). `POST /v1/register` uma vez
devolve token CSPRNG (≥32 bytes) guardado localmente e só como SHA-256 no
coletor. `--no-learn` e `--no-telemetry` (interno; `lab run` passa) desligam o
envio; `lab`/replay nunca enviam; telemetria desligada não abre conexão.

**Coletor** (`src/collector/`, servido pelo `collector/Dockerfile` atrás do
proxy TLS do Dokploy) — rotas só `POST /v1/register`, `POST /v1/events` e
`GET /healthz` (200 `ok`, sem detalhe); 405/404 no resto; sem CORS/leitura
pública. Eventos só com Bearer válido (401 genérico), `Content-Type:
application/json` (415), corpo ≤ 8 KB (413), JSON estrito da whitelist (400),
rate-limit por IP/token em memória (429) e teto global de tokens (429). SQLite
(modo 600) guarda `tokens(token_hash, created_at)` e agregados diários UTC
`daily(day, version, mode, sessions, calls, tokens_saved, pruned_bytes,
pruned_fields, expand_calls, errors)`; retenção 90 dias; sem IP/UA/install id
em disco nem log. Admin local: `node src/collector/admin.ts stats|revoke-all`.

**`~/.mcp-cleaner/gain.json`** — contadores agregados all-time das sessões em
modo shaper, modo 600, escrito com temp+rename sob lock+merge (irmão `.lock`):
`{ version: 1, servers: { "<serverInfo.name>": { calls, expand_calls,
pruned_bytes, pruned_fields, sessions, tokens_after, tokens_before } } }`.
Chaves ordenadas, sem relógio, sem payload/argumento/valor/tool/path/histórico;
só contadores e nome do servidor. Grava no encerramento da sessão; falha é
fail-open com aviso no stderr. `--no-learn` também desliga gain (lab/replay
nunca gravam); `--mode=passthrough` nunca grava; sessão sem `initialize` ou sem
resultado de `tools/call` não grava. Tokens usam a mesma fórmula
`snowball`/`gpt-tokenizer` do lab (`src/lab/metrics.ts`): antes = `tools/list`
bruto + resultados brutos; depois = o que o host recebe, com avisos,
`_meta`/handle e `expand_handle`/View Tools no catálogo. Chamadas locais contam
um passo `tools/call`: view usa resultado unido bruto vs podado; `expand_handle`
usa o resultado local antes/depois e incrementa `expand_calls`.

## CLI e exit codes

```
mcp-cleaner new [<name>] [--url=<url>] [--oauth|--token=<t>|--no-auth] [--transport=sse] [--config=<f>] [--dry-run] [--keep-icons] [--telemetry|--no-telemetry]
mcp-cleaner install <name> [--config=<f>] [--client=<kind>] [--dry-run] [--keep-icons] [--telemetry|--no-telemetry] -- <upstream>
mcp-cleaner wrap [<name>] [--url=<url>] [--keep-icons] -- <upstream>
mcp-cleaner sidecar --mode=passthrough|shaper [--policy=<f>] [--keep-icons] [--no-telemetry] -- <upstream>
mcp-cleaner sidecar --mode=passthrough|shaper [--transport=streamable|sse] [--oauth [--oauth-scope=<s>]] [--keep-icons] --url=<url>
mcp-cleaner lab record --scenario=<f> --out=<dir> --upstream=<cmd>
mcp-cleaner lab run    --scenario=<f> --out=<dir> (--replay=<d>|--upstream=<cmd>) [--policy=<f>] [--keep-icons]
mcp-cleaner lab learn  --traces=<dir> --out=<policy>
mcp-cleaner lab llm    --scenario=<f> --replay=<d> --out=<dir> --policy=<f> [--host=opencode|api] [--model=<provider/model>] [--opencode-bin=<f>] [--modes=baseline,shaper,view] [--runs=3] [--view-scenario=<f>] [--budget-usd=<n>] [--latency]
mcp-cleaner replay     --fixtures=<dir>
mcp-cleaner gain [--server=<nome>] [--json] [--reset]
mcp-cleaner telemetry on|off|status
```

`install`, `wrap`, `sidecar`, `gain` e `telemetry` são o pacote publicado
(`dist/mcp-cleaner.js`, via tsup); `lab` e `replay` só rodam do repositório
(`src/cli.ts`). A política
padrão fica em `~/.mcp-cleaner/<servidor>.json`. `--policy=<f>` é somente leitura
(serve de base; nunca é gravado); com aprendizado ligado (padrão), a gravação vai
só para a política padrão, sob o mesmo lock/merge; `--no-learn` desliga a
gravação da política e do gain.

`gain` mostra o resumo local estimado acumulado (`tokens_before`,
`tokens_after`, `saved_tokens`, `saved_pct`, sessões, chamadas, `expand_calls`,
campos/bytes podados e quebra por servidor), com `--server` para filtrar,
`--json` estável e `--reset` imediato (apaga `gain.json`). Sem dados, imprime
`nenhuma sessão shaper registrada ainda` e sai `0`.

`lab run --policy` implica `mode=shaper` e insere o sidecar no meio do fio.
Sem `--policy`, é passthrough direto. O modo do relatório é derivado, não declarado.
No `sidecar`, só `--mode=shaper` aplica a política, poda e expõe/executa View
Tools; `--mode=passthrough` nunca altera o tráfego, mesmo com `--policy`.
`--keep-icons` preserva `$..icons` no `tools/list`; `$.._links`, `$..$schema` e
a poda de payload continuam iguais.

`0` ok · `1` falha de integridade · `2` fixture miss · `3` violação de determinismo · `4` orçamento do `lab llm` esgotado (parada explícita).

## Invariantes

1. `passthrough` é byte-idêntico. Não re-serializar.
2. Replay é byte-idêntico. Miss é erro, não aproximação.
3. `policy.json` é função pura dos traces.
4. Nenhum artefato contém relógio, aleatório ou ordem implícita.
5. Shaping é CPU puro: sem rede, sem LLM no caminho crítico.
6. Valor que vira argumento de outra chamada no mesmo trace nunca é podado.
7. IDs, números e datas: removidos ou intactos, nunca reescritos.
8. Toda regra de poda é gated por `assert_paths_exist` de algum cenário.
9. Handles: id derivado do **conteúdo**, nunca de contador — um contador reinicia
   no restart e faria um aviso antigo apontar para outro payload, devolvendo dado
   errado em silêncio. TTL, teto de bytes, só em memória.
10. Cliente sempre stdio; upstream pode ser stdio ou HTTP (Streamable HTTP e SSE legado).
11. Nada é truncado na saída: flush do stdout antes de `exit`.
12. Requisição encaminhada e não respondida vira erro JSON-RPC, não silêncio.
13. O upstream morre com o sidecar (SIGTERM em `exit`, `SIGINT`, `SIGTERM`).
14. Falha local do sidecar (política ilegível, erro de shaping) é fail-open:
    tráfego intacto e aviso no stderr. O resto vira erro JSON-RPC explícito.
15. O sidecar nunca grava payload nem argumento em disco: só caminhos,
    contadores, tamanhos e hashes. Handles são só memória.
16. Telemetria é opt-in e fora do caminho crítico: desligada não abre conexão;
    só agregados da whitelist, nunca payload/argumento/nome/path/hash/IP/UA;
    falha ou coletor lento descarta o lote e não altera bytes nem exit code;
    `lab`/replay nunca enviam; o token write-only nunca vai para argv ou log.

## Ordem

O plano de produto (fases restantes, gates e docs) está em
`docs/plano-de-desenvolvimento.md`; os milestones abaixo são a ordem técnica.

**M0 Fio** ✅ — sidecar passthrough, replay, HostRunner, `report.json`.
Gate: sha256 de cada `CallToolResult` igual ao do replay direto; 2 runs idênticos.

**M1 Raio-X** ✅ — `calls.jsonl`/`spans.jsonl`, linhagem por JSONPath, `lab learn`.
Gate: `learn` 2x sobre os mesmos traces → policy byte-idêntica.

**M2 Shaper** ✅ — poda dirigida por política: regras estáticas semeadas pelo
`learn` (`$..icons` em `tools/list`) mais regras aprendidas (`never_read`,
`always_null`, `always_empty`).
Gate batido em `github_pr_triage`: 81,6% de `tokens_snowball`, integridade
intacta, determinismo ok.

**M2b Handles** ✅ — `expand_handle` respondido dentro do sidecar, store em
memória com teto de 64 MB e TTL de 5 min, e aviso de omissão anexado ao
resultado podado. Gate: `github_pr_expand` recupera `$[*].body` e passa.

**Fase 2 — Lacunas de produto** ✅ — `--keep-icons`, recalibração de miss de
`expand_handle` e OAuth com cliente pré-registrado via
`MCP_CLEANER_OAUTH_CLIENT_ID`/`MCP_CLEANER_OAUTH_CLIENT_SECRET` no ambiente
(nunca em argv/config; desliga o DCR). Sem escopo anunciado e sem
`--oauth-scope`, o login falha antes do navegador. Gates em
`docs/fases/02-lacunas-de-produto.md`.

**M3 Views** ✅ — spec declarativa em `policy.views`: a View Tool aparece em
`tools/list` como `view_<nome>` no shaper, executa fan-out paralelo ao upstream
e join determinístico 1:1 ou 1:N, poda o resultado unido com as regras de
`view_<nome>` e guarda o original no handle. Teto duro padrão de 20 chamadas por
execução; só tools com `readOnlyHint === true`; colisão/erro de política faz
fail-open com aviso no stderr. Gate batido em `github_pr_view` (K=1, integridade
verde com os 5 asserts, `tokens_snowball=12.608 ≤ 35.049`, determinismo verde);
cenários existentes continuam verdes (o catálogo ganhou a View Tool declarada,
`+51` tokens em `tokens_tools`). Detalhe em `docs/fases/01-views.md`.

**Fase 5 — Gain** ✅ — coleta local de agregados por sessão shaper em
`~/.mcp-cleaner/gain.json` (modo 600, lock+merge, sem payload) e comando
`mcp-cleaner gain [--server] [--json] [--reset]`; `--no-learn` desliga o gain e
lab/replay/passthrough nunca gravam. Gate batido em `github_pr_triage`:
`tokens_before=230.860`, `tokens_after=35.453` (84,64%, K=4, com a View Tool em
`policy/github.json`; 35.249/84,73% sem a view), determinismo e suíte verdes.
Detalhe em `docs/fases/05-gain.md`.

**Fase 4 — Telemetria** 🚧 (em curso) — cliente opt-in (`telemetry.json` modo
600, prompt default não, `--telemetry`/`--no-telemetry`, comando `telemetry
on|off|status`, lote v1 estrito no fim da sessão com timeout curto) e coletor
separado (`src/collector/`, rotas `POST /v1/register`/`POST /v1/events` +
`GET /healthz`, SQLite modo 600 com hash do token e agregados diários UTC,
retenção 90 dias, rate-limit/teto em memória, sem log de IP/corpo/token).
Gate automatizado verde (`pnpm typecheck`, `pnpm test`, `pnpm test:determinism`,
incluindo coletor e cliente); deploy no Dokploy e smoke TLS de produção ficam
pendentes. Detalhe em `docs/fases/04-telemetria.md`.

**M4 LLM real (Fase 3)** ✅ — harness repo-only `node src/cli.ts lab llm`
(`src/lab/llm.ts`) com host padrão **OpenCode CLI + OpenRouter**
(`--host=opencode`, modelo default
`openrouter/deepseek/deepseek-v4.1-flash-1214`, `--opencode-bin`/env
`MCP_CLEANER_OPENCODE_BIN`, auth armazenada no OpenCode sem API key) e backend
`api` direto OpenAI-compatible como alternativa (`--host=api`, envs
`MCP_CLEANER_LLM_*`). Sessões OpenCode rodam em diretório temporário com
`opencode.json` V2 (`permissions` negando ferramentas nativas,
`mcp.servers.github` local: `replay` no baseline, `sidecar` no shaper com cópia
da política sem views, `sidecar` no view com a View Tool) usando `opencode run
--standalone --archived --auto --format json`; prompt idêntico via Code
Mode/`execute` (plano View ou lista+reads, `expand_handle` por row no View),
resposta final JSON verbatim. Tokens/custo reais vêm do `opencode session
export` (fallback eventos `--format json`): breakdown
`input/output/reasoning/cache_read/cache_write`, `total = input + output +
reasoning + cache.read + cache.write` (fórmula do OpenCode), `cost_usd` real
(OpenCode/OpenRouter; nunca preço inventado). `expand_calls`/round-trips e
integridade saem de `metadata.toolCalls`/blocos de tool com prefixo `github.` e
payloads JSON (recursivos, tolerando texto concatenado/truncado). Modos
`baseline`/`shaper`/`view`, amostra N (default 3) com mediana, `--budget-usd`
para antes da próxima sessão no OpenCode (sem preços env; exit 4) e mantém
preços no host `api`, `report.json` determinístico (com `host`, breakdown,
`comparison.*` com `tokens_saved_median`/`tokens_reduction_pct`/
`cost_saved_median`/`cost_reduction_pct`/`gate_passed`) e `latency.jsonl`
opcional. A/B real (3 runs, OpenRouter deepseek-v4.1-flash-1214): baseline
94.913 tokens/US$ 0,003906 (2/3 sucesso), shaper 58.217 (−38,66%)/US$ 0,003203
(−18,00%) 3/3, view 62.367 (−34,29%)/US$ 0,002288 (−41,44%) 3/3, integridade
3/3 e zero alucinações; validado no workflow n8n
`Vu4bMyIyNkJdTy7b` (execution 161, `verdict: aprovado`). Testes com mock HTTP
local (`api`) e fake `opencode` executável verdes; não é gate de CI. Detalhe em
`docs/fases/03-llm-real.md`.

## Métricas

1. `tokens_snowball = Σ_{t=1..K} ( T_tools + Σ_{i=1..t} T_result_i )`
2. Integridade: todo `assert_paths_exist` passa.
3. Round-trips K e `expand_calls`.
4. Overhead em `latency.jsonl`: shaper − passthrough.

## Riscos

- Host real não propaga `traceparent`. v1: trace = sessão (uma conexão stdio).
- `expand_handle` muda `tools/list`; host que cacheia catálogo pode não vê-la.
  O mesmo vale para a View Tool declarada em `policy.views`.
- Upstream sem `annotations.readOnlyHint === true` nas tools referenciadas
  bloqueia views: a policy faz fail-open e a view não é exposta.
- View declarada à mão inclui a View Tool no catálogo de todas as sessões que
  usam a mesma política; é o preço do catálogo estável desde a primeira conexão.
- Fan-out de view é paralelo, mas OAuth serializa requisições no sidecar; o teto
  `max_calls` conta chamadas de fan-out e nunca corta itens em silêncio.
- `gpt-tokenizer` não é o do Claude: serve para A/B, não para fatura.
- GitHub MCP é alvo, não dependência de CI: gravar fixture uma vez, replay sempre.
- Remover `icons` quebra a UI de um host que os renderiza. É lucro puro em
  contexto de LLM e regressão em host gráfico: precisa ser flag, nunca default.
- A política aprendida é tão boa quanto as asserções do cenário. Campo que o
  cenário não asserta e o script não consome vira `never_read` — inclusive
  `state` e `merged`, que um agente de triagem quer.
- O servidor do GitHub já é limpo de HATEOAS: o desperdício dele é conteúdo
  (`body`) e ícones, não `_links`. Alvos REST→MCP crus rendem mais.
- O store de handles é do processo: um restart perde a recuperação. O aviso vira
  erro explícito, nunca dado errado, porque o id vem do conteúdo.
- O sidecar não valida schema: resposta malformada do upstream passa intacta.
- Cancelamento é rastreado, mas um upstream que ignora `notifications/cancelled`
  mantém a requisição pendente até responder — e ela só é resolvida na saída.
- `structuredContent` não é podado nem guardado em handle: só `content[].text`
  que parseia como JSON.
- Telemetria é opt-in e best-effort: coletor fora do ar/revogado perde lote (sem
  retry longo; 401 re-registra uma vez), `/v1/register` aberto ainda permite
  encher o SQLite até o teto/rate-limit, e o proxy do Dokploy não pode logar
  IP/path com token (verificado no smoke de produção).
- No host OpenCode do `lab llm`, o parsing depende do formato de
  `session export`/eventos `--format json` e de `metadata.toolCalls` com prefixo
  `github.` (ou tools conhecidas); código arbitrário dentro de `execute` não é
  analisado e mudança de formato do OpenCode pode zerar contagem/custo. Validar
  no primeiro A/B real.
