# Fase 5 — Gain

**Status:** concluído
**Milestone:** — (fase independente; funciona sem telemetria)

## Objetivo

Mostrar ao usuário, local e offline, quanto o `mcp-cleaner` economizou com o
uso real — pelo comando `mcp-cleaner gain`, sem UI e sem depender da Fase 4.

## Hipótese

Se o sidecar gravar contadores locais por sessão em modo shaper e
`mcp-cleaner gain` resumir em tokens estimados e `%` de `tokens_snowball`, o
usuário enxerga o retorno da ferramenta sem abrir mão de privacidade nem
configurar nada além do que já fez.

## Escopo

### Coleta local

- Só sessões em modo **shaper** entram; passthrough não conta.
- Por sessão, guardar apenas agregados: tokens estimados (catálogo + resultados
  antes vs. depois), chamadas, bytes e campos podados, `expand_calls` e
  contadores por servidor.
- Cálculo com a mesma fórmula de `tokens_snowball` do lab e com
  `gpt-tokenizer`; a saída rotula **estimativa** (não é o tokenizer do Claude).
- Arquivo próprio `~/.mcp-cleaner/gain.json` (modo 600), escrito de forma
  atômica com lock + merge (mesma regra de sessões concorrentes da política).
  Nunca guarda payload, argumento ou valor.
- Sessão encerrada de forma anormal pode perder o registro; gravação no fim da
  sessão, sem flush a cada chamada.
- `lab`/replay não gravam gain: rodar a prova do README não infla os números.

### Comando

- `mcp-cleaner gain`: resumo acumulado desde sempre com tokens economizados
  estimados, `%` de `tokens_snowball`, sessões, chamadas, campos/bytes podados,
  `expand_calls` e quebra por servidor.
- `--server <nome>` filtra um servidor; `--json` para script; `--reset` apaga o
  arquivo e zera.
- Sem dados: estado vazio honesto (`nenhuma sessão shaper registrada ainda`),
  exit `0`, sem inventar número.
- Documentado no README e no `--help`; nenhuma mudança no fluxo de
  `install`/`new`.

## Não-escopo

- UI, dashboard ou gráfico.
- Série temporal por dia; só acumulado all-time na v1.
- Quebra por tool ou por path na v1; só por servidor.
- Ganho de round-trips de View Tool: no v1 mede somente catálogo + resultados
  podados.
- Telemetria/coletor, sincronização entre máquinas ou envio pela rede.
- Guardar payload, argumento, valor ou histórico de respostas.

## Gate verificável

`pnpm test`, `pnpm typecheck` e `pnpm test:determinism` verdes, cobrindo:

- sessão shaper controlada com as fixtures do `github_pr_triage` em `HOME`
  temporário → `mcp-cleaner gain --json` devolve `tokens_before` = 230.860,
  `tokens_after` = 35.453 com `tests/policy/github.json` (que contém a View Tool; sem
  a view, 35.249), corte de 84,64% (84,73% sem a view), K = 4, sessões = 1;
  saída humana contém "estimativa";
- `--server` filtra o servidor certo; servidor desconhecido/sem dados mostra o
  estado vazio e sai `0`;
- `--reset` esvazia o arquivo; rodar de novo mostra o estado vazio;
- sessão passthrough não altera o gain;
- rodar os comandos da prova do README (`lab`) não altera `gain.json`;
- `gain.json` tem modo 600, escrita atômica, contém só chaves da whitelist de
  contadores (nenhum payload/argumento/valor), e duas sessões concorrentes
  somam os contadores sem uma sobrescrever a outra;
- `--json` é estável entre runs (ordenação por chave, sem relógio no conteúdo).

### Nota de baseline (catálogo alterado pela View Tool)

O gate original citava `tokens_after = 35.049` (84,8%), medido em traces
anteriores à Fase 1 e a ajustes posteriores de catálogo. O baseline medido hoje
com a mesma política `tests/policy/github.json`:

- sem a View Tool declarada em `policy.views`: `tokens_tools = 7.073`,
  `tokens_snowball = 35.249` (84,73%);
- com a View Tool `view_github_pr_triage`: `tokens_tools = 7.124` (+51 tokens no
  catálogo), `tokens_snowball = 35.453` (+204 = 4 × 51 no snowball, pois K=4)
  e corte de 84,64%.

O gain usa exatamente a mesma fórmula do lab, então acompanha o baseline real
da política usada: 35.453 com `tests/policy/github.json` atual (ou 35.249 se a
política semeada não tiver `views`), sempre com `tokens_before = 230.860`.


## Métricas

- `tokens_before`, `tokens_after`, `saved_tokens` e `saved_pct` por sessão e
  acumulados;
- sessões, chamadas, campos/bytes podados e `expand_calls` por servidor;
- tempo de escrita no encerramento (fora do caminho crítico de cada chamada).

## Riscos

- `gpt-tokenizer` não é o tokenizer do Claude: o número é estimativa, não
  fatura; o rótulo precisa ficar visível na saída.
- Sessões iniciais (só regras estáticas) mostram ganho menor; o comando pode
  parecer decepcionante antes de o aprendizado amadurecer.
- Sessão que crasha ou é morta perde o registro; não há retry nem flush
  contínuo.
- `gain.json` pode crescer com o número de servidores; não há expurgo na v1.
- `--reset` é destrutivo e imediato; precisa de mensagem clara (e teste).
- Impedir a gravação em `lab`/replay exige ligação explícita no sidecar; se
  falhar, rodar a prova infla os números locais.

## Decisões abertas (resolvidas)

- **Arquivo e schema:** `~/.mcp-cleaner/gain.json`, modo 600, escrito com
  temp+rename sob lock (`.lock`, irmão do arquivo; mesma regra de sessões
  concorrentes da política). Schema v1 com chaves ordenadas e sem relógio:
  `{ version: 1, servers: { "<serverInfo.name>": { calls, expand_calls,
  pruned_bytes, pruned_fields, sessions, tokens_after, tokens_before } } }`.
  Nenhum payload, argumento, valor, tool/path, histórico de respostas ou
  timestamp; só contadores e o nome do servidor.
- **`lab`/replay:** `--no-learn` também desliga a gravação do gain (sem flag
  nova). `lab run` já passa `--no-learn` ao sidecar, então a prova do README não
  altera `gain.json`; replay puro não tem sidecar e passthrough nunca cria o
  arquivo. Sessão sem `initialize` (servidor desconhecido) ou sem resultado de
  `tools/call` também não grava.
- **Contagem de tokens:** mesma fórmula `snowball(tokensTools, resultTokens)` e
  `countTokens` (`gpt-tokenizer`) do lab (`src/lab/metrics.ts`). Antes =
  `tools/list` bruto + resultados brutos na ordem das chamadas; depois =
  `tools/list` e resultados exatamente como o host os recebe, incluindo avisos,
  `_meta`/handle e as tools `expand_handle`/View Tool no catálogo. Chamadas
  locais contam como um passo `tools/call`: a view usa o resultado unido bruto
  vs o resultado podado (fan-out não conta como round-trip do host, conforme o
  não-escopo); `expand_handle` usa o próprio resultado local antes/depois e
  incrementa `expand_calls`. `calls` conta chamadas `tools/call` respondidas ao
  host (K do lab).
- **Saída:** humana em português com "estimativa" explícita e aviso de que
  `gpt-tokenizer` não é o tokenizer do Claude; `--json` com totais no topo
  (`tokens_before`, `tokens_after`, `saved_tokens`, `saved_pct`, `sessions`,
  `calls`, `expand_calls`, `pruned_fields`, `pruned_bytes`) e quebra `servers`
  ordenada por nome; `saved_pct` arredondado em 2 casas. Sem dados (ou filtro
  desconhecido): `nenhuma sessão shaper registrada ainda` e exit `0`.
- **`--reset`:** apaga o arquivo imediatamente, sem confirmação (compatível com
  script), sob o mesmo lock, com mensagem clara; apaga todos os servidores e a
  próxima execução mostra o estado vazio.

## Resultado do gate

- `src/sidecar/gain.test.ts` cobre todos os itens do gate: sessão shaper
  controlada com `github_pr_triage` → `230.860 → 35.453` (84,64%, K=4,
  sessões=1) e `35.249` (84,73%) com política sem `views`; estado vazio,
  `--server`, `--reset`; passthrough/`--no-learn`/`lab` sem efeito no arquivo;
  view e `expand_handle`; modo 600, whitelist, concorrência sob lock, escrita
  atômica, fail-open com aviso; `--json` estável; help/usage.
- `pnpm typecheck`, `pnpm test` (143 testes) e `pnpm test:determinism` (4)
  verdes.
