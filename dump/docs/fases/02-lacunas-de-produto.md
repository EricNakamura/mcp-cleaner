# Fase 2 — Lacunas de produto

**Status:** concluído
**Milestone:** fecha pendências do M2b e itens de "Limites" do README

## Objetivo

Fechar as três lacunas que o README e o `AGENTS.md` já declaram e que atrapalham
uso real: remoção de ícones sem opção, miss de handle que não recalibra a
política e OAuth que não cobre cliente pré-registrado.

## Hipótese

Com as três fechadas, o produto deixa de ter regressão conhecida em host
gráfico, para de repetir uma poda que o agente já rejeitou e cobre servidores
OAuth sem registro dinâmico de cliente.

## Escopo

### 2.1 Ícones como opção

- A poda de `$..icons` continua sendo o padrão no modo shaper.
- Nova flag `--keep-icons` preserva os ícones no `tools/list`; precisa ser
  propagada por `install`, `new`, `wrap` e `sidecar` como as demais opções.
- A flag afeta só `$..icons` do `tools/list`; `$.._links` e poda de payload
  continuam iguais.
- README: registrar a flag na referência e tirar "deve virar opção" dos Limites.

Gate:

```bash
node src/cli.ts lab run --scenario=tests/scenarios/github_pr_triage.json \
  --out=traces/keep-icons --replay=tests/fixtures/github/github_pr_triage \
  --policy=tests/policy/github.json --keep-icons
```

- com `--keep-icons`: todos os `icons` do `tools/list` original presentes,
  integridade verde e exit code `0`;
- sem a flag: números atuais inalterados (`tokens_tools` = 7.073 medido no
  `github_pr_triage` antes da View Tool da Fase 1, que o sobe para 7.124 no
  `tests/policy/github.json` atual).

### 2.2 Recalibração automática de miss

- Quando `expand_handle` pede um caminho que a política podou, o sidecar
  registra o miss e, na próxima gravação da política, tira o caminho de `prune`
  e o coloca em `keep` com evidência — determinístico, sem edição manual.
- 1 miss já basta e bloqueia a poda daquele `(tool, path)` para sempre, sem
  decaimento.
- Recalibra exatamente o `(tool, path)` pedido, sem propagar para pai, filho ou
  irmão.
- Vale só para caminhos de payload de `tools/call` (não `tools/list`, que só sai
  por `--keep-icons` ou edição manual), e só afeta sessões futuras do mesmo
  servidor; a resposta da chamada atual não muda.

Gate:

- rodar `github_pr_expand` duas vezes com a mesma política em arquivo temporário;
- após a 1ª sessão, `$[*].body` sai de `prune` e entra em `keep`;
- na 2ª sessão, `body` não é mais podado: sem aviso de omissão para `body` e
  `expand_calls` = 0 para ele;
- dois runs do mesmo par de sessões produzem a mesma política final (byte a
  byte).

Nota de execução (regra 8): `--policy` é somente leitura, então o gate usa um
`HOME` temporário com a política no caminho padrão (`~/.mcp-cleaner/<servidor>.json`)
e roda o sidecar com aprendizado ligado em duas sessões via replay (o `lab run`
força `--no-learn`). Também cobre `--policy` como base sem gravar no arquivo.

### 2.3 OAuth com cliente pré-registrado

- Aceitar `client_id`/`client_secret` pré-registrados via variáveis de ambiente
  (`MCP_CLEANER_OAUTH_CLIENT_ID` e `MCP_CLEANER_OAUTH_CLIENT_SECRET`), fora do
  argv e do JSON de config. `client_id` é obrigatório; `client_secret` é
  opcional (cliente público).
- Com as variáveis presentes, elas vencem qualquer cliente DCR salvo no arquivo
  de tokens e pulam o registro dinâmico de cliente; sem elas, o DCR continua
  sendo o padrão. PKCE e refresh continuam.
- Se o servidor não anuncia escopos e `--oauth-scope` não foi informado, falha
  com erro claro antes de abrir o navegador.

Gate:

- no servidor mock de OAuth que exige cliente pré-registrado: sem as variáveis,
  o login falha com erro explícito pedindo a configuração; com as variáveis,
  login e refresh completam sem chamada de DCR;
- coberto por teste automatizado em `pnpm test`.

## Não-escopo

- Mudar o default do shaper: ícones continuam fora por padrão.
- Recalibrar por heurística fora do `expand_handle`; só miss real conta.
- Fluxos OAuth sem PKCE (implicit, device flow).
- Guardar segredo no repositório ou em backup de config.

## Gate da fase

Os três gates acima verdes, mais `pnpm typecheck`, `pnpm test` e
`pnpm test:determinism` verdes, e README atualizado (flag, Limites, OAuth).

## Métricas

- 2.1: integridade verde com e sem flag; números sem flag inalterados.
- 2.2: `expand_calls` do caminho na 2ª sessão = 0; política final determinística.
- 2.3: login + refresh com cliente pré-registrado passa; DCR continua passando.

## Riscos

- Recalibrar com um único pedido pontual pode desfazer uma poda valiosa; o aviso
  de omissão já custa parte do ganho.
- `--keep-icons` precisa chegar igual aos quatro comandos; um caminho esquecido
  cria comportamento divergente entre config gerada e sidecar manual.
- `client_secret` em variável de ambiente não vai para o JSON de config, então o
  app precisa herdar a variável; README precisa dizer isso.
- O mock cobre o fluxo, não servidores reais com clientes pré-registrados.

## Decisões abertas

Resolvidas no fechamento:

- Nomes fixados pelas regras 23/24: `MCP_CLEANER_OAUTH_CLIENT_ID` e
  `MCP_CLEANER_OAUTH_CLIENT_SECRET`, lidos só do ambiente do app; o segredo
  nunca entra em argv, JSON de config nem no arquivo de tokens.
- `install`/`new`/`wrap` não gravam nada novo no bloco gerado além do comando
  que já existia (`--oauth`/`--oauth-scope`): o cliente pré-registrado fica no
  ambiente do app, que precisa herdar as variáveis (incluindo o `client_secret`).
- `--oauth-scope` sobrescreve escopo anunciado; sem escopo anunciado e sem a
  flag, o login falha antes de abrir o navegador.
