# Alvo 2: wrapper OpenAPI→MCP cru

## O que mede

O `github-mcp-server` oficial é curado à mão: `list_pull_requests` devolve 13
campos por PR. O suspeito do `IDEA.md` §1 é outro: o servidor que nasce de
`OpenAPI → MCP` e repassa o objeto REST inteiro. Este alvo existe para medir a
diferença entre os dois sobre **os mesmos dados e as mesmas três rotas**.

A comparação é de payload, não de código: o wrapper não foi escrito para perder.
Ele é um projeto de terceiros, mantido, usado como está.

## Por que este wrapper

`@ivotoby/openapi-mcp-server@1.18.0` (41 versões publicadas, bin
`openapi-mcp-server`). Escolhido porque:

- serve **stdio** (`--transport stdio`), que é o que o lab fala;
- aceita `--api-base-url` / `API_BASE_URL`, então a mesma instância aponta para
  o mock offline ou para `api.github.com` sem editar a spec;
- aceita `--headers` / `API_HEADERS`, então o token não precisa ir no argv;
- devolve o corpo HTTP como `content[0].text` JSON — o formato que o
  `HostRunner` já parseia;
- `--disable-abbreviation` mantém os nomes das tools legíveis e estáveis.

Descartados: `mcp-openapi-server@1.0.0` (uma versão só, sem base URL),
`openapi-mcp-generator@5.0.1` (gera código em vez de servir a spec, o que
introduziria código nosso no meio da medição).

## Comando

```
.bin/raw/node_modules/.bin/openapi-mcp-server --transport stdio \
  --openapi-spec dump/specs/github-mini.yaml --disable-abbreviation
```

O alvo vem do ambiente:

| `API_BASE_URL` | efeito |
|---|---|
| `http://127.0.0.1:8787` | mock offline (`dump/scripts/mock-github-rest.ts`) |
| `https://api.github.com` | GitHub real (`dump/scripts/record-raw.sh`) |

Tools geradas a partir de `dump/specs/github-mini.yaml`:

| tool | rota |
|---|---|
| `repos-list-pull-requests` | `GET /repos/{owner}/{repo}/pulls` |
| `repos-get-pull-request` | `GET /repos/{owner}/{repo}/pulls/{pull_number}` |
| `repos-list-pull-request-files` | `GET /repos/{owner}/{repo}/pulls/{pull_number}/files` |

## Offline (mock)

```bash
./dump/scripts/fetch-upstream-2.sh
node --experimental-strip-types dump/scripts/mock-github-rest.ts --port=8787 &
API_BASE_URL=http://127.0.0.1:8787 pnpm lab run \
  --scenario=tests/scenarios/raw_github_pr_triage.json --out=traces/raw-triage \
  --upstream=".bin/raw/node_modules/.bin/openapi-mcp-server --transport stdio --openapi-spec dump/specs/github-mini.yaml --disable-abbreviation"
```

O mock serve **fixtures de forma, não de medição**: os campos e o aninhamento
são os do REST real, os números são inventados. Ele prova o fio (wrapper →
HTTP → `CallToolResult`), não a economia. Payload do mock não entra em tabela.

## Online (real)

```bash
./dump/scripts/record-raw.sh    # precisa de GITHUB_TOKEN no .env e de DNS
```

Grava `tests/fixtures/raw_github/raw_github_pr_{triage,deep}/`. Depois disso o lab
roda em replay, como o alvo curado.

## O que falsificaria a hipótese

A hipótese é: **o wrapper cru custa mais contexto que o servidor curado sobre
os mesmos dados.**

Falsificada se, nas fixtures reais:

1. `tokens_snowball` do `raw_github_pr_triage` ≤ do `github_pr_triage`; ou
2. o objeto de PR do wrapper tiver ~13 campos, não ~48.

Já se sabe que a hipótese **não vale no eixo do catálogo**: 3 tools do wrapper
custam 361 tokens contra 4.934 do toolset `pull_requests` do servidor oficial
(que carrega ícones PNG em base64). O wrapper é mais barato no `tools/list` e
mais caro no `tools/call`. O experimento mede qual dos dois domina a sessão.

## Medido no mock (forma, não economia)

| chamada | curado (fixture real) | wrapper (mock) | razão |
|---|---|---|---|
| listar 3 PRs | 14.174 B / 13 campos | 61.489 B / 48 campos | 4,3× |
| 1 PR | 6.715 B / 20 campos | 19.950 B / 48 campos | 3,0× |

O wrapper re-serializa com indentação de 2 espaços: 50.244 B de HTTP viram
61.489 B de `content[0].text` (+22%). Os valores são idênticos aos do corpo
HTTP, verificado por deep-equal nos três endpoints.

A rota `files` não é comparável no mock: o `patch` canned tem 3 linhas, o real
tem centenas. Só a gravação online responde por ela.
