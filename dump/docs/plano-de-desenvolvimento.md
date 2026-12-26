# Plano de desenvolvimento

`mcp-cleaner` é um sidecar MCP que tira do fio o que o agente não usa, sem perder
valor que ele usa no passo seguinte. Este documento é o índice do plano: fontes
de verdade, estado, fases e regras. O detalhe de cada fase restante está em
`dump/docs/fases/`.

## Fontes de verdade

| Documento | Papel | Normativo? |
|---|---|---|
| `README.md` | promessa ao usuário: uso, limites, prova | sim |
| `AGENTS.md` | spec técnica: invariantes, métricas, medições, milestones | sim |
| [`dump/IDEA.md`](../IDEA.md) | tese original | histórico, não normativo |
| `GLOSSARY.md` | vocabulário canônico | nomes, não escopo |
| `dump/docs/` | este plano, docs de fase e estudos | sim para o quê e quando |

Em conflito, valem `README.md` + `AGENTS.md`. O plano só propõe o que fecha a
lacuna entre os dois: não promete capacidade que o README não pode oferecer nem
contraria os invariantes do `AGENTS.md`. As perguntas e respostas sobre regras de
negócio ficam em [`regras-de-negocio.md`](regras-de-negocio.md).

## Estado

M0 Fio, M1 Raio-X, M2 Shaper, M2b Handles, a Fase 1 — Views, a Fase 2 — Lacunas
de produto, a Fase 3 — LLM real e a Fase 5 — Gain estão concluídos (detalhe e
números no `AGENTS.md` e nos docs de fase). A Fase 4 — Telemetria está em curso:
o código, os testes e o runbook estão prontos, mas o deploy no Dokploy e o smoke
TLS de produção ficam pendentes. Fases sem documento próprio entram na tabela só
como registro.

## Fases

| Fase | Status | Milestone | Entrega | Gate | Doc |
|---|---|---|---|---|---|
| M0–M2b | ✅ concluído | M0–M2b | fio, raio-X, shaper, handles | ver `AGENTS.md` | [`AGENTS.md`](../../AGENTS.md#ordem) |
| Fase 1 — Views | ✅ concluído | M3 | View Tool declarada executa fan-out + join em 1 chamada | K 4→1, integridade verde, `tokens_snowball` 12.608 ≤ 35.049, determinismo verde | [01-views.md](fases/01-views.md) |
| Fase 2 — Lacunas de produto | ✅ concluído | pendências do M2b e dos Limites | ícone opcional, recalibração de miss, OAuth com cliente pré-registrado | um gate por item + suíte verde | [02-lacunas-de-produto.md](fases/02-lacunas-de-produto.md) |
| Fase 3 — LLM real | ✅ concluído | M4 | harness repo-only `lab llm` (OpenCode CLI + OpenRouter; API direta como alternativa), baseline vs shaper/View, tokens/custo reais, relatório A/B determinístico e testes com fake `opencode`/mock HTTP | A/B real: `shaper` −38,66% tokens/−18,00% custo; `view` −34,29%/−41,44%; 3/3 sucesso/integridade; 0 alucinações; n8n validou (`verdict: aprovado`) | [03-llm-real.md](fases/03-llm-real.md) |
| Fase 4 — Telemetria | 🚧 em curso | — | coletor opt-in seguro (VPS/Dokploy) + cliente anônimo fora do caminho crítico | gate automatizado verde (opt-in/off sem rede; whitelist estrita; testes de abuso; determinismo); smoke TLS/deploy pendente | [04-telemetria.md](fases/04-telemetria.md) |
| Fase 5 — Gain | ✅ concluído | — | `mcp-cleaner gain`: ganhos estimados locais por servidor, sem UI nem telemetria | `230.860 → 35.453` (84,64%, K=4, sessões=1) batendo com o lab; só shaper; `gain.json` sem payload; reset/estado vazio; concorrência; determinismo | [05-gain.md](fases/05-gain.md) |

## Regras

- Fase só fecha com o gate verde **e** `README.md` + `AGENTS.md` atualizados; o
  doc da fase recebe o status `concluído`.
- Doc de fase é vivo: atualizado durante a execução, nunca reescrito para parecer
  que passou.
- Sem documento retroativo para fase concluída.
- ADR só quando a decisão for cara de reverter, surpreendente sem contexto e
  fruto de trade-off real; hoje não há nenhum.
- `IDEA.md` não é atualizado pelo plano; a promessa vive no README.
- Nenhuma fase introduz UI: a promessa é instalar e esquecer; configuração só
  pelos comandos existentes e flags só para exceções.
- `install` e `new` geram `--mode=shaper` com aprendizado ligado; passthrough é
  só manual/lab.
- A tese é piso: corte ≥40% em `tokens_snowball` no `github_pr_triage` sem
  perder valor usado no passo seguinte; regressão em cenário existente bloqueia.

## Template de doc de fase

- **Status** — não iniciado · em curso · concluído · opcional
- **Objetivo** — o que o usuário ganha
- **Hipótese** — o que precisa ser verdade
- **Escopo** e **Não-escopo**
- **Gate verificável** — comando + critério numérico
- **Métricas**
- **Riscos**
- **Decisões abertas**
