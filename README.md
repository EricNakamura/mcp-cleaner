<p align="center">
  <img src="./dump/assets/readme/hero.svg" width="100%" alt="mcp-cleaner — sidecar MCP que corta catálogo e respostas e guarda o corte; triagem GitHub de 230.860 para 35.453 tokens (−84,6%)">
</p>

Sidecar MCP local que **corta o catálogo e as respostas dos seus servidores MCP** e guarda o que cortou em memória para o agente recuperar com `expand_handle` quando precisar. A política é aprendida das suas próprias sessões, sem LLM no caminho crítico e com saída determinística.

## Prova

### 1. Triagem GitHub determinística (`github_pr_triage`, fixtures reais do `github-mcp-server`)

| | passthrough | com mcp-cleaner |
|---|---:|---:|
| tokens acumulados na sessão | 230.860 | **35.453 (−84,6%)** |
| catálogo (`tools/list`) | 29.894 | 7.124 |
| tokens de payload | 43.795 | 2.722 |
| integridade | ✅ | ✅ |

- View `github_pr_view`: resolve a triagem em **1 chamada** (fan-out + join), `12.608` tokens, 5 asserts verdes, zero `expand_handle`.
- Duas execuções idênticas byte a byte (`sha256` igual em `report.json` e `spans.jsonl`).

### 2. A/B real com LLM — GitHub (10 runs por modo)

Modelo `openrouter/deepseek/deepseek-v4.1-flash-1214` via OpenCode CLI/OpenRouter; 30 sessões, custo total US$ 0,1368.

| modo | sucesso/integridade | alucinações | tokens (mediana) | custo (mediana) | round-trips | expand |
|---|---:|---:|---:|---:|---:|---:|
| baseline | 9/10 | 0 | 126.538,5 | US$ 0,005839 | 7,5 | 0 |
| shaper | **10/10** | 0 | **47.661,5 (−62,33%)** | **US$ 0,003507 (−39,94%)** | 5 | 1 |
| view | 9/10 | 0 | 60.159,5 (−52,46%) | US$ 0,004231 (−27,54%) | 4 | 3 |

- Zero alucinações em 30 runs. O `view` falhou o gate por 1 run com resposta válida e completa, mas paths de integridade não capturados pelo parser do OpenCode; o baseline teve 1 run semelhante.
- `comparison.shaper.gate_passed = true`.

### 3. A/B real com LLM — Dokploy MCP (10 runs por modo)

Servidor real `dokploy-mcp` com 604 tools, tarefa read-only de resumo de um compose, política aprendida com 6 regras (`≥300B`) + 3 estáticas; 20 sessões, custo total US$ 0,0386.

| modo | sucesso/integridade | alucinações | tokens (mediana) | custo (mediana) | round-trips | expand |
|---|---:|---:|---:|---:|---:|---:|
| baseline | 10/10 | 0 | 41.730,5 | US$ 0,002183 | 4 | 0 |
| shaper | **10/10** | 0 | **37.753 (−9,53%)** | **US$ 0,001674 (−23,33%)** | 4 | 0 |

- Zero alucinações e zero `expand_handle` nos dois modos; a política não podou nenhum dos 7 campos necessários para a resposta.
- Catálogo bruto do Dokploy: 78.278 tokens; a regra estática `$..$schema` corta 13,9% (67.406) antes do aprendizado.
- Total dos dois A/B: **US$ 0,1754** em 50 sessões reais; números limitados a 1 modelo, 2 servidores e tarefas read-only.
- O Code Mode do OpenCode já busca tools sob demanda; o ganho de catálogo aparece no host `api`, que envia o catálogo verbatim.

## Instalação e primeiro uso

Requer **Node 22+**.

```bash
npm install -g mcp-cleaner

mcp-cleaner install meu-servidor                          # envolve um servidor que já está na sua config
mcp-cleaner install meu-local -- npx -y @seu-pacote-mcp  # adiciona um servidor local novo
mcp-cleaner new meu-remoto --url https://exemplo.com/mcp --oauth  # adiciona um servidor remoto
```

`install`/`new` detectam **OpenCode, Claude Desktop e Cursor** (force com `--client`, aponte o arquivo com `--config`, simule com `--dry-run`). **Reinicie o app** depois. JSONC com comentário ou vírgula sobrando não é reescrito: o bloco é impresso para colar à mão. `wrap` só imprime o JSON; `mcp-cleaner install` sem nome mostra a config detectada e o status.

## Como funciona

<p align="center">
  <img src="./dump/assets/readme/workflow.svg" width="100%" alt="Fluxo: app MCP troca com o servidor MCP através do mcp-cleaner; o sidecar poda catálogo e payload, guarda o corte num handle em memória e aprende a política com as sessões">
</p>

- **Shaper** (padrão) aplica a política, poda catálogo e payload, anexa um aviso de omissão + handle e expõe `expand_handle` quando há poda de payload ativa ou View Tools na política. **Passthrough** nunca altera bytes.
- **Nada se perde:** `expand_handle` devolve qualquer caminho podado (um `path` ou um batch `paths`). Um miss de handle move para `keep` as regras de `prune` que se sobrepõem ao caminho pedido (igual, pai, filho ou raiz) na próxima gravação da política — sem mudar a resposta atual.
- **Aprendizado local:** depois de 2 sessões limpas, campos nunca usados com pelo menos 300 bytes viram `prune` em `~/.mcp-cleaner/<servidor>.json`; caminhos vazios/nulos e containers com filhos não são aprendidos, e `keep` é sempre respeitado no shaping. `--policy <arquivo>` é somente leitura; `--no-learn` desliga aprendizado, gain e telemetria.
- **View Tools:** declare em `policy.views` um fluxo read-only de fan-out + join (1:1 ou 1:N); ele aparece como `view_<nome>` e devolve um único resultado podado. Teto padrão de 20 chamadas por execução; qualquer erro vira erro explícito, nunca resultado parcial.

## O que você ganha

- **Menos contexto por passo:** corta ícones PNG em base64, metadados nunca lidos e campos grandes nunca usados (`≥300B`), guiado pela telemetria da sua própria sessão em vez de chutes.
- **Reversível:** o que foi cortado fica num handle em memória (TTL 5 min, teto 64 MB), recuperável pela tool `expand_handle`.
- **Fluxos N+1 viram 1 chamada:** View Tools fazem fan-out paralelo e join determinístico.
- **Ganho visível na sua máquina:** `mcp-cleaner gain` resume os tokens economizados (estimativa com `gpt-tokenizer`, só sessões shaper; `--server`, `--json`, `--reset`).

## Privacidade e limites

- **Telemetria anônima é opt-in e desligada por padrão.** Quando ligada, envia só contadores no fim da sessão (sem payload, argumentos, nomes de tool/servidor/path, IP, UA ou hash). `mcp-cleaner telemetry on|off|status`; `off` apaga o token. Cliente e coletor prontos; deploy e smoke TLS ainda pendentes (Fase 4 em curso).
- **Payload nunca é gravado em disco;** a política guarda só caminhos e contadores, e a telemetria só agregados. Handles vivem só em memória.
- **Só poda `content[].text` que parseia como JSON.** Mídia, texto não-JSON, `structuredContent`, `initialize` e argumentos do servidor passam intactos.
- **Fail-open:** política ilegível ou erro local → aviso no stderr e tráfego intacto. O sidecar não valida schema nem conserta upstream malformado.
- **Ícones fora é o padrão** (ganho em LLM, regressão em host gráfico): use `--keep-icons` para preservar `$..icons`; `$.._links` e `$..$schema` continuam podados.
- **Views são manuais** (sem síntese automática), só read-only, só no shaper, e entram no catálogo de toda sessão da política.
- **Aprendizado por argumentos:** só marca como quente o valor que vira argumento de outra chamada; campos usados apenas na resposta final podem ser podados após 2 sessões e recuperados via `expand_handle` — o threshold de 300 bytes e o bloqueio por sobreposição reduzem o risco, mas o primeiro contato ainda pode custar mais tokens do que economiza.
- O `gain` é uma estimativa local all-time; sessões anormais podem não ser registradas.

## Configuração avançada

<details>
<summary>OAuth, sidecar manual, flags e variáveis de ambiente</summary>

- **OAuth:** abre o navegador na primeira conexão (ou imprima a URL com `MCP_CLEANER_NO_BROWSER=1`); tokens em `~/.mcp-cleaner/oauth/` (modo 600), refresh automático. Cliente pré-registrado: defina `MCP_CLEANER_OAUTH_CLIENT_ID` (e opcional `MCP_CLEANER_OAUTH_CLIENT_SECRET`) no ambiente do app. Servidor sem escopo anunciado exige `--oauth-scope`. Login quebrado/revogado: apague `~/.mcp-cleaner/oauth/` e reinicie.
- `new`: `--url`, `--oauth` (padrão), `--oauth-scope "a b"`, `--token`, `--no-auth`, `--transport sse`, `--header "Nome: valor"` (repetível, vai para `environment.MCP_CLEANER_HEADERS`), `--telemetry`/`--no-telemetry`.
- `mcp-cleaner sidecar --mode=shaper -- <cmd>` (ou `--mode=passthrough`, `--url <url>`, `--transport`, `--oauth`) roda o proxy à mão. Aceita `--policy <arquivo>`, `--keep-icons`, `--no-learn`.
- `--telemetry`/`--no-telemetry` gravam a escolha em `install`/`new` sem perguntar; sem TTY e sem flag, não pergunta nem grava.
- `wrap <nome> -- <cmd>` imprime o bloco JSON sem gravar; `install` faz backup `.bak` na primeira alteração do arquivo.
- Env: `MCP_CLEANER_HEADERS` (headers fixos em JSON), `MCP_CLEANER_NO_BROWSER`, `MCP_CLEANER_OAUTH_CLIENT_ID`/`MCP_CLEANER_OAUTH_CLIENT_SECRET`, `MCP_CLEANER_TELEMETRY_URL` (padrão `https://telemetria.memremodelacoes.pt`), `MCP_CLEANER_TELEMETRY_TIMEOUT_MS` (padrão `300`).
- `gain` grava contadores agregados em `~/.mcp-cleaner/gain.json` (modo 600, sem payload); `--no-learn`, passthrough e lab/replay nunca gravam.

</details>

## Licença

Apache-2.0. Invariantes e detalhes técnicos em [`AGENTS.md`](AGENTS.md), [`GLOSSARY.md`](GLOSSARY.md) e [`dump/docs/`](dump/docs/).
