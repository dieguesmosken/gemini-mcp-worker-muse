# Gemini MCP Worker for Muse — Google Gemini API & Nano Banana 3 no Cloudflare Workers

**Um Custom Connector para o Meta Muse usar a Google Gemini API.**

Servidor MCP remoto (Streamable HTTP, stateless) que você hospeda na sua
própria conta Cloudflare Workers e registra no Meta Muse como Custom
Connector. Com ele, o Muse ganha ferramentas para gerar e editar imagens
com o Nano Banana 3, conversar com os modelos Gemini, gerar vídeo com o
Veo, sintetizar voz, analisar áudio e criar embeddings — tudo usando a
**sua** chave do Google AI Studio, na **sua** cota.

Como é MCP padrão (Streamable HTTP), o mesmo Worker também funciona em
outros clientes MCP compatíveis, mas o passo a passo deste README é
pensado para o Meta Muse.

> **Este repositório pode ser público.** Ele não contém nenhuma chave.
> Cada pessoa faz deploy do **próprio** Worker, com a **própria**
> `GEMINI_API_KEY` (Google AI Studio) e o **próprio** `MCP_AUTH_TOKEN`,
> guardados como *secrets* da Cloudflare — nunca no Git.

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `nano_banana_3` | Geração/edição de imagens (padrão `gemini-nano-banana-3`, configurável; fallback p/ `gemini-3-pro-image`, `gemini-2.5-flash-image`, `imagen-3.0-generate-002`…), referências, máscara, proporção, `512/1K/2K/4K/8K`, fundo transparente |
| `gemini_generate` | Texto/raciocínio/multimodal, `system_instruction`, `temperature`, `thinking_budget`, mídia por URL, grounding com Google Search |
| `veo_generate` | Vídeo com Veo (operação assíncrona: inicia e depois consulta com `operation_name`) |
| `gemini_tts` | Text-to-speech nativo (retorna WAV) |
| `gemini_audio_analyze` | Transcrição/análise de áudio |
| `gemini_embed` | Embeddings (`gemini-embedding-001`, `text-embedding-004`…) |
| `google_list_models` | `GET /v1beta/models` — confirma os IDs ativos na sua chave |
| `google_raw_request` | Qualquer endpoint da Gemini API (`/v1beta/...` ou `/v1/...`), host fixo `generativelanguage.googleapis.com` |

Mídia gerada: se o binding R2 `MEDIA_BUCKET` + `MEDIA_PUBLIC_BASE_URL`
estiverem configurados, retorna URL limpa; senão, retorna a imagem/áudio
inline (base64) na resposta MCP.

## Deploy (passo a passo)

Pré-requisitos: Node 18+, conta Cloudflare, chave do
[Google AI Studio](https://aistudio.google.com/apikey).

```bash
# 1) Instalar dependências
npm install

# 2) (Opcional) Criar o bucket R2 para mídia e descomentar o binding
#    [[r2_buckets]] no wrangler.toml + preencher MEDIA_PUBLIC_BASE_URL
npx wrangler r2 bucket create gemini-mcp-media

# 3) Configurar os segredos — você mesmo digita os valores no terminal,
#    eles vão direto para a Cloudflare e nunca entram no repositório
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put MCP_AUTH_TOKEN
#    Dica p/ gerar o token:  openssl rand -hex 32

# 4) Publicar
npx wrangler deploy
```

A URL final fica parecida com:
`https://gemini-mcp-worker.<seu-subdominio>.workers.dev/mcp`

Teste rápido:

```bash
curl https://gemini-mcp-worker.<seu-subdominio>.workers.dev/health

curl -X POST https://gemini-mcp-worker.<seu-subdominio>.workers.dev/mcp \
  -H "Authorization: Bearer <seu MCP_AUTH_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Desenvolvimento local: copie `.dev.vars.example` para `.dev.vars`
(preencha suas chaves só aí) e rode `npm run dev`.

## Registrar como Custom Connector no Meta Muse

1. No Muse, abra a área de **Custom Connectors / conectores personalizados**
   e escolha adicionar um conector **MCP remoto (Streamable HTTP)**.
2. **URL:** `https://gemini-mcp-worker.<seu-subdominio>.workers.dev/mcp`
3. **Autenticação:** Bearer token — informe o mesmo `MCP_AUTH_TOKEN` que você
   configurou com `wrangler secret put`. Ele fica guardado no cofre da
   plataforma, fora do Git e fora do chat.
4. Salve e peça para listar as ferramentas (`tools/list`) para confirmar:
   devem aparecer as 8 ferramentas da tabela acima.
5. Primeiro teste sugerido: `google_list_models` com
   `filter_contains: "nano-banana"` — confirma se o
   `gemini-nano-banana-3` está ativo na sua chave. Se não estiver, troque
   `NANO_BANANA_MODEL` no `wrangler.toml` (ex.: `gemini-3-pro-image`) e
   faça `npx wrangler deploy` de novo.

O arquivo [`connector.yaml.example`](./connector.yaml.example) é o mesmo
cadastro em formato YAML, só com placeholders, para servir de exemplo
público no GitHub.

## Usando em outras IAs (Claude, Grok, Codex, ChatGPT…)

**O servidor é um só para todas.** Você faz deploy uma vez e usa a mesma
URL `https://.../mcp` + o mesmo `Authorization: Bearer <MCP_AUTH_TOKEN>`
em qualquer cliente MCP. O que muda é só **onde** cada IA cadastra o
conector e **como** ela manda o token:

| IA / cliente | Onde cadastra | Como vai o token |
|---|---|---|
| **Meta Muse** | Custom Connectors → MCP remoto (Streamable HTTP) | Bearer token no cadastro |
| **Claude** (claude.ai / Desktop) | Customize/Settings → Connectors → Add custom connector | Header `Authorization: Bearer ...` em *Request headers* (ou OAuth) |
| **Claude Code** | Terminal ou `.mcp.json` | `--header "Authorization: Bearer ..."` |
| **Grok** (grok.com / Grok Bot) | Connectors → New Connector → Custom, ou Connect apps → Add a custom connector → Remote HTTPS | HTTP headers: `Authorization: Bearer ...` |
| **Codex** (OpenAI) | `~/.codex/config.toml` | `bearer_token_env_var` (variável de ambiente) |
| **Cursor / VS Code / outros editores** | `.cursor/mcp.json`, `.vscode/mcp.json` etc. | Header no JSON, de preferência via variável de ambiente |
| **ChatGPT** (web) | Plugins → Add custom MCP server | ⚠️ **Não aceita Bearer digitado** — só OAuth ou sem autenticação (veja abaixo) |

### Claude (claude.ai / Claude Desktop)

Customize → Connectors → **Add custom connector**, cole a URL do Worker
(terminando em `/mcp`) e, na autenticação, adicione o header
`Authorization` com o valor `Bearer <seu MCP_AUTH_TOKEN>`. A conexão sai
da nuvem da Anthropic, então a URL precisa ser pública — a do Cloudflare
Workers já é. No Claude Code:

```bash
claude mcp add --transport http gemini \
  https://gemini-mcp-worker.<seu-subdominio>.workers.dev/mcp \
  --header "Authorization: Bearer <seu MCP_AUTH_TOKEN>"
```

### Grok (xAI)

Em grok.com/connectors: **New Connector → Custom**, cole a URL e adicione
o header `Authorization: Bearer <seu MCP_AUTH_TOKEN>`. No Grok Bot:
**Connect apps → Add a custom connector → Remote HTTPS**, com a mesma URL
e o mesmo header. No Grok Build dá para usar `grok mcp add` ou um
`.mcp.json` no projeto, igual ao Claude Code.

### Codex (OpenAI)

No `~/.codex/config.toml` (o token fica numa variável de ambiente, fora
do arquivo):

```toml
[mcp_servers.gemini]
url = "https://gemini-mcp-worker.<seu-subdominio>.workers.dev/mcp"
bearer_token_env_var = "GEMINI_MCP_TOKEN"
```

```bash
export GEMINI_MCP_TOKEN="<seu MCP_AUTH_TOKEN>"
```

### Cursor, VS Code e outros clientes MCP

Mesma ideia, arquivo de configuração JSON. Exemplo (Cursor,
`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "gemini": {
      "url": "https://gemini-mcp-worker.<seu-subdominio>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ${env:GEMINI_MCP_TOKEN}" }
    }
  }
}
```

### ChatGPT — a exceção

O ChatGPT (web, em Plugins → Add custom MCP server) **não deixa digitar
um Bearer token**: ele só aceita **OAuth** ou **sem autenticação**, e a
disponibilidade depende do plano. Como este Worker usa Bearer estático
(de propósito, para ser simples e seguro), ele **não conecta direto no
ChatGPT** hoje. Não desligue a autenticação para contornar isso — quem
tiver a URL gastaria a sua cota do Google. Para o ChatGPT, o caminho
futuro é adicionar OAuth 2.1 ao Worker; contribuições são bem-vindas.

> Resumo: Muse, Claude, Grok, Codex, Cursor e qualquer cliente MCP com
> Streamable HTTP + header usam o **mesmo** Worker, sem mudar uma linha.
> Só o cadastro muda de lugar. O ChatGPT é a exceção por exigir OAuth.

## Publicar no GitHub sem expor seus dados

Sim — e é o jeito certo de compartilhar:

```bash
git init
git add .
git status   # confira: NÃO pode aparecer .dev.vars nem nenhuma chave
git commit -m "feat: Gemini MCP Worker (Nano Banana 3, Veo, TTS, embeddings)"
gh repo create gemini-mcp-worker-muse --public --source=. --push
# ou crie o repo vazio no GitHub e:
# git remote add origin https://github.com/<voce>/gemini-mcp-worker-muse.git
# git push -u origin main
```

Regras para continuar seguro depois de público:

- **Nunca** commite `.dev.vars`, chaves, tokens ou a URL do seu Worker
  junto com o token. O `.gitignore` já bloqueia `.dev.vars*` (exceto o
  `.example`, que só tem placeholders).
- Quem usar faz deploy do **próprio** Worker e gasta a **própria** cota
  do Google. Não compartilhe seu Worker como serviço público: quem tiver
  a URL + token consome sua cota.
- Se um token vazar, troque na hora:
  `npx wrangler secret put MCP_AUTH_TOKEN` (e atualize o conector).
- Considere ativar rate limiting / WAF da Cloudflare na rota `/mcp`.

## Segurança do código

- `GEMINI_API_KEY` só é lida de `env.GEMINI_API_KEY` (secret) e injetada
  no header `x-goog-api-key` server-side; nunca é retornada ao cliente.
- Toda chamada a `/mcp` exige `Authorization: Bearer <MCP_AUTH_TOKEN>`
  (comparação em tempo constante).
- `google_raw_request` é restrito ao host oficial
  `generativelanguage.googleapis.com` e a paths `/v1beta/` ou `/v1/`
  (sem SSRF para outros serviços do Google ou rede interna).
- URLs de mídia de entrada precisam ser `https://` públicas
  (localhost/IP privado são recusados), com limite de 20 MB por arquivo.
- Runtime 100% Web Standards (`fetch`, `Response`, `crypto`), sem
  `fs`/`path`; servidor stateless (novo `McpServer` por requisição).

## Licença

MIT — use, copie e adapte. (Adicione um arquivo `LICENSE` se for publicar.)
