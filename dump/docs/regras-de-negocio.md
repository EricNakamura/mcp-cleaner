# Regras de negócio — registro

As 30 perguntas sobre regras de negócio do produto, em 6 blocos de 5. Cada
resposta aceita vira regra registrada aqui e é propagada para o documento
pertinente (doc de fase, `AGENTS.md`, `GLOSSARY.md`). Enquanto não respondida, a
recomendação é só proposta, não regra.

Regra aceita que o código atual ainda não cumpre fica com **⚠️ impacto**.

## Princípio transversal — instalar e esquecer

**Regra:** o produto não tem UI (nem web, nem TUI, nem painel). A configuração é
feita uma vez pelos comandos existentes (`install`, `new`, `wrap`) e o resto roda
sem intervenção: shaper no default, aprendizado ligado, defaults seguros. Flags
existem só para exceções pontuais (ex.: `--keep-icons` para host gráfico).
Nenhuma fase pode exigir passo manual recorrente nem interface própria.

**Resposta:** confirmada — "instalar e esquecer".

## Bloco 1 — Contrato central (fechado)

### 1. Poda automática ou com aprovação humana

**Pergunta:** um caminho nunca usado em 2 sessões limpas pode ser podado
automaticamente, desde que recuperável via handle, ou toda poda aprendida precisa
de aprovação humana?

**Recomendação:** poda automática após 2 sessões limpas, sem aprovação manual;
`keep` e asserts sempre preservados; miss bloqueia.

**Resposta:** aceita — poda automática após 2 sessões limpas, sem aprovação
manual; `keep` e asserts sempre preservados; miss bloqueia.

### 2. Um miss bloqueia a poda para sempre?

**Pergunta:** quando `expand_handle` pede um caminho que a política podou, 1 miss
já bloqueia permanentemente a poda daquele `(tool, path)` e o move para `keep`,
sem expirar nem exigir N misses?

**Recomendação:** sim, 1 miss bloqueia para sempre aquele `(tool, path)`.

**Resposta:** aceita — 1 miss já basta e bloqueia a poda daquele `(tool, path)`
para sempre, sem decaimento; o caminho vai para `keep`.

### 3. O que pode ser gravado em disco

**Pergunta:** o sidecar nunca persiste payload nem argumentos — só caminhos
normalizados, contadores, tamanhos, hashes e metadados; handles só em memória;
payload completo só no lab em `traces/` (gitignored), nunca em
`~/.mcp-cleaner`?

**Recomendação:** sim, nenhum valor de payload ou argumento vai para disco pelo
sidecar.

**Resposta:** aceita — o sidecar nunca grava payload nem argumento em disco; só
caminhos, contadores, tamanhos, hashes e metadados. Handles só em memória;
payload completo só no lab, em `traces/` (gitignored).

### 4. Falha do sidecar é fail-open?

**Pergunta:** com política ilegível/corrompida ou shaping falhando, o sidecar
ignora a política e deixa o tráfego passar intacto com aviso no stderr
(fail-open), mantendo erro JSON-RPC explícito para requisição sem resposta e para
erro do upstream?

**Recomendação:** sim, fail-open só para falha local; o resto vira erro
explícito.

**Resposta:** aceita — fail-open para falha local (política ilegível, erro de
shaping): tráfego passa intacto com aviso no stderr; requisição sem resposta e
erro do upstream viram erro JSON-RPC explícito.

### 5. Nome e colisão de View Tool

**Pergunta:** toda view exposta em `tools/list` usa o prefixo reservado `view_`,
e colisão com tool do upstream, `expand_handle` ou outra view é erro de política
explícito?

**Recomendação:** sim, prefixo `view_` e colisão = policy não carrega.

**Resposta:** aceita — View Tool é exposta como `view_<nome>`; colisão com tool
do upstream, `expand_handle` ou outra view é erro de política explícito (a policy
não carrega).

## Bloco 2 — Aprendizado e política (fechado)

### 6. `keep` manual é soberano

**Pergunta:** o `learn` do sidecar reconstrói `keep` a partir dos campos quentes
da sessão; uma entrada manual que não reaparece na sessão pode sumir. Fechamos
que `keep` existente é sempre preservado — o `learn` só acrescenta; remoção é só
manual?

**Recomendação:** sim, `keep` manual é soberano; o `learn` nunca remove entrada.

**Resposta:** aceita — `keep` existente é sempre preservado; o `learn` só
acrescenta; remoção é só manual.

### 7. Sessões concorrentes no mesmo servidor

**Pergunta:** duas sessões simultâneas do mesmo servidor gravam a mesma política
ao encerrar. Regra: merge/serialização na gravação (por `(tool, path)` ou lock)
para nenhuma sessão apagar a evidência da outra, em vez de last-write-wins?

**Recomendação:** sim, lock por arquivo + merge, sem last-write-wins.

**Resposta:** aceita — lock por arquivo + merge por `(tool, path)`; nenhuma
sessão apaga a evidência de outra.

### 8. `--policy` é somente leitura

**Pergunta:** política passada em `--policy` nunca é gravada pelo sidecar (serve
de base; aprendizado, se ligado, grava só na padrão
`~/.mcp-cleaner/<servidor>.json`)? Hoje o sidecar grava no arquivo passado se
`--no-learn` não vier.

**Recomendação:** sim, `--policy` é somente leitura; aprendizado só grava na
política padrão, e `--no-learn` desliga o aprendizado.

**Resposta:** aceita — `--policy` nunca é gravado; aprendizado, quando ligado,
grava só na política padrão; `--no-learn` desliga.

### 9. O que conta como "uso" de um campo

**Pergunta:** só conta como uso o valor do campo que reaparece como argumento
literal de uma chamada posterior da mesma sessão; menção em texto final não
conta; exceções (título, estado etc.) vivem em `keep`/asserts revisados à mão?

**Recomendação:** sim, uso = valor reaproveitado como argumento; o resto depende
de asserts e `keep` manual.

**Resposta:** aceita — uso é o valor que reaparece como argumento literal numa
chamada posterior da mesma sessão; menção em texto não conta; exceções via
`keep` e asserts revisados à mão.

### 10. Limite do que é moldado

**Pergunta:** só `content[].text` que parseia como JSON é moldado;
`structuredContent`, texto não-JSON, imagem/áudio e `initialize` passam byte a
byte, sem poda nem handle?

**Recomendação:** sim, só `content[].text` JSON; o resto passa intacto.

**Resposta:** aceita — só `content[].text` que parseia como JSON é moldado;
`structuredContent`, texto não-JSON, mídia e `initialize` passam byte a byte, sem
poda nem handle.

## Bloco 3 — Handles e aviso de omissão (fechado)

### 11. Aviso de omissão é obrigatório

**Pergunta:** toda resposta podada carrega o aviso de omissão (handle + caminhos
omitidos); não existe poda silenciosa nem flag para desligar o aviso?

**Recomendação:** sim, aviso sempre presente e sem opt-out; é o preço da poda
reversível.

**Resposta:** aceita — toda resposta podada carrega o aviso; não existe poda
silenciosa nem opt-out.

### 12. `expand_handle` no catálogo

**Pergunta:** no modo shaper `expand_handle` aparece em `tools/list` somente
quando a política tem regra de poda de payload ativa (fora `tools/list`) ou
View Tools declaradas; no passthrough não aparece e nunca é encaminhada ao
upstream?

**Recomendação:** sim, condicional no shaper (evita tool morta no catálogo
quando nada pode ser podado), nunca no passthrough, nunca encaminhada.

**Resposta:** aceita — `expand_handle` aparece no shaper apenas quando há poda
de payload ativa ou views, nunca no passthrough, e nunca é encaminhada ao
upstream.

### 13. Escopo do `expand_handle`

**Pergunta:** `expand_handle` devolve qualquer JSONPath do payload original
guardado — não só os caminhos citados no aviso; path inexistente ou handle
expirado vira erro explícito (`isError`), nunca dado parcial?

**Recomendação:** sim, qualquer path do payload original; erro explícito para o
resto.

**Resposta:** aceita — devolve qualquer JSONPath do payload original; path
inexistente, handle expirado ou inválido vira erro explícito, nunca dado parcial.

### 14. Aviso resumido

**Pergunta:** o aviso lista só os 3 caminhos que mais custaram bytes, mais a
contagem dos restantes (`+N more`), e nunca esconde que houve poda?

**Recomendação:** sim, top 3 por bytes + contagem; o handle recupera qualquer
caminho.

**Resposta:** aceita — top 3 caminhos por bytes + `+N more`; nunca esconde que
houve poda.

### 15. Retenção de handle

**Pergunta:** handle é só memória, com TTL de 5 min e teto de 64 MB fixos (sem
flag nova); expirar, restart ou eviction resulta em erro explícito?

**Recomendação:** sim, in-memory, TTL/teto fixos e erro explícito.

**Resposta:** aceita — só memória, TTL de 5 min e teto de 64 MB fixos, sem flag
nova; expirar, restart ou eviction vira erro explícito.

## Bloco 4 — Views e fan-out (fechado)

### 16. Falha parcial no fan-out

**Pergunta:** se uma perna do fan-out falhar, a chamada da View Tool falha
inteira com erro JSON-RPC explícito, sem resultado parcial silencioso?

**Recomendação:** sim, falha a chamada inteira; nunca resultado parcial.

**Resposta:** aceita — qualquer perna que falhe aborta a chamada inteira com
erro JSON-RPC explícito; nunca resultado parcial.

### 17. Cardinalidade de join

**Pergunta:** nesta fase só vale join 1:1 e 1:N a partir do passo raiz;
agregação, filtro, ordenação e N:M ficam fora?

**Recomendação:** sim, só 1:1 e 1:N a partir do raiz.

**Resposta:** aceita — só join 1:1 ou 1:N a partir do passo raiz; agregação,
filtro, ordenação e N:M ficam fora.

### 18. Teto de fan-out

**Pergunta:** cada view tem teto duro de fan-out (padrão 20 chamadas por
execução, ajustável na policy); estourar o teto é erro explícito, nunca cortar
itens em silêncio?

**Recomendação:** sim, teto duro com padrão 20 e erro explícito.

**Resposta:** aceita — teto duro padrão 20 chamadas por execução, ajustável na
policy; estouro é erro explícito.

### 19. View só no modo shaper

**Pergunta:** View Tool só existe e executa no modo shaper; no passthrough não
aparece em `tools/list` e não há fan-out — o passthrough só observa?

**Recomendação:** sim, view só no shaper.

**Resposta:** aceita — View Tool só existe e executa no modo shaper; passthrough
não expõe nem executa view.

### 20. View só chama tools de leitura

**Pergunta:** uma view só pode referenciar tools com
`annotations.readOnlyHint === true` no catálogo upstream; tool sem a anotação ou
com hint falso é erro de política explícito?

**Recomendação:** sim, só tools anotadas como leitura entram em view.

**Resposta:** aceita — só tools com `annotations.readOnlyHint === true` entram
em view; tool sem a anotação ou com hint falso é erro de política.

## Bloco 5 — Lacunas de produto (fechado)

### 21. Escopo do `--keep-icons`

**Pergunta:** `--keep-icons` afeta só a poda de `$..icons` do catálogo
(`tools/list`); não muda poda de payload nem outras regras de catálogo (ex.:
`$.._links` continua podado)?

**Recomendação:** sim, só ícones do `tools/list`; o resto fica igual.

**Resposta:** aceita — `--keep-icons` afeta só `$..icons` do `tools/list`;
payload e `$.._links` ficam inalterados.

### 22. Recalibração é do path exato

**Pergunta:** um miss em `$[*].body` promove exatamente aquele `(tool, path)`
pedido, sem propagar para pai, filho, irmão ou virar regra por nome de campo?

**Recomendação:** sim, só o `(tool, path)` exato do pedido.

**Resposta:** aceita — recalibra exatamente o `(tool, path)` pedido; sem
propagar para pai, filho ou irmão.

### 23. OAuth: cliente pré-registrado vence

**Pergunta:** `MCP_CLEANER_OAUTH_CLIENT_ID` (+ `MCP_CLEANER_OAUTH_CLIENT_SECRET`
opcional, para cliente público) vence qualquer cliente registrado dinamicamente
salvo no arquivo de tokens e desliga o DCR; sem as variáveis, o DCR continua
padrão?

**Recomendação:** sim, `client_id` obrigatório, `client_secret` opcional, e
variáveis vencem DCR armazenado.

**Resposta:** aceita — `client_id` obrigatório, `client_secret` opcional; as
variáveis vencem cliente DCR salvo e desligam o DCR; sem elas, DCR segue padrão.

### 24. OAuth: escopo ausente é erro explícito

**Pergunta:** se o servidor não anuncia escopos e `--oauth-scope` não foi
informado, o sidecar falha com erro claro antes de abrir o navegador, em vez de
tentar login com escopo vazio?

**Recomendação:** sim, erro explícito antes de abrir o navegador.

**Resposta:** aceita — sem escopo anunciado e sem `--oauth-scope`, erro explícito
antes de abrir o navegador.

### 25. Recalibração só em payload

**Pergunta:** recalibração por miss vale só para caminhos de payload de
`tools/call`; regras estáticas de `tools/list` (`icons`, `_links`) nunca são
promovidas por miss — só saem por `--keep-icons` ou edição manual?

**Recomendação:** sim, só payload; `tools/list` só por flag ou edição manual.

**Resposta:** aceita — recalibração só para paths de payload de `tools/call`;
regras de `tools/list` só saem por `--keep-icons` ou edição manual.

## Bloco 6 — Distribuição, instalação e sucesso (fechado)

### 26. Sem UI: instalar e esquecer

**Pergunta:** nenhuma fase cria UI (web, TUI ou painel); a configuração é feita
uma vez por `install`/`new`/`wrap` e o resto roda sem intervenção, com flags só
para exceções?

**Recomendação:** sim, zero UI e zero passo manual recorrente.

**Resposta:** aceita — zero UI e zero passo manual recorrente (ver princípio
transversal).

### 27. Modo padrão gerado na configuração

**Pergunta:** `install` e `new` sempre geram `sidecar --mode=shaper` com
aprendizado ligado; passthrough nunca é default de configuração (só lab ou
diagnóstico manual)?

**Recomendação:** sim, shaper + aprendizado por padrão; passthrough só manual.

**Resposta:** aceita — `install` e `new` geram `--mode=shaper` com aprendizado
ligado; passthrough só manual/lab.

### 28. Identidade da política

**Pergunta:** a política padrão é por usuário e por
`serverInfo.name` do upstream (`~/.mcp-cleaner/<servidor>.json`), não por
projeto/repo; dois servidores com o mesmo nome compartilham política, e caso
especial se resolve com `--policy`?

**Recomendação:** sim, por usuário + `serverInfo.name`; `--policy` para
exceções.

**Resposta:** aceita — por usuário + `serverInfo.name`; `--policy` (somente
leitura) para exceções.

### 29. Config nunca é alterada por acidente

**Pergunta:** `install`/`new` só gravam quando o comando é pedido (nunca em
runtime); `--dry-run` simula sem gravar; `.bak` é criado só na primeira alteração
e nunca sobrescrito; JSONC nunca é reescrito (só imprime o bloco)?

**Recomendação:** sim, essas quatro garantias de config.

**Resposta:** aceita — as quatro garantias de config.

### 30. Critério de sucesso global

**Pergunta:** a tese continua sendo o corte mínimo de 40% em `tokens_snowball`
no `github_pr_triage` sem perder valor usado no passo seguinte; nenhuma fase ou
recurso novo pode regredir os cenários existentes?

**Recomendação:** sim, 40% é o piso e regressão em cenário existente bloqueia.

**Resposta:** aceita — 40% é o piso e regressão em cenário existente bloqueia.
