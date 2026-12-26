# Fase 4 — Telemetria

**Status:** em curso (código, testes e runbook prontos; deploy no Dokploy e smoke
TLS de produção pendentes — gate automatizado verde)
**Milestone:** — (fase independente; não bloqueia F1/F2 nem renumera F3)

## Objetivo

Medir uso real do `mcp-cleaner` (sessões, cortes, expansões, erros) com um
coletor próprio na VPS, **opt-in**, sem nunca receber payload, argumento ou
identificador de conteúdo — e sem atrasar o caminho crítico do MCP.

## Hipótese

Com agregados anônimos enviados só com consentimento, dá para acompanhar
adoção e economia reais sem expor dados do usuário, sem virar superfície de
ataque relevante e sem afetar tráfego, latência ou determinismo.

## Escopo

### Consentimento e cliente

- Primeiro `install`/`new` interativo pergunta
  `enviar telemetria anônima? [s/N]: ` com **não** como default (Enter = não),
  só quando não há escolha registrada.
- A escolha fica em `~/.mcp-cleaner/telemetry.json` (modo 600; diretório 700 se
  criado). Em não-TTY sem flag não pergunta, não grava e o default é desligado.
- Para script: `--telemetry` / `--no-telemetry` em `install`/`new` (conflito
  entre as duas é erro). Para mudar depois:
  `mcp-cleaner telemetry on|off|status`.
- `telemetry off` desliga imediatamente e apaga o token local; `status` mostra
  ligada/desligada e se há token local, nunca imprime o segredo. Com telemetria
  desligada, o sidecar não abre conexão nenhuma para o coletor.
- Depois do sim, o cliente registra a instalação uma vez em
  `POST /v1/register`, guarda o token write-only (600) e reutiliza.

### Dados que saem (whitelist estrita)

Os contadores locais reutilizam o tracker do `gain`; o envio continua opt-in.
Só agregados anônimos por lote de sessão, schema v1 fechado:

```json
{
  "schema": 1,
  "version": "0.6.0",
  "mode": "shaper",
  "sessions": 1,
  "calls": 4,
  "tokens_saved": 195407,
  "pruned_bytes": 167341,
  "pruned_fields": 291,
  "expand_calls": 0,
  "errors": 0
}
```

Limites estritos (inteiros seguros, sem campo desconhecido): `sessions` 1–1000;
`calls`, `pruned_fields`, `expand_calls` e `errors` 0–1.000.000.000;
`tokens_saved` e `pruned_bytes` 0–1.000.000.000.000; `version` semver até 32
chars; `mode` `shaper` ou `passthrough`. `errors` conta erros JSON-RPC reais
(resposta `error` do upstream, falhas internas do sidecar) e resultados de
`tools/call` com `isError: true`.

**Proibido** no payload, em qualquer campo ou log: payload, argumento, valor,
nome de servidor, nome de tool, JSONPath, repo, usuário, e-mail, IP persistido,
User-Agent — e **hash de valor** (hash de valor curto é reversível).

### Coletor

- Serviço separado no repositório (`src/collector/` + `collector/`), sem UI,
  mínimo: Node 26 + `node:http` + `node:sqlite`, atrás do proxy do Dokploy com
  TLS na VPS, só 443 exposto, non-root em Docker, sem log de IP nem de corpo.
- Superfície: só `POST /v1/register`, `POST /v1/events` e `GET /healthz`
  (mínimo 200 `ok\n`, sem detalhe interno); outros métodos/rotas → 405/404.
  Sem CORS, sem leitura pública, sem dashboard.
- Auth: token de ingestão por instalação, CSPRNG (`randomBytes(32)` →
  base64url 43 chars), **write-only**, guardado só como SHA-256 hex no
  servidor; nunca em argv, nunca em log. Revogação/rotação: `telemetry off`
  local apaga o token; admin CLI `revoke-all` invalida todos, e um cliente com
  token revogado recebe 401, apaga o token local e re-registra uma vez.
- Registro anônimo com rate-limit por IP em memória (IP nunca persistido), teto
  global de registros e devolução do token uma única vez; corpo não vazio → 400.
- Ingestão: `Authorization: Bearer <token>` obrigatório (401 genérico),
  `Content-Type: application/json` obrigatório (415), corpo ≤ 8 KB (413), JSON
  estrito (400), rate-limit por token e por IP em memória (429); erro sempre
  genérico (não vaza existência de token). Token válido → 204 e agregado do dia
  incrementado.
- Retenção: agregados por dia UTC, sem IP, sem User-Agent, sem install id nos
  eventos; **90 dias** e apaga; limpeza no startup e na ingestão. Consulta só
  local/admin (`node src/collector/admin.ts stats`), nunca rota pública.
- Logs: sem `Authorization`, sem body, sem IP; o servidor não loga requisições.
  Arquivo SQLite modo 600 (diretório 700 se criado).

### Envio fora do caminho crítico

- Coleta em memória durante a sessão; um único lote é montado no encerramento e
  enviado em background best-effort com timeout curto (default 300 ms).
- Registro + envio (e um eventual re-registro em 401) compartilham uma única
  deadline curta; falha, lentidão ou queda do coletor descarta o lote e nunca
  atrasa nem altera a resposta do MCP ou o exit code.
- Shaping continua CPU puro, sem rede no caminho crítico.
- `lab`, replay e `--mode=passthrough` do lab nunca enviam telemetria mesmo com
  consentimento ligado: `lab run` passa `--no-telemetry` e `--no-learn` ao
  sidecar; o sidecar também desliga com `--no-learn`.

### Deploy (Dokploy MCP)

- Provisionar pelo **MCP do Dokploy**: aplicação/compose separada, build do
  serviço do coletor, variáveis sensíveis só no ambiente do Dokploy (nada em
  repo), domínio `telemetria.memremodelacoes.pt` com TLS (Let's Encrypt/
  Traefik), só 443 exposto, volume persistente do SQLite, healthcheck.
- Runbook de deploy e smoke test de produção documentados abaixo; nenhuma
  credencial do Dokploy no repositório. **Deploy real ainda não executado.**

## Não-escopo

- Qualquer UI, dashboard ou endpoint público de leitura.
- Payload, linhagem, nomes de tool/path, valores ou hashes de valores.
- Aprendizado remoto de política: `learn` continua local.
- Fila persistente com retry longo; telemetria perdida não é reenviada.
- Telemetria de `lab`/replay ou de outros backends (OTLP remoto, GA, Sentry).
- Contas, e-mail ou login de usuário final.

## Gate verificável

Testes automatizados (`pnpm test`, `pnpm typecheck`, `pnpm test:determinism`
verdes) cobrindo:

- coletor: registro devolve token uma vez e só existe hash no SQLite; acima do
  teto/rate-limit → 429; evento sem token → 401; corpo > 8 KB → 413; campo
  desconhecido ou fora da whitelist → 400; token válido → 204 e agregado do dia
  incrementado; rate-limit excedido → 429;
- cliente: telemetria desligada (default ou após `telemetry off`) → 0
  requisições ao coletor mock; ligada → 1 lote ao fim da sessão com chaves
  estritamente na whitelist; coletor inacessível ou pendurado → resultado do
  cenário byte-idêntico ao baseline (`sha256` de `report.json` e `spans.jsonl`)
  e sidecar sai `0` sem esperar o coletor; `lab`/replay → 0 requisições mesmo
  com telemetria ligada;
- consentimento: prompt com default "não", `--no-telemetry`/`telemetry off`
  grava opt-out e apaga token; arquivos locais modo 600;
- logs e banco: nenhum log contém `Authorization`, body ou IP; nenhuma linha de
  evento contém install id, IP ou User-Agent;
- smoke no domínio de produção (via Dokploy): HTTPS com certificado válido,
  HTTP recusado/redirecionado, sem token → 401, `GET` → 405, corpo grande → 413,
  porta do banco não exposta. **Pendente de deploy.**

## Métricas

- opt-in: instalações que aceitam vs. recusam;
- eventos/dia, instalações ativas, distribuição por versão e modo;
- bytes podados e `expand_calls` por sessão;
- taxa de erro do sidecar;
- rejeições do coletor (401/400/429) como sinal de abuso;
- overhead no caminho crítico: zero por construção, verificado no gate.

## Riscos

- `/v1/register` aberto permite criar tokens falsos e encher o SQLite; o teto e
  o rate-limit reduzem, não eliminam DoS — o pior caso é perda de agregados.
- Token local (600) pode ser lido por quem já tem a máquina; write-only limita o
  dano a lixo agregado.
- Se o proxy do Dokploy logar IP ou path com token, a promessa cai: isso é
  requisito de configuração verificado no smoke.
- Agregados pequenos + horário de envio podem ser correlacionáveis; mitigado
  por não guardar IP/UA/install id nem aplicar identificador estável no evento.
- Coletor fora do ar ou rede lenta perde lote por design; não há retry longo.
- Campo novo no schema é risco de vazamento: qualquer mudança passa pela
  whitelist e pelos testes do gate.
- "Extremamente seguro" não é absoluto: comprometimento da VPS expõe só
  agregados e hashes de token; secrets ficam no Dokploy, não em repo.
- O sidecar aguarda no máximo a deadline curta do flush antes de sair; em
  compensação, uma sessão com telemetria ligada pode levar até ~300 ms a mais
  para encerrar com coletor pendurado, nunca no meio de uma resposta MCP.

## Decisões abertas (resolvidas)

- **Domínio/Dokploy/volume:** endpoint padrão
  `https://telemetria.memremodelacoes.pt` (troca por `MCP_CLEANER_TELEMETRY_URL`);
  projeto Dokploy sugerido `mcp-cleaner`, ambiente `production`, serviço
  `collector` (compose em `collector/docker-compose.yml`, Dockerfile em
  `collector/Dockerfile`), volume nomeado `collector-data` montado em `/data`,
  porta interna 3000 exposta só ao proxy (sem `ports:`), TLS/443 no Domínio do
  Dokploy. Nada disso é provisionado pelo repositório.
- **Schema v1 e limites:** o JSON acima, chaves fechadas, inteiros seguros com
  os limites listados; validação estrita no coletor (`src/telemetry/schema.ts`).
- **Números de rate-limit/teto/timeout:** registro 5/h por IP; teto global
  10.000 tokens; ingestão 60/min por token e 120/min por IP; corpo ≤ 8192 B;
  retenção 90 dias UTC; flush do cliente com deadline 300 ms (todas
  configuráveis por env no coletor e `MCP_CLEANER_TELEMETRY_TIMEOUT_MS` no
  cliente; janelas/limites injetáveis nos testes).
- **`GET /healthz`:** público, mínimo `200 ok\n`, sem detalhe interno; usado pelo
  `HEALTHCHECK` do Docker (`collector/healthcheck.mjs`) e pelo healthcheck do
  Dokploy (path `/healthz`, porta 3000). Outros métodos em `/healthz` → 405.
- **Rotação/revogação:** sem rota pública; `telemetry off` apaga o token local;
  admin local `node src/collector/admin.ts stats` e `revoke-all` (SQLite só
  guarda hash, então não há como revogar um token individual sem o valor); após
  revogação o cliente re-registra uma vez no próximo flush (401 → limpa token →
  registra → reenvia).
- **Arquivo local do token:** `~/.mcp-cleaner/telemetry.json` schema
  `{ version: 1, enabled: boolean, token?: string }`, modo 600; ausente ou
  inválido = desligado; `off` grava `enabled: false` sem `token`.

## Implementação

- `src/telemetry/schema.ts`: schema v1, chaves e limites compartilhados entre
  cliente e coletor; validação estrita.
- `src/telemetry/client.ts`: consentimento (`askTelemetryConsent`, default
  não), leitura/escrita atômica de `telemetry.json` (600/700), `on|off|status`,
  URL/timeout por env, registro uma vez, flush best-effort com deadline única e
  re-registro único em 401.
- `src/sidecar/proxy.ts` + `src/commands.ts` + `src/cli.ts` + `src/bin.ts`:
  flags `--telemetry`/`--no-telemetry` em `install`/`new`, prompt só no primeiro
  uso interativo, comando `telemetry on|off|status`, flag interna `--no-telemetry`
  no sidecar; tracker em memória; lote montado no `finish` (sem rede no meio de
  uma resposta); `lab run` passa `--no-learn --no-telemetry`.
- `src/collector/collector.ts`: servidor `node:http` + `node:sqlite` com opções
  injetáveis (DB temp, relógio, limites); rotas e validação estrita; rate-limit
  em memória (IP só em memória); agregados diários UTC; retenção; modo 600.
- `src/collector/main.ts`: entrada de produção lendo env; shutdown limpo por
  SIGTERM/SIGINT; startup sem log de requisição.
- `src/collector/admin.ts`: `stats` e `revoke-all` locais no SQLite.
- `collector/Dockerfile` (multi-stage Node 26 alpine, non-root, HEALTHCHECK,
  volume `/data`), `collector/docker-compose.yml` (sem segredos, sem porta
  pública, `cap_drop: ALL`, `no-new-privileges`), `collector/healthcheck.mjs`,
  `.dockerignore`.

### Variáveis de ambiente

| Onde | Variável | Default |
|---|---|---|
| cliente | `MCP_CLEANER_TELEMETRY_URL` | `https://telemetria.memremodelacoes.pt` |
| cliente | `MCP_CLEANER_TELEMETRY_TIMEOUT_MS` | `300` |
| coletor | `COLLECTOR_HOST` | `0.0.0.0` |
| coletor | `COLLECTOR_PORT` | `3000` |
| coletor | `COLLECTOR_DB_PATH` | `./data/collector.sqlite` (`/data/collector.sqlite` no Docker) |
| coletor | `COLLECTOR_MAX_TOKENS` | `10000` |
| coletor | `COLLECTOR_RETENTION_DAYS` | `90` |
| coletor | `COLLECTOR_MAX_BODY_BYTES` | `8192` |
| coletor | `COLLECTOR_REGISTER_LIMIT` / `COLLECTOR_REGISTER_WINDOW_MS` | `5` / `3600000` |
| coletor | `COLLECTOR_EVENT_LIMIT_TOKEN` / `COLLECTOR_EVENT_LIMIT_IP` / `COLLECTOR_EVENT_WINDOW_MS` | `60` / `120` / `60000` |

## Runbook de deploy (Dokploy) — pendente de execução

1. Criar no Dokploy o projeto `mcp-cleaner` / ambiente `production` e um app do
   tipo Compose chamado `collector` apontando para este repositório, com
   `collector/docker-compose.yml` e `collector/Dockerfile` (contexto: raiz do
   repo). Nenhuma credencial/segredo vai para o repositório.
2. Garantir o volume persistente nomeado `collector-data` em `/data` (o
   Dockerfile já cria `/data` com dono `collector`; em bind mount, ajustar o
   dono para o usuário `collector` do container) e nenhuma porta publicada no
   host (`expose: 3000` apenas; o proxy fala com a porta 3000 na rede interna).
3. Configurar o domínio `telemetria.memremodelacoes.pt` no Dokploy apontando
   para o serviço `collector` na porta interna `3000`, com TLS (Let's Encrypt/
   Traefik) e redirecionamento/recusa de HTTP; só 443 público.
4. Healthcheck: path `/healthz`, porta `3000` (o container também tem
   `HEALTHCHECK` via `collector/healthcheck.mjs`). Opcionalmente ajustar as
   variáveis `COLLECTOR_*` no ambiente do Dokploy.
5. Conferir que o proxy não loga IP, `Authorization`, body nem path com token
   (token vai em header, nunca em query string). Desligar/redigir access logs
   sensíveis no Dokploy/Traefik antes do smoke.
6. Operação admin (sem rota pública): `docker compose exec collector node
   src/collector/admin.ts stats` (agregados/registros) e `... revoke-all`
   (revoga todos os tokens; clientes re-registram no próximo flush).

## Smoke de produção — pendente (executar após o deploy)

Com `DOMAIN=https://telemetria.memremodelacoes.pt` (sem imprimir tokens em
logs/arquivos):

```bash
# 1) HTTPS válido e healthz mínimo (espera 200 e corpo "ok")
curl -sS -o /dev/null -w '%{http_code}\n' "$DOMAIN/healthz"
curl -sS "$DOMAIN/healthz"

# 2) HTTP recusado/redirecionado (não pode servir 200 direto)
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://telemetria.memremodelacoes.pt/healthz

# 3) certificado válido
openssl s_client -connect telemetria.memremodelacoes.pt:443 -servername telemetria.memremodelacoes.pt </dev/null 2>/dev/null | openssl x509 -noout -issuer -dates

# 4) sem token → 401; método errado → 405
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$DOMAIN/v1/events" -H 'Content-Type: application/json' -d '{}'
curl -sS -o /dev/null -w '%{http_code}\n' "$DOMAIN/v1/events"

# 5) corpo > 8 KB → 413 (e registrar/ingerir um lote mínimo válido → 201/204)
TOKEN=$(curl -sS -X POST "$DOMAIN/v1/register" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).token))')
node -e 'process.stdout.write("{\"schema\":1,\"version\":\"0.6.0\",\"mode\":\"shaper\",\"sessions\":1,\"calls\":0,\"tokens_saved\":0,\"pruned_bytes\":0,\"pruned_fields\":0,\"expand_calls\":0,\"errors\":0}" + " ".repeat(9000))' \
  | curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$DOMAIN/v1/events" -H 'Content-Type: application/json' -H "Authorization: Bearer $TOKEN" --data-binary @-
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$DOMAIN/v1/events" -H 'Content-Type: application/json' -H "Authorization: Bearer $TOKEN" \
  -d '{"schema":1,"version":"0.6.0","mode":"shaper","sessions":1,"calls":0,"tokens_saved":0,"pruned_bytes":0,"pruned_fields":0,"expand_calls":0,"errors":0}'

# 6) banco/porta interna não exposta publicamente (deve falhar/conectar só no container)
curl -sS --max-time 2 http://telemetria.memremodelacoes.pt:3000/healthz || true
```

Registrar no doc do deploy: data, domínio, volume, resultado dos status codes
(`200`, redirect/recusa, `401`, `405`, `413`, `204`) e confirmação de que os
logs do proxy/coletor não têm IP/Authorization/body. O smoke gera um token
válido; pode ser revogado depois com `admin.ts revoke-all` se necessário.

## Resultado do gate automatizado

- `pnpm typecheck`: verde.
- `pnpm test`: **163 testes** verdes, incluindo:
  - `src/collector/collector.test.ts` (8): registro 201 com token CSPRNG e só
    hash SHA-256 no SQLite (token puro ausente do arquivo), DB modo 600,
    colunas estritas sem IP/UA/install id, sem logs; teto global e rate-limit
    de registro → 429 genérico; eventos sem token/token errado → 401 idêntico,
    Content-Type errado → 415, corpo > 8 KB → 413, campos desconhecidos/tipos/
    limites → 400, válido → 204 e agregado diário UTC somado; rate-limit por
    token e por IP → 429; rotas/métodos 200/405/404 sem CORS; retenção por
    dias UTC; `revoke-all` invalida token e `stats` só expõe agregados.
  - `src/telemetry/client.test.ts` (11): consentimento default não/Enter,
    arquivos 600/700, prompt interativo via TTY simulado (`install` e `new`)
    pergunta uma vez e não repete com escolha gravada; flags
    `--telemetry`/`--no-telemetry`/conflito; `telemetry on|off|status` sem
    imprimir token e `off` apagando o token; token revogado (401) re-registra
    uma vez e guarda o novo token; desligada (default e após `off`) → 0
    requisições; ligada → 1 registro único em duas sessões e lote com
    chaves estritamente na whitelist (`calls=4`, `tokens_saved=195407`,
    `pruned_bytes=167341`, `pruned_fields=291`, `errors=0`) sem
    server/tool/path/valor/token; contagem real de erros JSON-RPC e `isError`;
    `lab`/replay/`--no-telemetry` → 0 requisições; coletor pendurado ou
    inacessível → `report.json`/`spans.jsonl` sha256 idênticos ao baseline
    (lab) e stdout byte-idêntico no sidecar bruto, exit `0` em < 2–3 s com
    timeout de 150 ms.
- `pnpm test:determinism`: 4 testes verdes.
- `pnpm build`: verde (`dist/mcp-cleaner.js`); smoke local de
  `node src/collector/main.ts` (`/healthz` 200 `ok`, register 201, admin stats,
  DB 600) e do CLI buildado (`--help`, `telemetry status`) OK.
- `pnpm test` completo sem regressão em Views/Gain/lab/policy (163/163).

## Pendências (para fechar a fase)

- Provisionar no Dokploy o serviço/volume/domínio/TLS e executar o smoke de
  produção acima (incluindo verificação de logs do proxy sem IP/token/body).
- Só depois disso mudar o status da fase para `concluído` e atualizar
  `README.md`, `AGENTS.md` e `dump/docs/plano-de-desenvolvimento.md`.
