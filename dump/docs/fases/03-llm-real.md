# Fase 3 — LLM real (opcional)

**Status:** concluído — A/B real executado via OpenCode CLI + OpenRouter
(`openrouter/deepseek/deepseek-v4.1-flash-1214`, 3 runs/modo) e validado no
workflow do n8n (`verdict: aprovado`, execution 161)
**Milestone:** M4

## Objetivo

Validar, com um modelo real, que o agente compreende o payload podado e a View
Tool, conclui a tarefa e aciona `expand_handle` quando falta um campo.

## Hipótese

Um LLM real conclui a triagem do `github_pr_triage` com o resultado podado,
mantendo os valores acessíveis, usando `expand_handle` em vez de alucinar um
campo omitido e gastando menos tokens que o mesmo modelo sem o sidecar.

## Escopo

- Host próprio repo-only, `node src/cli.ts lab llm` (fora do pacote publicado e
  fora de CI/gate de determinismo).
- Dois hosts no mesmo harness:
  - `opencode` (padrão): roda o **OpenCode CLI** usando OpenRouter como
    provedor (auth já armazenada no OpenCode; nenhuma API key no harness);
  - `api`: backend direto OpenAI-compatible (`chat-completions-json-tools-v1`),
    mantido como alternativa.
- Modos:
  - `baseline`: replay direto das fixtures, sem sidecar;
  - `shaper`: sidecar `--mode=shaper --policy=<policy> --no-learn
    --no-telemetry` na frente do replay;
  - `view`: mesmo sidecar, usando o cenário `github_pr_view` só para o conjunto
    de asserts de integridade (a conexão é a mesma política com a View Tool).
- Bateria nos cenários do lab (`github_pr_triage` baseline vs shaper e
  `github_pr_view` shaper), N execuções configurável (default 3), mesmo
  modelo/prompt em todos os modos.
- Tarefa: triagem dos PRs abertos devolvendo JSON final com `number`, `title`,
  `user.login`, `body` completo e, para cada PR, `files[].filename` e
  `files[].status`. O `body` é podado pela política e força `expand_handle` no
  shaper/View.
- Verificação contra a ground truth extraída das fixtures (valores exatos, sem
  ID/valor alucinado), integridade dos `assert_paths_exist` (payload ou
  `expand_handle`), `expand_calls`, round-trips, tokens/custo reais do
  OpenCode/OpenRouter (ou da API no host `api`).
- Relatório A/B determinístico em `report.json` (chaves ordenadas, sem relógio);
  latência opcional em `latency.jsonl` separado; segredo nenhum vai para
  artefato nem log.
- Testes com servidor HTTP local OpenAI-compatible (host `api`) e com um fake
  executável de `opencode` injetado por `--opencode-bin` (host `opencode`), sem
  chamadas reais.

## Não-escopo

- LLM no caminho crítico do sidecar: a transformação continua CPU pura.
- Treinar ou ajustar modelo.
- Cobrir todos os cenários; só os que provam a hipótese.
- Gate de CI ou determinismo com modelo real.

## Decisões tomadas

- **Host real:** OpenCode CLI + OpenRouter, com o MCP do n8n como
  instrumento/alvo de medição da rodada real. O agente principal executa o A/B
  real; este documento e o harness só preparam e medem.
- **CLI:**
  `node src/cli.ts lab llm --host=opencode|api` (default `opencode`),
  `--model=<provider/model>` (default OpenCode
  `openrouter/deepseek/deepseek-v4.1-flash-1214`), `--opencode-bin=<path>` ou
  env `MCP_CLEANER_OPENCODE_BIN` (default `opencode`), mantendo
  `--scenario`, `--replay`, `--policy`, `--out`, `--modes`, `--runs`,
  `--view-scenario`, `--budget-usd` e `--latency`.
- **OpenCode:** cada sessão (modo x run) roda em diretório temporário isolado
  com `opencode.json` V2 (`$schema`, `model`, `plugins: []`, `permissions`
  negando ferramentas nativas de shell/leitura/edição/busca e
  `mcp.servers.github` local):
  - baseline: `command: [node, <cliPath>, replay, --fixtures=<replayDir>]`;
  - shaper: mesma política com `views: []` em arquivo temporário (mede poda de
    payload + `expand_handle` sem a View Tool);
  - view: política original com a View Tool declarada.
  Comando por sessão:
  `opencode run --standalone --archived --auto --format json --model <model>
  --title <...> <prompt>`, no cwd temporário, com timeout configurável por
  `MCP_CLEANER_OPENCODE_TIMEOUT_MS` (default 600000 ms). O diretório temporário
  é removido no fim; `--archived` mantém a sessão fora da lista do OpenCode; o
  `opencode.json` não contém segredo (só modelo e MCP local). O harness remove
  `MCP_CLEANER_LLM_*` do ambiente do processo OpenCode.
- **Prompt:** único e idêntico em baseline/shaper/view. Instrui a usar as
  ferramentas MCP do servidor `github` via `execute`/Code Mode, checar
  `Object.keys(tools["github"])` para escolher o plano (View quando existir,
  senão `list_pull_requests` + `pull_request_read`), usar `expand_handle` se
  faltar `body` (no View, um path `$[<primeiroIndiceDoPR>].body` por PR para
  não estourar o limite de saída do Code Mode), nunca inventar, só argumentos
  exatos aceitos pelas fixtures, e responder apenas JSON no formato
  `{"prs":[{"number","title","user":{"login"},"body","files":[{"filename","status"}]}]}`
  com os valores copiados verbatim. Tarefa: triagem dos 3 PRs abertos de
  `vercel/next.js` (`state=open`, `perPage=3`) com body completo e todos os
  arquivos.
- **Protocolo do host `api`:** `chat-completions-json-tools-v1`, descrito
  abaixo. Não usa o campo `tools` de function calling porque ele achataria o
  catálogo MCP e descartaria `icons`/metadados que o sidecar remove — o A/B
  perderia o maior ganho do shaper.
- **Amostra:** `--runs` com default 3 e comparação por mediana por modo, mais
  resultado por execução.
- **Orçamento:** no OpenCode, `--budget-usd` não exige preços no ambiente: o
  custo real vem do OpenCode/OpenRouter, e o harness para antes de iniciar a
  próxima sessão quando o custo acumulado atinge o limite, registra
  `stopped.reason = "budget_exceeded"` e sai com código `4`. No host `api`,
  mantém o comportamento anterior (exige os dois preços e para antes da próxima
  chamada à API; exit `4`).
- **Custo:** no OpenCode vem do próprio OpenCode (`info.cost` do
  `session export`, ou soma de `part.cost` dos eventos `step_finish` como
  fallback); no host `api` usa `usage.cost`/`usage.total_cost` quando vier ou os
  preços configurados. Nunca inventa preço.
- **Tokenização/total:** no OpenCode, tokens são o breakdown real reportado
  (`input`, `output`, `reasoning`, `cache.read`, `cache.write`) e o total segue a
  própria fórmula do OpenCode:
  `total = input + output + reasoning + cache.read + cache.write`.
  No relatório, `tokens.prompt_tokens = input + cache_read + cache_write`,
  `tokens.completion_tokens = output + reasoning`, e os campos detalhados
  `input`, `output`, `reasoning`, `cache_read`, `cache_write` também são
  gravados. No host `api`, tokens são os `usage` da API por chamada, somados por
  sessão; nunca `gpt-tokenizer`.

## Protocolo do host OpenCode e medição

1. O harness cria um diretório temporário e grava `opencode.json` V2 com o MCP
   `github` apontando para `replay` (baseline) ou `sidecar` (shaper/view), com
   caminhos absolutos.
2. Executa `opencode run --standalone --archived --auto --format json --model
   <model> --title <...> <prompt>` nesse diretório. O OpenCode carrega as
   ferramentas MCP do `github` e o modelo responde com chamadas via Code Mode e
   um texto final JSON.
3. O harness captura `stdout`/`stderr` e `sessionID` dos eventos `--format json`
   (`step_start`, `tool_use`, `text`, `step_finish`, com `cost`/`tokens` nos
   `step_finish`).
4. Prefere-se `opencode session export <sessionID>`:
   - `info.tokens` (`input`, `output`, `reasoning`, `cache.read`, `cache.write`)
     e `info.cost` são a fonte do breakdown e do custo reais da sessão;
   - `messages[]` traz blocos `assistant` com `content[].type = "text"` (resposta
     final) e `content[].type = "tool"` (ex.: `name: "execute"` com
     `state.metadata.toolCalls[]` listando as chamadas MCP efetivas, ex.:
     `{ "tool": "github.list_pull_requests", ... }`).
   Se o `session export` falhar ou não vier consistente, o harness cai para o
   stream de eventos (`step_finish` soma tokens/custo; `tool_use` traz
   `state.metadata.toolCalls`; eventos `text` reconstroem o texto final).
5. `expand_calls` e `round_trips` contam chamadas MCP efetivas do servidor
   `github`: entradas de `metadata.toolCalls` com prefixo `github.`/`github_`/
   `github/`/`github:` (ou nomes conhecidos das tools do cenário) e blocos de
   tool diretos com o mesmo prefixo. `expand_calls` é o subconjunto cujo nome
   base é `expand_handle`; `round_trips` conta todas as chamadas MCP (incluindo
   `expand_handle`). `turns` é o número de mensagens `assistant` no export (ou
   `step_finish` no fallback). Se o OpenCode mudar o formato e não for possível
   identificar uma chamada com segurança, ela não é contada — o relatório e os
   logs do OpenCode devem ser inspecionados na validação real.
6. Para `checkIntegrity`, os payloads acessíveis são extraídos dos blocos
   `execute`/tool (`state.content[].text` que parseia como JSON; no fallback,
   `state.output`), e a resposta final é o último texto `assistant` parseado
   como JSON (tolerando bloco ```json). Valida-se com `verifyAnswer`/ground
   truth e `checkIntegrity`; no modo `view` usa-se o `viewScenario` quando
   fornecido, nos demais o cenário principal.
7. Latência opcional (`--latency`) grava uma linha `kind: "session"` por sessão
   em `latency.jsonl` (duração do processo `opencode run`), nunca no
   `report.json`.

Limitação conhecida: o contador de MCP calls depende de
`metadata.toolCalls`/blocos de tool do OpenCode; código arbitrário dentro de
`execute` não é analisado. O fallback por eventos também depende dos campos
`metadata.toolCalls`/`tokens`/`cost` que o OpenCode emitir.

## Protocolo do host API direto (alternativa)

O host `api` conecta via MCP SDK ao upstream (`replay` ou `sidecar`), chama
`tools/list` e mantém o loop de ferramentas:

1. Mensagem `system`: instrução fixa do protocolo JSON e da tarefa (idêntica em
   todos os modos).
2. Primeira mensagem `user`: `MCP tools/list result:\n` seguida do
   `JSON.stringify` verbatim do resultado de `tools/list` (catálogo completo,
   incluindo `icons`/metadados no baseline).
3. O modelo responde somente um objeto JSON:
   - `{"action":"call","tool":"<nome>","arguments":{...}}` — o host executa
     `tools/call` no MCP e devolve ao modelo, como nova mensagem `user`,
     `Tool result for <tool>:\n` + `JSON.stringify` verbatim do `CallToolResult`
     (avisos de omissão, `_meta`, conteúdo completo — sem pré-poda no host);
   - `{"action":"final","answer":{"prs":[...]}}` — encerra a sessão.
4. O histórico inteiro (`system` + catálogo + respostas + resultados) é reenviado
   a cada chamada `POST /chat/completions` com `{ model, messages }`; os tokens
   `prompt_tokens` da API já incluem catálogo e resultados repetidos a cada turno,
   e o custo/de tokens da sessão é a soma dos `usage` de todas as chamadas.

Configuração do host `api` por ambiente:
`MCP_CLEANER_LLM_API_KEY`, `MCP_CLEANER_LLM_MODEL` (ou `--model`),
`MCP_CLEANER_LLM_BASE_URL` (default `https://api.openai.com/v1`); preços
opcionais em `MCP_CLEANER_LLM_INPUT_USD_PER_M` e
`MCP_CLEANER_LLM_OUTPUT_USD_PER_M`. O host OpenCode **não** precisa dessas
variáveis.

## Relatório A/B

`report.json` no diretório de `--out` (ex.: `traces/llm/`, gitignored):

- metadados: `version`, `kind: "llm_ab"`, `host` (`"opencode"` ou `"api"`),
  `host_protocol`, `scenario`, `view_scenario`, `model`, `runs_per_mode`,
  `modes_requested`, `input_usd_per_m`, `output_usd_per_m`, `budget_usd`,
  `stopped`;
- por modo: `runs[]` com `trace_id` determinístico
  (`sha256("llm:<cenario>:<modo>:<run>")[0:32]`), `run`, `mode`, `scenario`,
  `success`, `error`, `budget_exceeded`, `answer_valid`, `complete`,
  `integrity { passed, failed[] }`, `expand_calls`, `round_trips`, `turns`,
  `tokens { prompt_tokens, completion_tokens, total_tokens, input?, output?,
  reasoning?, cache_read?, cache_write? }` (breakdown presente no host
  OpenCode), `cost_usd`, `divergences[]`, `hallucinations[]`; e `summary` com
  medianas (incluindo medianas do breakdown quando houver) e contagens;
- `comparison.shaper` / `comparison.view`: medianas baseline vs modo,
  `tokens_lower`, `cost_lower`, `tokens_saved_median`,
  `tokens_reduction_pct`, `cost_saved_median`, `cost_reduction_pct`,
  `all_success`, `integrity_all`, `no_hallucinations`, `gate_passed`. O gate
  exige sucesso/integridade em todas as execuções do modo, zero
  alucinações/divergências, mediana de tokens menor e mediana de custo menor
  (com custo comparável).

`success` exige JSON final válido e completo, todos os asserts acessíveis
(payload ou `expand_handle`), nenhuma divergência contra as fixtures e nenhum
erro de execução. `divergences` cobre valores ausentes/errados; `hallucinations`
destaca IDs/valores inventados ou divergentes do fixture, incluindo `body`
podado.

O resumo humano no stdout mostra host/modelo, sucesso, integridade,
alucinações, tokens (total e breakdown), custo, round-trips, expand, ganhos
(salvos/percentual) e gate.

## n8n MCP como instrumento de medição

O MCP do n8n foi o instrumento de medição da rodada real: o workflow
**“mcp-cleaner - validação de ganho Fase 3”** (`Vu4bMyIyNkJdTy7b`, projeto
pessoal, rascunho não publicado) recebeu o resumo do `report.json` via
`execute_workflow` manual (execution `161`, `success`) e o Code node calculou
tokens/custo economizados, percentuais e `verdict: "aprovado"`. O repositório
não chama o n8n MCP nos testes nem no harness offline.

## Gate verificável

- Ativação: aprovada explicitamente; F1 e F2 concluídas. O A/B real foi
  executado pelo agente principal com OpenCode CLI + OpenRouter (modelo
  `openrouter/deepseek/deepseek-v4.1-flash-1214`) e o MCP do n8n como
  instrumento de medição.
- Comando base (repo-only, host padrão OpenCode):

  ```bash
  node src/cli.ts lab llm \
    --host=opencode \
    --scenario=tests/scenarios/github_pr_triage.json \
    --replay=tests/fixtures/github/github_pr_triage \
    --policy=tests/policy/github.json \
    --modes=baseline,shaper,view --runs=3 --out=traces/llm \
    [--model=openrouter/deepseek/deepseek-v4.1-flash-1214] \
    [--opencode-bin=opencode] [--budget-usd=...] [--latency]
  ```

  Alternativa API direta: `--host=api` com as variáveis
  `MCP_CLEANER_LLM_*` (inclusive preços se usar `--budget-usd`).
- Critério: em execuções reais da triagem, o modelo conclui a tarefa com todos os
  `assert_paths_exist` acessíveis (no payload ou via `expand_handle`), custo de
  tokens por sessão menor que o mesmo modelo sem o sidecar e nenhum ID ou valor
  podado alucinado.
- Não é gate de CI; os testes automatizados exercitam o loop contra mock HTTP
  local (`api`) e um fake `opencode` executável injetado (`opencode`).

## Resultado real (2026-12-25)

Com `node src/cli.ts lab llm --host=opencode --model=openrouter/deepseek/deepseek-v4.1-flash-1214
--scenario=tests/scenarios/github_pr_triage.json --view-scenario=tests/scenarios/github_pr_view.json
--replay=tests/fixtures/github/github_pr_triage --policy=tests/policy/github.json
--modes=baseline,shaper,view --runs=3 --budget-usd=1 --out=traces/llm-ab --latency`
(total gasto ~US$ 0,0308; artefatos em `traces/llm-ab/`, gitignored):

| modo | sucesso | integridade | alucinações | tokens mediana | custo mediana | round-trips | expand_calls |
|---|---|---|---|---|---|---|---|
| baseline | 2/3 | 3/3 | 0 | 94.913 | US$ 0,003906288 | 8 | 0 |
| shaper | 3/3 | 3/3 | 0 | 58.217 (−38,66%) | US$ 0,00320334 (−18,00%) | 5 | 1 |
| view | 3/3 | 3/3 | 0 | 62.367 (−34,29%) | US$ 0,002287628 (−41,44%) | 4 | 3 |

- Gate do relatório: `comparison.shaper.gate_passed=true` e
  `comparison.view.gate_passed=true` (medianas menores em tokens e custo,
  sucesso/integridade em todas as execuções do modo, zero alucinações).
- O baseline teve 1 execução incompleta (resposta sem um arquivo, sem
  alucinação); shaper e view completaram 3/3.
- Validação via MCP do n8n: workflow **“mcp-cleaner - validação de ganho Fase
  3”** (`Vu4bMyIyNkJdTy7b`, projeto pessoal; rascunho, não publicado) executado
  em modo manual (execution `161`, status `success`) com o resumo do
  `report.json`; o Code node recalculou os ganhos e devolveu
  `verdict: "aprovado"` (`shaper` 38,66% tokens/18% custo; `view` 34,29%
  tokens/41,44% custo).
- Limitação medida: o Code Mode do OpenCode busca as ferramentas sob demanda
  (não envia o `tools/list` bruto com ícones/metadados no prompt); portanto este
  A/B real mede o ganho de payload/View/expand no host OpenCode. O ganho de
  catálogo bruto (ícones) continua coberto pelo protocolo do host `api`
  (`chat-completions-json-tools-v1`, catálogo verbatim nas mensagens).
- O parser do harness foi ajustado ao formato real do OpenCode 2.6.6: resultados
  MCP podem vir concatenados com o aviso de omissão (lê o primeiro JSON
  completo), respostas aninhadas em `execute` são inspecionadas recursivamente
  e `session export` é a fonte de tokens/custo/toolCalls.

## Métricas

- taxa de sucesso da tarefa;
- integridade dos valores;
- `expand_calls` por sessão;
- tokens (breakdown + total) e custo por sessão com e sem sidecar;
- round-trips e turns por sessão.

## Riscos

- Não-determinismo do modelo mascara o A/B; precisa de N execuções com mesmo
  modelo e mesmo prompt.
- Formato de eventos/export/metadata do OpenCode pode mudar entre versões; o
  harness faz parsing defensivo e fallback, mas a validação real deve conferir
  `expand_calls`/round-trips e tokens/custo. Código arbitrário dentro de
  `execute` (Code Mode) não é analisado; contagem depende de metadata/blocos de
  tool.
- `gpt-tokenizer` não é o tokenizer do provedor real; a fatura tem que vir do
  OpenCode/API.
- Host real pode não propagar `traceparent`; v1 traça por sessão.
- Custo de API e latência por bateria; `--archived` evita sessões de teste na
  lista do OpenCode, mas o `session export` ainda depende do banco local do
  OpenCode.
- Alguns provedores compatíveis podem não devolver `usage` por chamada; o host
  `api` falha explicitamente em vez de estimar localmente. No OpenCode, se
  `info.tokens`/eventos faltarem, o breakdown fica zerado e o custo `null`.
