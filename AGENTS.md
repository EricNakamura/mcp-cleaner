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

Medido com `policy/github.json` (57 prune, 13 keep, aprendida em 3 cenários),
toolset `default`, integridade verde nos três:

| cenário | K | base | shaper | corte | catálogo no base |
|---|---|---|---|---|---|
| `pr_triage` | 4 | 230.860 | 34.760 | 84,9% | 52% |
| `pr_deep` | 3 | 119.765 | 45.767 | 61,8% | 75% |
| `code_search` | 1 | 32.751 | 8.341 | 74,5% | 91% |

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
| oficial + sidecar | 7.018 | 2.730 | 35.049 | ✅ |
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
src/telemetry/  setup OTel + exporter JSONL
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

**`report.json`** — métricas do run, diffável:
`{ scenario, mode, steps, tokens_total, tokens_snowball,
integrity: { passed, failed: [] }, expand_calls }`. Sem tempo, sem path.

## CLI e exit codes

```
mcp-cleaner new [<name>] [--url=<url>] [--oauth|--token=<t>|--no-auth] [--transport=sse] [--config=<f>] [--dry-run]
mcp-cleaner install <name> [--config=<f>] [--client=<kind>] [--dry-run] -- <upstream>
mcp-cleaner wrap <name> -- <upstream>
mcp-cleaner sidecar --mode=passthrough|shaper --policy=<f> -- <upstream>
mcp-cleaner sidecar --mode=passthrough|shaper [--transport=streamable|sse] [--oauth [--oauth-scope=<s>]] --url=<url>
mcp-cleaner lab record --scenario=<f> --out=<dir> --upstream=<cmd>
mcp-cleaner lab run    --scenario=<f> --out=<dir> (--replay=<d>|--upstream=<cmd>) [--policy=<f>]
mcp-cleaner lab learn  --traces=<dir> --out=<policy>
mcp-cleaner replay     --fixtures=<dir>
```

`install`, `wrap` e `sidecar` são o pacote publicado (`dist/mcp-cleaner.js`,
via tsup); `lab` e `replay` só rodam do repositório (`src/cli.ts`). A política
padrão fica em `~/.mcp-cleaner/<servidor>.json`.

`lab run --policy` implica `mode=shaper` e insere o sidecar no meio do fio.
Sem `--policy`, é passthrough direto. O modo do relatório é derivado, não declarado.

`0` ok · `1` falha de integridade · `2` fixture miss · `3` violação de determinismo.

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

## Ordem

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
A recalibração automática da política por cache miss ainda não existe: hoje o
miss é contado (`expand_calls`), não aprendido.

**M3 Views** — spec declarativa em `policy.views`, fan-out paralelo + join.
Gate: K cai de 4 para 1, integridade mantida.

**M4 LLM real** — opcional, só depois de M3.

## Métricas

1. `tokens_snowball = Σ_{t=1..K} ( T_tools + Σ_{i=1..t} T_result_i )`
2. Integridade: todo `assert_paths_exist` passa.
3. Round-trips K e `expand_calls`.
4. Overhead em `latency.jsonl`: shaper − passthrough.

## Riscos

- Host real não propaga `traceparent`. v1: trace = sessão (uma conexão stdio).
- `expand_handle` muda `tools/list`; host que cacheia catálogo pode não vê-la.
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
