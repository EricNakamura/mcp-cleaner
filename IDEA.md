# Auto-Curadoria de Contexto para MCP Guiada por Telemetria

> **Tese central:** O Model Context Protocol (MCP) padronizou a *conectividade* entre agentes e sistemas externos, mas deixou em aberto a *ergonomia de contexto*. Esta ferramenta atua como um sidecar transparente que observa o tráfego real via OpenTelemetry (OTel) para podar respostas inchadas (`CallToolResult`) e compilar fluxos repetitivos ($N+1$) em visões enxutas — sem exigir reescrita dos servidores MCP originais.

## 1. A Dor: O Custo Invisível dos Servidores MCP no Mundo Real

Conectar um agente de IA a ferramentas externas via MCP parece simples em protótipos, mas costuma degradar rapidamente em produção. A raiz do problema é estrutural: **o protocolo valida a sintaxe do pacote JSON-RPC, mas não impõe limites nem boas práticas sobre a topologia das ferramentas ou o volume de dados despejado na janela de contexto do modelo.**

Na prática, times de engenharia enfrentam quatro gargalos combinados:

### A Armadilha dos Wrappers `REST → MCP`

Grande parte dos servidores MCP disponíveis hoje — internos ou de terceiros — nasce da conversão direta de especificações OpenAPI e APIs REST legadas. Essas APIs foram desenhadas para consumo por código tradicional (onde memória e banda de rede custam frações de centavo), não para raciocínio probabilístico de LLMs (onde cada byte extra vira token cobrado, latência de inferência e perda de atenção).

### Poluição Crônica de Saída (*Over-fetching* no `CallToolResult`)

Mesmo quando o agente acerta a ferramenta de primeira, o servidor frequentemente devolve o documento inteiro da API de origem: dezenas de kilobytes contendo campos `null`, arrays vazios, links de navegação HATEOAS (`_links`), configurações visuais de interface, hashes internos e objetos repetidos.

Diferentemente das definições estáticas de entrada (`tools/list`), que costumam se beneficiar de *prompt caching* nos provedores de LLM, **os resultados dinâmicos de `tools/call` raramente são cacheáveis e sofrem efeito bola de neve**: um payload pesado retornado no passo 1 é reenviado ao modelo no passo 2, somado ao retorno do passo 2 no passo 3, e assim sucessivamente. Além de multiplicar o custo da sessão, o excesso de ruído provoca degradação cognitiva no modelo (*context rot*), aumentando a chance de alucinação de parâmetros e perda de foco na instrução original.

### O Ping-Pong de Chamadas $N+1$

APIs granulares forçam o LLM a atuar como um "motor de *join* manual". Para responder a uma pergunta operacional simples, o agente precisa chamar `list_items`, ler um JSON extenso na janela de contexto apenas para extrair alguns IDs opacos e disparar múltiplas chamadas sequenciais a `get_item_details` ou `get_owner`. Cada etapa desse loop exige um ciclo completo de geração do LLM, adicionando segundos inteiros de latência por tarefa.

### Falta de Controle sobre Código de Terceiros

Na maioria das arquiteturas reais, a equipe que constrói o agente não é dona dos servidores MCP que consome (SaaS externos, bancos de dados, plataformas corporativas). Fazer *fork* e manter versões customizadas de dezenas de servidores MCP apenas para limpar retornos JSON ou fundir rotas cria um passivo de manutenção difícil de sustentar.

## 2. Por que as Soluções Atuais Não Resolvem Essa Camada

O ecossistema atual concentra seus esforços quase inteiramente na **entrada** (`tools/list`), na governança de acesso ou na execução de código em sandboxes. O quadro abaixo resume onde cada abordagem atua e o que continua descoberto (os impactos práticos variam conforme o porte do catálogo de ferramentas, a implementação do servidor MCP e o perfil da carga de trabalho):

| Abordagem Atual | O que resolve bem | Onde deixa a dor exposta |
| --- | --- | --- |
| **Tool Search / Descoberta Preguiçosa** | Reduz o consumo inicial de tokens carregando schemas de entrada sob demanda. | Não interfere no retorno de `tools/call`; uma única resposta grande continua poluindo a sessão inteira. |
| **Gateways MCP Corporativos** | Centralizam autenticação (OAuth), RBAC, auditoria e roteamento. | Tratam o payload de `CallToolResult` como caixa-preta, repassando o JSON bruto intacto ao agente. |
| **Linters e Scores Estáticos** | Apontam descrições ambíguas e colisões de nomes durante o CI/CD. | Ajudam apenas quem desenvolve o próprio servidor; não corrigem MCPs de terceiros nem medem desperdício real em runtime. |
| **Code Mode (Sandboxes JS/Python)** | Desloca loops de chamadas para containers ou isolates fora do LLM. | Exige infraestrutura de execução isolada e costuma falhar em loops de *self-debugging* quando o servidor MCP omite `outputSchema`, obrigando o modelo a adivinhar o formato do retorno às cegas. |

## 3. A Solução: Um Otimizador JIT de Contexto Guiado por Traces

Em vez de exigir curadoria manual prévia ou execução arbitrária de código gerado por IA, a proposta é um **Sidecar / Proxy MCP leve** (compatível com `stdio` e `Streamable HTTP`) que aprende a estrutura útil das ferramentas observando a própria telemetria de execução via **OpenTelemetry**.

Toda a transformação no caminho crítico ocorre de forma **determinística em CPU** (em poucos milissegundos), sem colocar outro LLM no meio da requisição para resumir dados e correr o risco de corromper IDs ou valores numéricos.

### Pilar 1: Linhagem de Valores por Trace (`Trace-Driven Value Lineage`)

Ao correlacionar todas as chamadas `tools/call` de uma mesma tarefa pelo `trace_id` (via propagação `traceparent`), o motor constrói um mapa real de utilidade de cada caminho JSON (`JSONPath`):

* Identifica **campos quentes** cujos valores reaparecem como argumentos em chamadas subsequentes;
* Detecta **peso morto estrutural** (chaves consistentemente nulas, listas vazias, metadados de UI e ecos de requisição);
* Mapeia **arestas $N+1$** quando a saída da Ferramenta A alimenta repetidamente a entrada da Ferramenta B na maioria das sessões.

### Pilar 2: Shaping de `CallToolResult` com *Self-Healing Handles*

Com base nas políticas aprendidas, o proxy intercepta o `CallToolResult` antes de ele atingir o Host, remove os caminhos ociosos e compacta arrays homogêneos repetitivos.

Para evitar que uma poda oculte um campo puramente informativo que o agente precisaria ler em um caso atípico, o sidecar mantém o payload original em memória temporária sob um identificador curto (`handle`) e anexa ao retorno a lista resumida dos grupos omitidos:

* Se o agente precisar de um detalhe ocultado, ele aciona uma micro-tool nativa (`expand_handle`) informando o caminho desejado;
* Esse acesso funciona como **feedback supervisionado automático**: o motor registra o *cache miss* na telemetria, recalibra o score daquele campo e deixa de podá-lo nas execuções seguintes.

### Pilar 3: Compilação Declarativa de *View Tools* (Fim do Ping-Pong $N+1$)

Quando a telemetria confirma um padrão recorrente de encadeamento entre ferramentas, o sistema sintetiza uma definição declarativa de **View Tool** composta (por exemplo, unindo a listagem de incidentes diretamente aos dados do engenheiro de plantão).

Ao receber uma chamada nessa View, o próprio sidecar executa o *fan-out* paralelo contra o servidor MCP upstream, faz o *join* relacional em memória, aplica a poda de campos nos dois resultados e devolve um único `CallToolResult` limpo — transformando múltiplos turnos de inferência do LLM em uma única chamada enxuta.

## 4. Adoção Gradual: Do Diagnóstico à Automação

Para facilitar a entrada em times de engenharia sem exigir mudanças bruscas na arquitetura existente, a ferramenta opera em três estágios progressivos:

1. **Modo Raio-X (*Shadow / Pass-Through*):** Instalado como wrapper de uma linha na frente de qualquer servidor MCP, observa o tráfego sem alterar nenhum byte das respostas e gera um relatório objetivo de desperdício (bytes brutos vs. campos efetivamente utilizados, custo acumulado em contexto e loops $N+1$ detectados).
2. **Modo Context Shaper:** Ativa a limpeza determinística de `CallToolResult`, reconciliação automática de `outputSchema` e retenção em memória com *Self-Healing Handles*.
3. **Modo Auto-Views:** Sugere (ou publica sob aprovação em arquivo declarativo versionável) as *View Tools* compiladas a partir dos fluxos reais de produção.

## Cenários de testes

1. https://github.com/github/github-mcp-server

Seu raciocínio vai direto ao ponto central: **usar o que chega ao Host como métrica principal — sem depender de um LLM real no loop básico de desenvolvimento — é provavelmente a decisão de engenharia mais eficiente que você pode tomar agora.**

Se você colocasse um LLM real desde o dia zero para desenvolver o otimizador, cada teste custaria dinheiro, demoraria vários segundos e sofreria com não-determinismo (na tentativa A o modelo chama 3 tools, na tentativa B chama 5, mascarando se a sua mudança no código melhorou ou piorou a métrica).

Para fechar essa arquitetura de laboratório sem pontos cegos, faltam apenas **dois ajustes práticos** na lista que você montou: posicionar o **seu Sidecar no meio do fio** (ele próprio atua como Server de um lado e Client do outro) e adicionar gravação de respostas (**padrão VCR / Fixtures**) no servidor MCP de teste.

---

## 1. Os 4 Blocos Reais do seu Ambiente de Desenvolvimento

Em execução, o `MCP Client` mora dentro do `Host`, e a sua ferramenta entra exatamente no meio da conexão falando MCP dos dois lados:

1. **Host Instrumentado ("Falso LLM" + Coletor de Métricas):** É o seu *Test Runner*. Ele simula o loop do agente disparando uma sequência de intenções, gera um `traceparent` (OpenTelemetry) único por cenário, acumula tudo o que "entraria" na janela de contexto do modelo e calcula o placar final. Contém internamente o **MCP Client #1**.
2. **Seu Sidecar (Otimizador + Coletor OTel Local):** Recebe a conexão do Host atuando como um *MCP Server downstream* e abre conexão com o servidor alvo atuando como um *MCP Client upstream* (**MCP Client #2**). No começo ele possui uma flag `--mode=passthrough` (baseline) vs. `--mode=shaper` (otimizado), permitindo comparar A/B na mesma bateria de testes.
3. **MCP Server Alvo (Modo Gravação vs. Replay):** No primeiro uso, você conecta no **GitHub MCP real** para capturar payloads autênticos. Porém, como as issues de um repositório público mudam a cada minuto (o que faria seus contadores de tokens flutuarem entre um teste e outro, além de bater em *rate-limit*), vale gravar os JSONs brutos da primeira execução em disco e rodar um **Mock MCP Server de Replay** de poucas linhas no dia a dia.
4. **Suíte de Cenários de Teste (`scenarios/`):** Scripts declarativos que simulam fluxos reais (listagem simples, encadeamento $N+1$ e pedido de campo raro que exige `expand_handle`).

---

## 2. Duas Fases para o Host: Determinístico vs. LLM Real

Dividir os testes do Host em dois estágios costuma acelerar bastante o ciclo de feedback (os tempos e custos abaixo refletem o comportamento típico de testes locais vs. chamadas de API externas):

| Estágio do Host | Como decide a próxima chamada | O que valida de verdade | Custo e Velocidade |
| --- | --- | --- | --- |
| **Fase 1: Host Scriptado** *(90% do desenvolvimento)* | Segue uma receita determinística em código/JSON (ex.: chama Tool A → extrai `id` do retorno → chama Tool B para os 3 primeiros itens). | Volume exato de bytes/tokens, funcionamento da linhagem OTel, integridade dos campos mantidos e latência de CPU do sidecar. | Custo zero de API; roda dezenas de cenários em milissegundos no CI. |
| **Fase 2: Host com LLM Real** *(Validação final)* | Envia o `tools/list` e os `CallToolResult` podados para uma API real de modelo (ex.: Gemini Flash ou Claude Haiku/Sonnet). | Verifica se o modelo compreende bem o formato compactado e se aciona `expand_handle` espontaneamente quando precisa de um campo omitido. | Custo de API por bateria; alguns segundos por cenário. |

---

## 3. O que Exatamente Medir no Host (As 4 Métricas Essenciais)

Medir apenas "quantos bytes chegaram na resposta isolada" pode enganar: se o seu algoritmo apagar metade dos dados úteis, a economia de bytes parecerá ótima, mas o agente ficará cego. Vale instrumentar o seu Host para registrar quatro indicadores simultâneos a cada cenário:

* **Tokens Acumulados de Sessão (*Snowball Context Metric*):** Passe tudo o que chega ao Host (`tools/list` inicial + cada `CallToolResult.content[0].text` acumulado turno a turno) por um tokenizador local offline (como `tiktoken` ou equivalente). Em um cenário de $K$ passos, o custo real que um LLM pagaria é a soma da janela acumulada a cada passo:

$$\text{Custo Simulado} = \sum_{t=1}^{K} \left( T_{\text{tools}} + \sum_{i=1}^{t} T_{\text{result}, i} \right)$$



É nessa métrica composta que a redução de um loop $N+1$ (de 6 turnos para 1 *View Tool*) mostra seu impacto real.
* **Asserção de Integridade de Dados (*Information Recall*):** Todo cenário de teste deve declarar uma lista de valores ou fatos obrigatórios que precisam continuar acessíveis no payload podado (ou via `handle`). Se o Shaper cortar um campo essencial para o passo seguinte do script (como o `number` do PR ou o `title` da issue), o Host marca o teste como **FALHA**, travando podas agressivas demais.
* **Contagem de Round-Trips ($K$) e Taxa de *Cache Miss* (`expand_handle`):** Quantas chamadas `tools/call` foram necessárias para concluir o cenário e em quantas delas o Host precisou pedir expansão de campos omitidos.
* **Overhead de Latência do Sidecar (ms):** Tempo total do cenário em `--mode=shaper` menos o tempo em `--mode=passthrough` contra o servidor de Replay local (assumindo transformações puras em memória/CPU, uma meta saudável costuma ficar na casa de poucos milissegundos por payload).

---

## 4. Exemplo de Cenário Declarativo para o seu Host Scriptado

Para você visualizar como automatizar isso sem LLM, um arquivo de cenário (`scenario_pr_triage.json`) lido pelo seu Host pode ter este formato:

```json
{
  "scenario_id": "github_pr_review_n_plus_1",
  "description": "Lista os 3 PRs mais recentes e busca reviews de cada um (simula loop N+1)",
  "warmup_runs": 5,
  "steps": [
    {
      "step_id": "list_prs",
      "tool": "list_pull_requests",
      "arguments": {
        "owner": "vercel",
        "repo": "next.js",
        "state": "open",
        "per_page": 3
      },
      "assert_paths_exist": [
        "$[*].number",
        "$[*].title",
        "$[*].user.login"
      ]
    },
    {
      "step_id": "fetch_reviews_fanout",
      "for_each_from": {
        "source_step": "list_prs",
        "extract_jsonpath": "$[*].number",
        "bind_as": "pr_num"
      },
      "tool": "get_pull_request_reviews",
      "arguments": {
        "owner": "vercel",
        "repo": "next.js",
        "pull_number": "{{pr_num}}"
      },
      "assert_paths_exist": [
        "$[*].state",
        "$[*].user.login"
      ]
    }
  ]
}

```

Olha como esse JSON único testa toda a sua tese de ponta a ponta:

1. O Host roda o cenário **1 vez em `passthrough`** e grava a linha de base (ex.: 4 chamadas `tools/call`, todos os `assert_paths_exist` passando, $X$ mil tokens acumulados).
2. Em seguida, o Host roda as **`warmup_runs` (5 execuções)** passando pelo seu Sidecar com um novo `trace_id` a cada rodada. O seu coletor OTel percebe que `$[*].number` sai de `list_pull_requests` e entra em `pull_number` de `get_pull_request_reviews`, enquanto dezenas de campos `*_url` e `node_id` ficam intocados.
3. Na **6ª execução (avaliação)**, o Sidecar ativa a política aprendida de poda no `CallToolResult` (e, na fase seguinte do projeto, oferece a *View Tool* unificada). O Host revalida se `assert_paths_exist` continua intacto (incluindo `$[*].title`, que não foi passado como argumento para outra tool — ótimo teste para calibrar sua heurística de preservação de campos textuais curtos ou acionar `expand_handle`!) e imprime a tabela comparativa no terminal.

Qual stack (TypeScript/Node, Go, Python ou Rust) você pretende usar para codar esse laboratório? Com a linguagem definida, já dá para estruturar as pastas do repositório e o esqueleto do `HostRunner` + `Sidecar`.
