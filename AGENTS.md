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
guiado por telemetria. Tese e motivação em `dump/IDEA.md`; este arquivo é a spec.

## Pensar antes de implementar

desenvolvimento de testes e mapemaneto do máximo de cenários possíveis é ANTES do desenvolvimento efetivo da implementação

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
tests/          testes (espelham src/) + fixtures/, policy/ e scenarios/
traces/         saída (gitignored)
```
