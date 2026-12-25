# Glossário — mcp-cleaner

Sidecar MCP que reduz o contexto carregado pelo agente sem tirar valores que ele
usa. Este arquivo fixa o vocabulário do produto; não é spec nem registro de
decisões.

## Planejamento

**Fase**:
Estágio entregável do produto, com objetivo, escopo e gate próprios. A numeração
de fase é independente da numeração de milestones.
_Avoid_: milestone, etapa, sprint

**Milestone**:
Marco técnico da ordem de construção (M0–M4), registrado no `AGENTS.md`.
_Avoid_: fase

**Gate**:
Condição objetiva que fecha uma fase ou milestone: um comando, um critério
numérico e, quando couber, integridade e determinismo verdes.
_Avoid_: critério de aceite, definição de pronto, checkpoint

## Fluxo e transformação

**Catálogo**:
O resultado de `tools/list`: as definições das ferramentas (nome, descrição,
parâmetros, ícones) que o host entrega ao agente antes da primeira chamada.
_Avoid_: manual, lista de ferramentas

**Payload**:
O texto de um `CallToolResult` que parseia como JSON, sobre o qual a poda e a
linhagem operam.
_Avoid_: resposta, retorno

**Política**:
O que o sidecar pode podar, o que preserva e quais View Tools existem para um
servidor. É versionada junto com o repositório.
_Avoid_: configuração, regras

**Poda**:
Remoção determinística de caminhos JSON do catálogo ou do payload, guiada pela
política.
_Avoid_: corte, limpeza, trimming, filtro

**Poda aprendida**:
Poda que só passa a valer após 2 sessões limpas sem uso do caminho; um miss de
handle bloqueia o caminho para sempre.
_Avoid_: poda automática, heurística

**Keep**:
Caminho que a política preserva explicitamente, por assert, uso comprovado ou
revisão manual; o aprendizado nunca remove uma entrada daqui.
_Avoid_: allowlist, whitelist, exceção

**Passthrough**:
Modo do sidecar que observa e aprende sem alterar nenhum byte do que trafega.
_Avoid_: shadow, modo observador

**Shaper**:
Modo do sidecar que aplica a política: poda, aviso de omissão, handles e View
Tools.
_Avoid_: cleaner, otimizador

**Handle**:
Referência opaca, derivada do conteúdo, a um payload original guardado só em
memória (TTL de 5 min, teto de 64 MB); expirado ou perdido no restart vira erro
explícito.
_Avoid_: id, cache, snapshot

**`expand_handle`**:
Ferramenta nativa do shaper que devolve qualquer JSONPath de um handle.
_Avoid_: expand, restore, unfilter

**Aviso de omissão**:
Linha anexada a todo resultado podado com o handle, os 3 caminhos que mais
custaram bytes e a contagem dos demais.
_Avoid_: banner, warning, nota de corte

**Telemetria anônima**:
Agregados de uso enviados só com consentimento explícito, sem payload,
argumento, nome de servidor/tool/path, IP ou hash de valor.
_Avoid_: analytics, tracking, métricas de uso

**Token de ingestão**:
Token write-only gerado pelo coletor no registro (`CSPRNG` ≥ 32 bytes), guardado
localmente em `~/.mcp-cleaner/telemetry.json` (modo 600) e só como hash SHA-256
no servidor; nunca vai para argv, log ou payload; `telemetry off` apaga o token
local e o coletor pode revogar todos por admin/CLI.
_Avoid_: API key, sessão, cookie

**Coletor**:
Serviço separado que recebe e agrega a telemetria anônima por dia, sem rota
pública de leitura.
_Avoid_: backend, ingestor, pipeline

**Gain**:
Resumo local e offline (`mcp-cleaner gain`, `~/.mcp-cleaner/gain.json`) dos
ganhos estimados de uma instalação, por servidor; só contadores agregados de
sessões shaper, nunca payload nem argumento.
_Avoid_: dashboard, relatório, savings

**View Tool**:
Ferramenta composta, declarada em `policy.views` e exposta como `view_<nome>`,
que o sidecar executa fazendo fan-out paralelo contra o servidor e join em
memória, devolvendo um único resultado podado.
_Avoid_: auto-view, tool composta, macro tool

**Fan-out**:
Chamadas paralelas ao upstream que uma View Tool dispara a partir dos itens do
passo raiz, com teto duro por execução; falha de uma perna aborta a chamada
inteira.
_Avoid_: paralelismo, N+1

**Join**:
Combinação determinística do resultado do passo raiz com o resultado das pernas
da View Tool, 1:1 ou 1:N, preservando a ordem do raiz e dos itens; sem agregação,
filtro, ordenação ou N:M.
_Avoid_: merge, agregação

**Linhagem**:
Mapa, por trace, dos caminhos JSON cujos valores foram reutilizados como
argumentos em chamadas posteriores.
_Avoid_: rastreamento, auditoria, tracking

**Miss de handle**:
Chamada a `expand_handle` que pede um caminho que a política estava podando;
sinal de que a poda escondeu um valor que o agente usou.
_Avoid_: erro, falha, cache miss

**Trace**:
Conjunto de chamadas `tools/call` de uma sessão, correlacionadas por um mesmo
`trace_id`. No v1, uma conexão stdio é um trace.
_Avoid_: execução, run

## Métricas

**`tokens_snowball`**:
Custo acumulado de uma sessão de K passos: a cada passo, a soma do catálogo mais
todos os resultados já recebidos.
_Avoid_: tokens acumulados, custo total

**`tokens_total`**:
Soma dos tokens de todos os resultados de um cenário, sem repetir os anteriores
a cada passo.
_Avoid_: tokens de saída

**Integridade**:
O resultado de todos os `assert_paths_exist` de um cenário passarem, no payload
podado ou via handle.
_Avoid_: recall, fidelidade, acurácia

**K**:
Número de round-trips `tools/call` de um cenário.
_Avoid_: passos, steps

**Determinismo**:
Propriedade de dois runs idênticos (mesmas fixtures, cenário e política)
produzirem os mesmos `sha256` em relatório e spans.
_Avoid_: reprodutibilidade
