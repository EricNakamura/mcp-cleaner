<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="mcp-cleaner — sidecar MCP que corta catálogo e respostas e guarda o corte; triagem GitHub de 230.860 para 35.229 tokens (−84,7%)">
</p>

Sidecar MCP local que **corta o catálogo e as respostas dos seus servidores MCP** e guarda o que cortou em memória para o agente recuperar com `expand_handle` quando precisar. A política é aprendida das suas próprias sessões, sem LLM no caminho crítico e com saída determinística.

## Prova

### Triagem GitHub (`github_pr_triage`, fixtures reais do `github-mcp-server`)

| | passthrough | com mcp-cleaner |
|---|---:|---:|
| tokens acumulados na sessão | 230.860 | **35.229 (−84,7%)** |
| catálogo (`tools/list`) | 29.894 | 7.068 |
| tokens de payload | 43.795 | 2.722 |
| integridade | ✅ | ✅ |

- View `github_pr_view`: resolve a triagem em **1 chamada** (fan-out + join), `12.552` tokens, 5 asserts verdes, zero `expand_handle`.
- Duas execuções idênticas byte a byte (`sha256` igual em `report.json` e `spans.jsonl`).

### A/B com LLM real (OpenCode CLI + OpenRouter, 3 execuções por modo)

Modelo `openrouter/deepseek/deepseek-v4.1-flash-1214`, custo total das sessões ~US$ 0,031.

| modo | tokens (mediana) | custo (mediana) | sucesso |
|---|---:|---:|---:|
| baseline | 94.913 | US$ 0,003906 | 2/3 |
| shaper | **58.217 (−38,66%)** | **US$ 0,003203 (−18,00%)** | 3/3 |
| view | 62.367 (−34,29%) | US$ 0,002288 (−41,44%) | 3/3 |

Integridade 3/3 e zero alucinações em todos os modos. O Code Mode do OpenCode já busca tools sob demanda; o ganho sobre catálogo e ícones aparece no host `api`, que envia o catálogo verbatim.

### Teste real no Dokploy MCP (604 tools, orçamento US$ 1)

Servidor real `dokploy-mcp` com 604 tools (319.153 B de catálogo, sem `icons`/`_links`), tarefa read-only de resumo de um compose, 3 execuções por modo, gasto total US$ 0,0108.

| modo | tokens (mediana) | custo (mediana) | round-trips | `expand_handle` | sucesso |
|---|---:|---:|---:|---:|---:|
| baseline | 41.964 | US$ 0,001549 | 4 | 0 | 3/3 |
| shaper | 75.425 (+79,7%) | US$ 0,001606 (+3,7%) | 18 | 14 | 3/3 |

Respostas corretas 3/3 e zero alucinações nos dois modos. **Resultado negativo:** a política aprendida em 2 sessões podou 180 caminhos, incluindo campos usados só na resposta final (nomes, repositório, branch, host, `deploymentId`); o agente recuperou via `expand_handle`, mas as chamadas extras custaram mais tokens do que a poda economizou. As regras estáticas não cortaram o catálogo porque ele não tem `icons`/`_links`.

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
  <img src="./assets/readme/workflow.svg" width="100%" alt="Fluxo: app MCP troca com o servidor MCP através do mcp-cleaner; o sidecar poda catálogo e payload, guarda o corte num handle em memória e aprende a política com as sessões">
</p>

- **Shaper** (padrão) aplica a política, poda catálogo e payload, anexa um aviso de omissão + handle e expõe `expand_handle`. **Passthrough** nunca altera bytes.
- **Nada se perde:** `expand_handle` devolve qualquer caminho podado. Um miss de handle (caminho podado ausente) move exatamente aquele `(tool, path)` para `keep` na próxima gravação da política — sem propagar e sem mudar a resposta atual.
- **Aprendizado local:** depois de 2 sessões limpas, caminhos nunca usados viram `prune` em `~/.mcp-cleaner/<servidor>.json`. `--policy <arquivo>` é somente leitura; `--no-learn` desliga aprendizado, gain e telemetria.
- **View Tools:** declare em `policy.views` um fluxo read-only de fan-out + join (1:1 ou 1:N); ele aparece como `view_<nome>` e devolve um único resultado podado. Teto padrão de 20 chamadas por execução; qualquer erro vira erro explícito, nunca resultado parcial.

## O que você ganha

- **Menos contexto por passo:** corta ícones PNG em base64, metadados nunca lidos e campos vazios, guiado pela telemetria da sua própria sessão em vez de chutes.
- **Reversível:** o que foi cortado fica num handle em memória (TTL 5 min, teto 64 MB), recuperável pela tool `expand_handle`.
- **Fluxos N+1 viram 1 chamada:** View Tools fazem fan-out paralelo e join determinístico.
- **Ganho visível na sua máquina:** `mcp-cleaner gain` resume os tokens economizados (estimativa com `gpt-tokenizer`, só sessões shaper; `--server`, `--json`, `--reset`).

## Privacidade e limites

- **Telemetria anônima é opt-in e desligada por padrão.** Quando ligada, envia só contadores no fim da sessão (sem payload, argumentos, nomes de tool/servidor/path, IP, UA ou hash). `mcp-cleaner telemetry on|off|status`; `off` apaga o token. Cliente e coletor prontos; deploy e smoke TLS ainda pendentes (Fase 4 em curso).
- **Payload nunca é gravado em disco;** a política guarda só caminhos e contadores, e a telemetria só agregados. Handles vivem só em memória.
- **Só poda `content[].text` que parseia como JSON.** Mídia, texto não-JSON, `structuredContent`, `initialize` e argumentos do servidor passam intactos.
- **Fail-open:** política ilegível ou erro local → aviso no stderr e tráfego intacto. O sidecar não valida schema nem conserta upstream malformado.
- **Ícones fora é o padrão** (ganho em LLM, regressão em host gráfico): use `--keep-icons` para preservar `$..icons`.
- **Views são manuais** (sem síntese automática), só read-only, só no shaper, e entram no catálogo de toda sessão da política.
- **Aprendizado por argumentos:** só marca como quente o valor que vira argumento de outra chamada; campos usados apenas na resposta final podem ser podados após 2 sessões e recuperados via `expand_handle` — em tarefas read-only isso pode custar mais tokens do que economiza (ver teste Dokploy acima).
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

MIT. Invariantes e detalhes técnicos em [`AGENTS.md`](AGENTS.md), [`GLOSSARY.md`](GLOSSARY.md) e [`docs/`](docs/).
