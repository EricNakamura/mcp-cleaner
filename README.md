# mcp-cleaner

Deixa seu agente MCP mais barato sem tirar nada que ele use.

```
app (OpenCode, Claude, Cursor…)  ◀──▶  mcp-cleaner  ◀──▶  servidor MCP
                                              │
                                              └─ guarda o que cortou
```

Todo servidor MCP manda um "manual" para o agente (a lista de ferramentas, com
parâmetros e descrição) antes da primeira pergunta, e ele é recontado em toda
resposta. No servidor oficial do GitHub são **29.894 tokens**, ~80% de ícone em
PNG. Numa triagem de 4 passos viram **230.860 tokens** carregados. O
`mcp-cleaner` senta no meio do fio e tira o que o agente nunca usou, guardando o
que tirou para o caso de ele precisar. No teste do repositório: **35.049 tokens
(−85%)**, mesmas respostas.

## Como ler os exemplos desta página

Nada aqui usa seus dados reais nem abre conexão com seu servidor. Para copiar e
colar sem susto:

| Nos exemplos | O que significa |
|---|---|
| `mcp-cleaner`, `sidecar`, comandos e opções | **real** — é o CLI instalado |
| `meu-servidor`, `github`, `seu-remoto` | **fictício** — é só um apelido; troque pelo nome que você quiser |
| `https://exemplo.com/mcp`, `https://exemplo.com/sse` | **fictício** — troque pela URL do seu MCP |
| `sua-chave`, `seu-token-aqui`, `$MEU_TOKEN` | **fictício** — troque pelo segredo real, de preferência vindo de variável de ambiente |
| `/Users/seu-usuario/...`, `/caminho/do/opencode.json` | **fictício** — troque pelo caminho da sua máquina |
| Blocos marcados **"exemplo de saída"** | **ilustrativos** — nomes, caminhos e quantidade de servidores variam |
| `@modelcontextprotocol/server-everything` | **real** — servidor de exemplo público, não precisa de conta |

> **Regra de ouro:** tudo que estiver com cara de placeholder (`exemplo.com`,
> `sua-chave`, `seu-...`) você completa depois. Tokens e chaves reais nunca vão
> para README, print ou commit.

## Guia rápido: OpenCode (5 minutos)

Você precisa de Node 22 ou mais novo (`node -v`).

**1. Instale uma vez:**

```bash
npm install -g mcp-cleaner
```

> Se o pacote publicado no npm ainda estiver atrás deste repositório, instale a
> versão local: `pnpm build && npm install -g .` (veja "Publicar" no fim).

**2. Veja o que já existe.** Só lê a configuração, não grava nada:

```bash
mcp-cleaner install
```

Exemplo de saída (fictício):

```
Config: /Users/seu-usuario/.config/opencode/opencode.json

Servidores neste arquivo:
  meu-servidor     envolver: mcp-cleaner install meu-servidor
  outro-remoto     remoto (HTTP + OAuth) — envolver: mcp-cleaner install outro-remoto
  meu-outro        envolver: mcp-cleaner install meu-outro
  already-clean    já passa pelo mcp-cleaner ✓
```

**3. Envolva um servidor que já está na configuração.** Use o nome que apareceu
acima (aqui, `meu-servidor` é fictício):

```bash
mcp-cleaner install meu-servidor
```

Ele lê o comando que já está no seu `opencode.json`, coloca o `mcp-cleaner` na
frente e mantém o resto intacto (`environment`, `enabled`, `cwd`…). Exemplo
fictício de antes:

```json
"meu-servidor": {
  "type": "local",
  "command": ["/caminho/do/meu-mcp"],
  "environment": { "MINHA_CHAVE": "sua-chave" }
}
```

Exemplo fictício de depois (gerado pelo comando, não digite à mão):

```json
"meu-servidor": {
  "type": "local",
  "command": [
    "/caminho/do/node",
    "/caminho/global/mcp-cleaner/dist/mcp-cleaner.js",
    "sidecar", "--mode=shaper", "--",
    "/caminho/do/meu-mcp"
  ],
  "environment": { "MINHA_CHAVE": "sua-chave" }
}
```

Tudo depois do `--` é o seu servidor original. Na primeira alteração nesse
arquivo, ele guarda uma cópia em `opencode.json.bak` (só uma, na primeira vez).
Para desfazer, apague o prefixo até o `--` ou restaure a cópia.

Quer ver o resultado antes de gravar? `mcp-cleaner install meu-servidor --dry-run`.

**4. Reinicie o OpenCode.** A configuração de MCP só é lida ao abrir o app. As
ferramentas que você já usava continuam lá — só o contexto que vai para o modelo
diminui. Para conferir, rode `mcp-cleaner install` de novo: o servidor aparece
como `já passa pelo mcp-cleaner ✓`.

Depois de duas sessões, `ls ~/.mcp-cleaner/` mostra um arquivo com o nome do
servidor. Cada item em `prune` é um campo que ele parou de mandar. Apagar esse
arquivo é voltar ao zero de aprendizado.

## Guia por tarefa

### Ver o status da configuração

```bash
mcp-cleaner install
mcp-cleaner install --client opencode
mcp-cleaner install --config /caminho/do/opencode.json
```

Ele reconhece sozinho OpenCode, Claude Desktop e Cursor; `--client` força qual
deles usar e `--config` aponta um arquivo específico.

### Envolver um servidor que já existe

Vale para servidor local (stdio), remoto HTTP (Streamable HTTP) e remoto com
`"protocol": "legacy"` (SSE legado). O nome é o mesmo da configuração:

```bash
mcp-cleaner install meu-servidor
mcp-cleaner install outro-remoto
```

- **Local:** o comando original vira o upstream depois do `--`.
- **Remoto sem OAuth:** a URL e o protocolo saem da configuração; o
  `mcp-cleaner` vira uma entrada local que conversa com ela.
- **Remoto com OAuth:** ele guarda o escopo que já estava na configuração
  (`oauth.scope`) e faz o login na primeira conexão (veja "OAuth" abaixo).
- **Nada mudou?** O servidor já estava envolvido; o comando só avisa e não
  reescreve o arquivo.

Sempre dá para simular: `mcp-cleaner install meu-servidor --dry-run`.

### Adicionar um MCP remoto novo via API (`new`)

Se o servidor ainda não está na sua configuração, o `new` pergunta o que falta:

```bash
mcp-cleaner new
```

Exemplo de interação (fictício — você digita seus dados reais):

```
Nome do servidor (ex: github): meu-servidor
URL do MCP (https://...): https://exemplo.com/mcp
Autenticação: [1] OAuth (padrão)  [2] Token fixo  [3] Sem autenticação: 1
O servidor usa SSE legado? [s/N]: n
✓ "meu-servidor" configurado em /Users/seu-usuario/.config/opencode/opencode.json
Reinicie o app que usa essa configuração.
Na primeira conexão, o login OAuth abre no navegador.
```

- Enter na autenticação aceita **OAuth** como padrão.
- Se escolher **token fixo**, o valor fica fora do comando, em
  `environment.MCP_CLEANER_HEADERS`; não aparece no `command`.
- Se escolher **SSE legado**, a configuração recebe `--transport sse`.
- O nome pode ser qualquer apelido (`meu-servidor`, `n8n-casa`, `github`…).

Também funciona sem perguntas (útil para script). Em todos os exemplos abaixo,
`meu-servidor`, `https://exemplo.com/mcp` e `seu-token-aqui` são fictícios:

```bash
# OAuth (padrão quando você não passa token)
mcp-cleaner new meu-servidor --url https://exemplo.com/mcp --oauth

# OAuth com escopo fixo, quando o servidor não anuncia o escopo sozinho
mcp-cleaner new meu-servidor --url https://exemplo.com/mcp \
  --oauth --oauth-scope "read offline_access"

# Token fixo (vindo de uma variável sua, não escrito no histórico)
mcp-cleaner new meu-servidor --url https://exemplo.com/mcp --token "$MEU_TOKEN"

# Sem autenticação e com SSE legado
mcp-cleaner new meu-servidor --url https://exemplo.com/mcp --no-auth --transport sse

# Só simular o que seria gravado
mcp-cleaner new meu-servidor --url https://exemplo.com/mcp --oauth --dry-run
```

Aceita ainda `--header "Nome: valor"` e `--config`/`--client` como o `install`.
Para header que não é `Authorization`, use `--no-auth` (ou `install --url`) para
não disparar OAuth por engano.

### Adicionar um servidor local (stdio) novo

Passe o comando do servidor depois do `--`, igual você faria na configuração:

```bash
# Exemplo real: servidor de demonstração da MCP, não precisa de conta
mcp-cleaner install everything -- npx -y @modelcontextprotocol/server-everything

# Exemplo fictício: troque pelo pacote/comando do seu servidor
mcp-cleaner install meu-local -- npx -y @seu-pacote-mcp
```

O nome (`everything`, `meu-local`) é só o apelido na configuração. Se você já
tem o comando funcionando na config, prefira `mcp-cleaner install meu-local`
(envolvendo o existente, sem passar o comando de novo).

### Servidor remoto com token fixo ou header customizado

`--header` guarda os headers em `environment.MCP_CLEANER_HEADERS`, fora do
`command`. Valores entre `"..."` são fictícios; troque pelos seus:

```bash
mcp-cleaner install meu-remoto --url https://exemplo.com/mcp \
  --header "Authorization: Bearer seu-token-aqui"

mcp-cleaner install meu-remoto --url https://exemplo.com/mcp \
  --header "X-API-Key: sua-chave"

mcp-cleaner new meu-remoto --url https://exemplo.com/mcp \
  --no-auth --header "X-API-Key: sua-chave"
```

Também dá para usar `new ... --token` (mostrado acima), que monta o
`Authorization: Bearer ...` sozinho. Prefira variável de ambiente a digitar o
segredo direto no terminal:

```bash
mcp-cleaner new meu-remoto --url https://exemplo.com/mcp --token "$MEU_TOKEN"
```

### OAuth: login, tokens e quando refazer

- O login abre **uma janela do navegador** na primeira conexão de cada
  servidor. O lock em `~/.mcp-cleaner/oauth/` serializa login e renovação de
  token entre processos: com dois workspaces abertos ao mesmo tempo, um faz o
  login/refresh e o outro espera e reutiliza os tokens salvos.
- Se o navegador não abrir, a URL aparece no log do app (stderr), na linha
  `Abra esta URL no navegador`. Defina `MCP_CLEANER_NO_BROWSER=1` para **só**
  imprimir a URL, sem abrir navegador.
- Os tokens ficam em `~/.mcp-cleaner/oauth/<hash>.json` (arquivo privado, modo
  600), são reutilizados nas próximas sessões e renovados pelo refresh token.
  O refresh é feito antes de expirar (margem de 30 segundos) e de forma
  serializada entre processos; se a renovação falhar, o cliente tenta pelo 401
  e só então pede login de novo.
- Para **refazer o login**, apague o arquivo correspondente (ou toda a pasta
  `~/.mcp-cleaner/oauth/`) e reinicie o app.
- `--oauth-scope "escopo1 escopo2"` força o escopo quando o servidor não
  anuncia os escopos sozinho.
- O servidor precisa aceitar **registro dinâmico de cliente** (DCR) + PKCE. Se
  ele exigir um `client_id`/segredo pré-registrado, o login OAuth ainda não é
  coberto — nesse caso use token fixo com `--header`/`--token` ou aguarde esse
  suporte.

### Apontar outro app ou arquivo específico

O `mcp-cleaner` detecta OpenCode, Claude Desktop e Cursor automaticamente. Para
forçar ou apontar outro arquivo:

```bash
mcp-cleaner install meu-servidor --client cursor
mcp-cleaner install meu-servidor --config /caminho/do/opencode.json
mcp-cleaner new meu-servidor --url https://exemplo.com/mcp --oauth \
  --config /caminho/do/opencode.json
```

Se o arquivo tiver comentário ou vírgula sobrando (JSONC), o `mcp-cleaner` **não
reescreve** para não apagar seu trabalho: ele imprime o bloco pronto e você cola
no lugar certo.

Para gerar um bloco JSON e colar à mão (formato OpenCode, dentro de `"mcp"`):

```bash
mcp-cleaner wrap meu-local -- npx -y @seu-pacote-mcp
mcp-cleaner wrap meu-remoto --url https://exemplo.com/mcp
mcp-cleaner wrap meu-remoto --url https://exemplo.com/mcp --oauth
mcp-cleaner wrap meu-remoto --url https://exemplo.com/sse --transport sse
```

O `wrap` só imprime; não grava configuração nem cria backup.

### Chamar o sidecar direto (manual/debug)

Normalmente você **não precisa** disso: `install` e `new` já geram a entrada
com `sidecar --mode=shaper`. Mas, se quiser montar a configuração à mão:

```bash
# Servidor local (stdio): tudo depois de -- é o servidor original
mcp-cleaner sidecar --mode=shaper -- /caminho/do/meu-mcp --argumento

# Servidor remoto (Streamable HTTP)
mcp-cleaner sidecar --mode=shaper --url https://exemplo.com/mcp

# Servidor remoto SSE legado + OAuth
mcp-cleaner sidecar --mode=shaper --url https://exemplo.com/sse \
  --transport sse --oauth --oauth-scope "read offline_access"

# Headers fixos vão por variável de ambiente, não por argumento
MCP_CLEANER_HEADERS='{"Authorization":"Bearer seu-token-aqui"}' \
  mcp-cleaner sidecar --mode=shaper --url https://exemplo.com/mcp
```

`--mode=passthrough` só observa e grava aprendizado, sem cortar nada;
`--no-learn` desliga o aprendizado; `--policy /caminho/policy.json` usa uma
política específica em vez da padrão (`~/.mcp-cleaner/<servidor>.json`). Tudo
que estiver com `exemplo.com`, `seu-token-aqui` e `/caminho/...` acima é
fictício.

## Referência rápida do CLI

| Comando | Para quê |
|---|---|
| `mcp-cleaner install` | mostra a config detectada e o status de cada servidor |
| `mcp-cleaner install meu-servidor` | envolve um servidor que já existe na config |
| `mcp-cleaner install meu-servidor -- comando...` | adiciona/envolve um servidor local novo |
| `mcp-cleaner install meu-servidor --url https://…` | adiciona/envolve um servidor remoto novo |
| `mcp-cleaner new` | assistente guiado para adicionar um MCP remoto via API |
| `mcp-cleaner wrap meu-servidor …` | imprime o bloco JSON sem gravar |
| `mcp-cleaner sidecar …` | roda o proxy/shaper (gerado automaticamente na config) |
| `mcp-cleaner --version` | mostra a versão instalada |

Opções mais usadas:

| Opção | Onde | Efeito |
|---|---|---|
| `--url URL` | `install`, `new`, `wrap` | aponta para um MCP remoto HTTP |
| `--transport streamable\|sse` | `install`, `new`, `wrap`, `sidecar` | escolhe o transporte HTTP (padrão `streamable`) |
| `--oauth` | `install`, `new`, `wrap`, `sidecar` | ativa login OAuth no navegador |
| `--oauth-scope "a b"` | `install`, `new`, `wrap`, `sidecar` | fixa o escopo OAuth (implica `--oauth`) |
| `--token TOKEN` | `new` | usa token fixo (`Authorization: Bearer …`) em vez de OAuth |
| `--no-auth` | `new` | não usa OAuth nem token |
| `--header "Nome: valor"` | `install`, `new`, `wrap` | header fixo, repetível; guarda em `MCP_CLEANER_HEADERS` |
| `--config ARQUIVO` | `install`, `new` | grava/lê neste arquivo em vez de detectar |
| `--client opencode\|claude\|cursor` | `install`, `new` | força o formato do app |
| `--dry-run` | `install`, `new` | mostra o JSON resultante sem gravar |
| `--mode passthrough\|shaper` | `sidecar` | só observa ou poda (padrão gerado: `shaper`) |
| `--policy ARQUIVO` | `sidecar` | usa uma política específica |
| `--no-learn` | `sidecar` | não aprende/grava política nesta sessão |

## O que é real, o que é fictício, o que você completa depois

**Real e já funciona no repositório:**

- O CLI (`new`, `install`, `wrap`, `sidecar`) e o build em `dist/mcp-cleaner.js`.
- O servidor de exemplo público `@modelcontextprotocol/server-everything`, útil
  para testar sem conta.
- A prova offline da pasta `fixtures/`: são respostas **gravadas** do alvo real
  (`github-mcp-server`), reproduzidas por replay; não precisa de conta nem de
  rede para rodar `lab`.
- Os testes de OAuth usam um **servidor mock local** com valores fictícios
  (`oauth-access-1`, `test-code`, etc.). Nada disso sai da sua máquina nem é
  usado no seu servidor real.
- A política treinada em `policy/github.json`, commitada no repositório.

**Fictício (só exemplo desta página):**

- Nomes de servidor (`meu-servidor`, `github`, `meu-local`), URLs
  (`https://exemplo.com/...`), caminhos (`/Users/seu-usuario/...`), tokens e
  chaves (`sua-chave`, `seu-token-aqui`, `$MEU_TOKEN`), saídas de terminal e
  trechos JSON.
- Qualquer número de ferramentas, tamanho de arquivo ou lista de servidores em
  "exemplo de saída".

**Você completa depois (o `mcp-cleaner` não faz por você):**

- Trocar os placeholders pelos seus nomes, URL, escopo, caminho de config e
  segredo real.
- Fazer o login OAuth no navegador na primeira conexão (ou gerar o token no
  provedor, se for token fixo) e reiniciar o app.
- Publicar no npm, se quiser distribuir: `npm login` com 2FA e `npm publish`
  (veja "Publicar"). A versão publicada pode estar atrás do repositório.
- Servidor OAuth que exige `client_id`/segredo pré-registrado: suporte ainda não
  implementado; use token fixo por enquanto.

## Problemas comuns

- **"nada mudou"**: o servidor já está com o `mcp-cleaner` na frente. Rode
  `mcp-cleaner install` e confira o estado.
- **"não é JSON puro"**: seu arquivo tem comentário ou vírgula sobrando. O
  `mcp-cleaner` não reescreve para não apagar seus comentários; ele imprime o
  bloco para você colar no lugar certo.
- **O login OAuth não abriu**: veja no log do app a linha `Abra esta URL no
  navegador` e abra na mão. Se o login falhou ou expirou, apague
  `~/.mcp-cleaner/oauth/` e reinicie o app para refazer.
- **OAuth sem registro dinâmico**: use `--header "Authorization: Bearer ..."`
  ou `--token` com token fixo enquanto esse suporte não chega.
- **O servidor não aparece no app**: confira se reiniciou o app; se precisou,
  volte ao `.bak` para confirmar que era o `mcp-cleaner`, e rode
  `mcp-cleaner --version` (`node -v` precisa ser 22+).
- **Não achou sua config**: diga o caminho com `--config`. No OpenCode de
  macOS/Linux costuma ser `~/.config/opencode/opencode.json` (esse caminho é
  real quando você usa a instalação padrão; ajuste se o seu for outro).

## O que ele nunca toca

- Texto que não é JSON: se não dá para ler, não dá para cortar.
- Qualquer coisa que não seja texto — imagem e áudio passam inteiros.
- `structuredContent`, o comando do servidor, seus argumentos e o `initialize`.

## Limites

- Cobre servidores locais (stdio) e remotos HTTP (Streamable HTTP e SSE legado).
  OAuth usa registro dinâmico de cliente + PKCE + refresh; servidor que exige
  `client_id`/segredo pré-registrado ainda não é coberto.
- Não conserta servidor malformado, só corta volume.
- Ele chama de "usado" o campo que o agente devolve como argumento na chamada
  seguinte. O resultado final de uma sessão sempre parece "não usado" — por isso
  a política treinada tem uma lista de exceções revisada à mão.
- Ícone removido é lucro em contexto de LLM e regressão em app que desenha ícone
  de ferramenta. Hoje é default; deve virar opção.

## A prova (dentro do repositório, offline, sem conta em nada)

```bash
pnpm install

node src/cli.ts lab run --scenario=scenarios/github_pr_triage.json \
  --out=traces/base --replay=fixtures/github/github_pr_triage

node src/cli.ts lab run --scenario=scenarios/github_pr_triage.json \
  --out=traces/shaped --replay=fixtures/github/github_pr_triage \
  --policy=policy/github.json
```

Sem `--policy` = passthrough; com = shaper. Mesmas fixtures, mesmas 4 chamadas:

| | passthrough | shaper |
|---|---|---|
| `tokens_snowball` | 230.860 | **35.049** (−84,8%) |
| `tokens_tools` | 29.894 | 7.018 (−76,5%) |
| `tokens_total` | 43.795 | 2.730 (−93,8%) |
| integridade | ✅ | ✅ |

`tokens_total` soma só resultados; `tokens_snowball` é o que a sessão realmente
carrega, porque o catálogo e todo resultado anterior voltam a cada turno. Esse
número usa a política treinada que vem no repositório; sem ela, ele aprende as
mesmas regras sozinho, só que mais devagar.

Exit codes: `0` ok · `1` falha de integridade · `2` fixture miss · `3` violação
de determinismo. `pnpm test:determinism` roda os cenários 2x e exige `sha256`
idêntico em `report.json` e `spans.jsonl`.

## Publicar (ação sua, opcional)

Para publicar o pacote no npm (precisa de `npm login` + 2FA):

```bash
pnpm build
npm pack --dry-run
npm publish
```

O `prepublishOnly` roda build, typecheck e a suíte inteira. Desenvolvimento usa
`pnpm build`, `pnpm typecheck`, `pnpm test`. Tese, medições e decisões estão em
`AGENTS.md`.
