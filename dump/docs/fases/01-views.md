# Fase 1 — Views

**Status:** concluído
**Milestone:** M3

## Objetivo

Permitir que uma View Tool declarada em `policy.views` execute, numa única
chamada `tools/call`, o fan-out paralelo e o join que hoje o agente faz em várias
chamadas.

## Hipótese

Se o sidecar compilar o fluxo `list_pull_requests` → `pull_request_read`
(`get_files`) numa View Tool, o agente conclui a triagem com K=1 em vez de K=4,
sem perder informação e carregando menos contexto acumulado.

## Escopo

- Executar views declaradas à mão em `policy.views` no modo shaper: a View Tool
  aparece em `tools/list` como `view_<nome>` e, quando chamada, o sidecar faz
  fan-out paralelo ao upstream, faz o join e poda o resultado com as regras da
  política.
- Colisão de nome com tool do upstream, `expand_handle` ou outra view é erro de
  política explícito: a policy não carrega.
- Uma view só pode referenciar tools com `annotations.readOnlyHint === true` no
  catálogo upstream; tool sem a anotação ou com hint falso é erro de política.
- Falha em qualquer perna do fan-out aborta a chamada inteira com erro JSON-RPC
  explícito; nunca devolve resultado parcial.
- Cada view tem teto duro de fan-out (padrão 20 chamadas por execução, ajustável
  na policy); estourar o teto é erro explícito, nunca corte silencioso de itens.
- A View Tool só existe e executa no modo shaper; no passthrough não aparece em
  `tools/list` e não há fan-out.
- A chamada da View Tool devolve um único `CallToolResult` podado; caminhos
  omitidos seguem recuperáveis via handle/`expand_handle`, como nas tools comuns.
- Declarar em `tests/policy/github.json` a view que cobre o fluxo do
  `github_pr_triage`.
- Adicionar um cenário dedicado que chama a view e faz o serviço do
  `github_pr_triage` em uma única chamada.

## Não-escopo

- Sintetizar, aprender ou sugerir views automaticamente (`learn` continua
  emitindo `views: []`).
- Views que escrevem no upstream (só leitura).
- Mudanças em `new`/`install` para criar views.
- Formas de view além do join 1:1 ou 1:N a partir do passo raiz (agregação,
  ordenação, filtro, N:M).

## Resultado do gate

Comando:

```bash
node src/cli.ts lab run --scenario=tests/scenarios/github_pr_view.json \
  --out=traces/view --replay=tests/fixtures/github/github_pr_triage \
  --policy=tests/policy/github.json
```

Saída: exit `0`, `steps=1` (K=1), integridade verde com os 5 asserts,
`tokens_snowball=12608`, `tokens_tools=7124`, `tokens_total=5484`,
`expand_calls=0`.

- `pnpm test:determinism` verde (inclui 2 runs do cenário da view com `sha256`
  idêntico em `report.json`, `calls.jsonl` e `spans.jsonl`);
- `github_pr_triage`, `github_pr_deep` e `github_code_search` continuam com
  integridade verde e exit `0`. O catálogo ganhou a View Tool declarada
  (`+51` tokens em `tokens_tools`): o `github_pr_triage` foi de
  `35249/7073` para `35453/7124` (`tokens_snowball/tokens_tools`);
- `pnpm typecheck` e `pnpm test` verdes (inclui `src/sidecar/views.test.ts`).

## Decisões abertas (resolvidas)

- **Schema de `policy.views`:** cada view tem `name` (exposto como
  `view_<name>`), `description`, `max_calls` opcional (padrão `20`; teto duro
  de chamadas de fan-out por execução, ajustável na policy), `root: { tool,
  arguments }` e `leg: { tool, arguments, for_each: { from: "root", path, as },
  join: "1:1" | "1:N" }`.
- **Argumento do passo raiz e `for_each`:** os argumentos declarados em
  `root.arguments` são o padrão; argumentos passados na chamada da view são
  sobrepostos a eles. A perna declara `for_each` sobre o resultado raiz
  (`path` + `as`); cada item raiz gera exatamente uma chamada da perna e
  `${as}` é substituído nos argumentos (string inteira preserva o tipo). O
  join `1:1` mescla o objeto retornado pela perna em cada item raiz; `1:N`
  achata o array retornado, repetindo os campos do item raiz em ordem
  determinística (campos da perna vencem em colisão de chave).
- **Nome do cenário de gate:** `tests/scenarios/github_pr_view.json`; a view em
  `tests/policy/github.json` é `github_pr_triage`, exposta como
  `view_github_pr_triage`.
- **Validação:** colisões entre views e com `expand_handle` são rejeitadas no
  load da policy; colisão com tool upstream, tool inexistente ou tool sem
  `annotations.readOnlyHint === true` são validadas contra o catálogo do
  `tools/list`. Em qualquer erro de policy o sidecar faz fail-open local com
  aviso no stderr, sem alterar o tráfego; a view não é exposta nem executada.
- **Poda, handle e miss:** o resultado unido é podado pelas regras cujo
  `tool` é `view_<name>` (declaradas em `tests/policy/github.json`); o handle guarda
  o payload unido original e o aviso cita caminhos reais. O handle pertence à
  view, então um miss de `expand_handle` recalibra exatamente
  `(view_<name>, path)` no próximo salvamento, sem propagar para as tools
  envolvidas nem para `tools/list`.
- **Modo:** View Tools só aparecem em `tools/list` e executam em
  `--mode=shaper`; `--mode=passthrough` as ignora mesmo com `--policy`.

## Critérios (referência)

- exit code `0`;
- K = 1 round-trip `tools/call`;
- integridade verde com os mesmos `assert_paths_exist` do `github_pr_triage`
  (`$[*].number`, `$[*].title`, `$[*].user.login`, `$[*].filename`,
  `$[*].status`);
- `tokens_snowball` ≤ 35.049 (baseline shaper anterior);
- `pnpm test:determinism` verde (2 runs com `sha256` idêntico);
- `github_pr_triage`, `github_pr_deep` e `github_code_search` continuam
  passando sem mudança.

## Métricas

- K (round-trips): 4 → 1.
- `tokens_snowball` contra 35.049.
- Integridade: 100% dos asserts.
- `expand_calls`.
- `sha256` de `report.json` e `spans.jsonl`.

## Riscos

- Host que cacheia `tools/list` pode não ver a View Tool, como já acontece com
  `expand_handle`.
- View declarada à mão não prova síntese automática de views; essa parte da tese
  continua não demonstrada.
- Fan-out paralelo exige join determinístico (agrupar e ordenar pela chave); sem
  isso a ordem dos resultados muda entre runs.
- View apontando para tool upstream inexistente ou com argumento faltando precisa
  virar erro JSON-RPC explícito, nunca silêncio.
- Upstream que não anota `readOnlyHint` bloqueia views: a regra de leitura é erro
  de política, não exceção implícita.
- A View Tool declarada em `tests/policy/github.json` aparece no catálogo de todos os
  cenários que usam essa política (`+51` tokens em `tokens_tools`); é o custo de
  manter o catálogo estável desde a primeira conexão.
