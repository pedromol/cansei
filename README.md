# cansei

Monitor de conversas **individuais** do WhatsApp que reage quando o outro participante desativa as mensagens temporárias ou quando uma conversa existente é detectada sem o recurso ativado.

> **Aviso importante:** este projeto usa o [Baileys](https://github.com/Whiskeysockets/Baileys), que implementa o protocolo **não oficial** do WhatsApp Web. O uso de APIs não oficiais viola os Termos de Serviço do WhatsApp e pode resultar em **restrição, suspensão ou banimento permanente da conta**. Use por sua conta e risco, preferencialmente em um número secundário.

---

## Como funciona

O monitor vigia conversas individuais do WhatsApp com base em `ALLOWED_JIDS` e `EXCLUDED_JIDS`. Ele observa alterações nas mensagens temporárias (`chats.update`) e a chegada de novas mensagens (`messages.upsert`).

### Penalidades progressivas em 3 níveis

| Desativação detectada | Ação imediata | Delay configurável | Ação após delay |
| --- | --- | --- | --- |
| **1ª vez** | Reativa para 7 dias em silêncio | Nenhum | - |
| **2ª vez** | Envia frase de aviso via IA (ou fallback) | Aguarda (ex.: 1 a 3 min) | Reativa para 7 dias |
| **3ª vez ou posterior** | Envia frase de despedida via IA, reativa para 7 dias e **bloqueia o contato** | Nenhum | - |

- **Reversão voluntária durante o delay (2ª vez):** Se o contato reativar as mensagens temporárias antes do delay terminar, o temporizador pendente é cancelado **sem contabilizar a infração**.
- **Reavaliação antes de agir:** O estado mais recente do chat é reavaliado imediatamente antes de qualquer reativação programada.
- **Cooldown:** Após a conclusão de uma intervenção, o contato entra em cooldown configurável (`COOLDOWN_HOURS`) para evitar ciclos repetitivos causados por instabilidades na rede.

### Auto-habilitação em chats legados (`auto_enabled_on_message`)

Para conversas antigas onde as mensagens temporárias nunca foram ativadas (`expiration === 0`):
- Ao receber qualquer mensagem normal do contato (texto, áudio, mídia, etc.), o bot ativa automaticamente a duração de 7 dias em silêncio.
- **Sem penalidade:** A ativação é silenciosa e não contabiliza infrações nem envia avisos de advertência.

### Anti-delete em conversas individuais (em memória)

Quando `ANTI_DELETE_ENABLED=true` (padrão), o bot mantém um cache **estritamente em memória** das mensagens recebidas em conversas 1-a-1 monitoradas (texto, imagens, vídeos, áudios/mensagens de voz, figurinhas, documentos, localizações, contatos e enquetes):
- Se o remetente usar **"Apagar para todos"** (`REVOKE`), o bot responde imediatamente **no próprio chat** com o conteúdo original recuperado.
- **Escopo 1-a-1 independente:** por padrão monitora **todos** os contatos individuais (`ANTI_DELETE_ALLOWED_JIDS=*`), independente de `ALLOWED_JIDS`/`EXCLUDED_JIDS`; grupos, broadcasts e contatos em `ANTI_DELETE_EXCLUDED_JIDS` são ignorados.
- **Privacidade e limites:** nenhum conteúdo de mensagem é gravado em disco ou nos logs; o cache respeita TTL (`ANTI_DELETE_TTL_HOURS`), limite por mídia (`ANTI_DELETE_MAX_MEDIA_MB`), limite total em RAM (`ANTI_DELETE_MAX_CACHE_MB`) e quantidade máxima (`ANTI_DELETE_MAX_MESSAGES`).

### Suporte a Wildcard e Lista de Exceções

- **Modo Global:** Defina `ALLOWED_JIDS=*` para proteger todas as conversas individuais da conta.
- **Lista de Exceções (`EXCLUDED_JIDS`):** Permite listar números autorizados a desativar as mensagens temporárias sem sofrer punição (ex.: seu próprio número, contatos VIP ou suporte).
- **Formatos Flexíveis de Telefone:** Tanto `ALLOWED_JIDS` quanto `EXCLUDED_JIDS` aceitam números internacionais comuns com ou sem pontuação (ex.: `+55 21 99999-9999`, `5521999999999` ou `5521999999999@s.whatsapp.net`). A normalização é automática.

### Resolução Multi-Device (`@lid`) e Bloqueio Robusto

- O WhatsApp Web Multi-Device frequentemente entrega eventos identificando os usuários por LIDs (`@lid`).
- O sistema mantém um mapeamento bidirecional dinâmico entre `@lid` e o número de telefone real (`@s.whatsapp.net`), capturado a partir de metadados de mensagens (`senderPn`, `participantPn`, `remoteJidAlt`) e eventos da lista de contatos.
- **Bloqueio via Stanza IQ Composta:** Para evitar falhas `400 Bad Request` do protocolo do WhatsApp ao bloquear contatos que se comunicam via LID, o bot dispara stanzas IQ contendo simultaneamente os atributos `jid: <lid>` e `pn_jid: <numero>@s.whatsapp.net`.

### Notificações em Tempo Real no Telegram

Se configurado com `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID`, o bot envia notificações estruturadas de auditoria:
- Reativações silenciosas.
- Avisos enviados com a frase gerada pela IA.
- Bloqueios executados.
- Auto-habilitações em conversas legadas.
- Falhas de envio ou rede.
- **Identificação Clara:** Exibe sempre o número de telefone real formatado (ex.: `+5521999999999`), resolvendo automaticamente o LID.

---

## Requisitos

- Node.js 20 ou superior
- npm
- Uma conta de WhatsApp para autenticar via QR Code
- Chave da OpenAI ou API compatível (opcional; sem ela, mensagens fallback pré-definidas são utilizadas)
- Bot no Telegram para alertas (opcional)

---

## Instalação

```bash
cd cansei
npm install
cp .env.example .env
```

Edite o `.env` com suas configurações. As pastas `auth/` e `data/` nunca devem ser versionadas.

---

## Configuração do `.env`

```dotenv
BOT_NAME=Cansei
ALLOWED_JIDS=*
EXCLUDED_JIDS=5521999999999,5521888888888
EPHEMERAL_SECONDS=604800
COOLDOWN_HOURS=24
MIN_DELAY_MINUTES=1
MAX_DELAY_MINUTES=3
OPENAI_API_KEY=
OPENAI_MODEL=gpt-4o-mini
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_TIMEOUT_MS=8000
OPENAI_MAX_RETRIES=0
OPENAI_TEMPERATURE=1.05
OPENAI_MAX_TOKENS=60
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
ANTI_DELETE_ENABLED=true
ANTI_EDIT_ENABLED=true
VIEW_ONCE_AUTO_REPLY_ENABLED=true
CALL_REJECT_ENABLED=true
CALL_REJECT_EXCLUDED_JIDS=
CALL_REJECT_COOLDOWN_SECONDS=60
NO_HELLO_ENABLED=true
NO_HELLO_ALLOWED_JIDS=*
NO_HELLO_EXCLUDED_JIDS=
NO_HELLO_DELAY_SECONDS=45
NO_HELLO_IDLE_MINUTES=60
NO_HELLO_COOLDOWN_HOURS=12
ANTI_DELETE_ALLOWED_JIDS=*
ANTI_DELETE_EXCLUDED_JIDS=
ANTI_DELETE_TTL_HOURS=48
ANTI_DELETE_MAX_CACHE_MB=64
ANTI_DELETE_MAX_MEDIA_MB=15
ANTI_DELETE_MAX_MESSAGES=2000
STORAGE_BACKEND=file
REDIS_STATE_PREFIX=cansei:
REDIS_URL=redis://godis.godis.svc:6379
REDIS_KEY_PREFIX=cansei:antidelete:
REDIS_TIMEOUT_MS=2000
WHISPER_ENABLED=false
WHISPER_BASE_URL=http://whisper.whisper.svc:8000
WHISPER_MODEL=deepdml/faster-whisper-large-v3-turbo-ct2
WHISPER_LANGUAGE=pt
WHISPER_API_KEY=
WHISPER_TIMEOUT_MS=180000
WHISPER_MAX_AUDIO_MB=25
WHISPER_MAX_QUEUE_SIZE=50
WHISPER_TRIGGER_EMOJIS=👂,📝
WHISPER_PROGRESS_REACTION=⏳
WHISPER_SUMMARY_MIN_SECONDS=60
WHISPER_SUMMARY_MIN_CHARS=450
WHISPER_ALLOWED_JIDS=*
WHISPER_EXCLUDED_JIDS=
LOG_LEVEL=info
```

| Variável | Obrigatória | Padrão | Descrição |
| --- | --- | --- | --- |
| `BOT_NAME` | Não | `Cansei` | Nome pelo qual a IA se apresenta nas respostas automáticas e fallbacks. |
| `ALLOWED_JIDS` | Sim | `*` | `*` para monitorar todas as conversas individuais, ou lista de números separados por vírgula. Aceita formatos com ou sem `+` e pontuação. |
| `EXCLUDED_JIDS` | Não | - | Lista de números isentos que nunca sofrem intervenção nem punição. |
| `EPHEMERAL_SECONDS` | Não | `604800` | Duração das mensagens ao reativar. Valores aceitos: `86400` (24h), `604800` (7 dias) ou `7776000` (90 dias). |
| `COOLDOWN_HOURS` | Não | `24` | Intervalo mínimo entre intervenções aceitas do mesmo contato. `0` desativa. |
| `MIN_DELAY_MINUTES` | Não | `1` | Limite inferior do delay aleatório antes de reativar na 2ª desativação. |
| `MAX_DELAY_MINUTES` | Não | `3` | Limite superior do delay aleatório. |
| `OPENAI_API_KEY` | Não | - | Chave de API da OpenAI (ou compatível) para gerar mensagens. Sem chave, usa fallbacks locais. |
| `OPENAI_MODEL` | Não | `gpt-4o-mini` | Modelo de IA para gerar o texto da mensagem. |
| `OPENAI_BASE_URL` | Não | `https://api.openai.com/v1` | Endpoint compatível com a API da OpenAI. |
| `OPENAI_TIMEOUT_MS` | Não | `8000` | Timeout da chamada em milissegundos. |
| `OPENAI_MAX_RETRIES` | Não | `0` | Quantidade de retries em falhas transitórias. |
| `OPENAI_TEMPERATURE` | Não | `1.05` | Temperatura de geração das frases. |
| `OPENAI_MAX_TOKENS` | Não | `60` | Limite máximo de tokens gerados. |
| `TELEGRAM_BOT_TOKEN` | Não | - | Token do bot do Telegram para notificações de auditoria. |
| `TELEGRAM_CHAT_ID` | Não | - | Chat ID de destino das notificações no Telegram. |
| `ANTI_DELETE_ENABLED` | Não | `true` | Ativa ou desativa o reenvio de mensagens apagadas em conversas 1-a-1. |
| `ANTI_EDIT_ENABLED` | Não | `true` | Ativa o anti-edição: notifica no Telegram o texto original vs. editado (em chats 1-a-1 e grupos) quando uma mensagem em cache é editada. |
| `VIEW_ONCE_AUTO_REPLY_ENABLED` | Não | `true` | Quando uma mídia de visualização única é recebida em chat 1-a-1, responde automaticamente com texto robótico (via LLM ou pool fallback) informando que o usuário não recebe esse tipo de mídia, sem tocar na mídia. |
| `CALL_REJECT_ENABLED` | Não | `true` | Recusa automaticamente chamadas de voz e vídeo recebidas em 1-a-1, responde com texto robótico (LLM ou fallback) e notifica no Telegram. |
| `CALL_REJECT_EXCLUDED_JIDS` | Não | - | Lista de números isentos cujas ligações nunca são recusadas (ex.: família/emergência). |
| `CALL_REJECT_COOLDOWN_SECONDS` | Não | `60` | Intervalo mínimo (em segundos) entre respostas automáticas de ligação para o mesmo contato (as ligações seguem sendo recusadas). |
| `NO_HELLO_ENABLED` | Não | `true` | Detecta cumprimentos secos sem assunto ("oi", "tudo bem?", "bom dia") em chats 1-a-1 inativos e responde secamente se o contato não escrever o assunto dentro do prazo. |
| `NO_HELLO_ALLOWED_JIDS` | Não | `*` | `*` para todos os contatos individuais ou lista separada por vírgula. |
| `NO_HELLO_EXCLUDED_JIDS` | Não | - | Lista opcional de contatos isentos do anti-nohello. |
| `NO_HELLO_DELAY_SECONDS` | Não | `45` | Tempo (em segundos) aguardando o assunto após um cumprimento seco antes de responder. |
| `NO_HELLO_IDLE_MINUTES` | Não | `60` | Tempo mínimo (em minutos) sem atividade recente no chat para considerar um cumprimento como nova abordagem seca. |
| `NO_HELLO_COOLDOWN_HOURS` | Não | `12` | Intervalo mínimo (em horas) entre respostas no-hello para o mesmo contato. |
| `ANTI_DELETE_ALLOWED_JIDS` | Não | `*` | `*` para todos os contatos individuais ou lista separada por vírgula (independente de `ALLOWED_JIDS`). |
| `ANTI_DELETE_EXCLUDED_JIDS` | Não | - | Lista opcional de contatos isentos do anti-delete. |
| `ANTI_DELETE_TTL_HOURS` | Não | `48` | Tempo (em horas) que cada mensagem permanece no cache em memória. |
| `ANTI_DELETE_MAX_CACHE_MB` | Não | `64` | Limite máximo total (em MB) do cache anti-delete em memória. |
| `ANTI_DELETE_MAX_MEDIA_MB` | Não | `15` | Tamanho máximo (em MB) por arquivo de mídia baixado para o cache. |
| `ANTI_DELETE_MAX_MESSAGES` | Não | `2000` | Quantidade máxima de mensagens mantidas simultaneamente no cache em RAM. |
| `STORAGE_BACKEND` | Não | `file` | Backend de persistência principal (`auth`, `state` e `audit`): `file` (disco local) ou `redis` (100% stateless no Redis/Godis, exige `REDIS_URL`). |
| `REDIS_STATE_PREFIX` | Não | `cansei:` | Prefixo usado para `auth`, `state` e `audit` quando `STORAGE_BACKEND=redis`. |
| `REDIS_URL` | Não | - | URL Redis/Godis (`redis://` ou `rediss://`) usada como storage principal do cache anti-delete (e da sessão/estado quando `STORAGE_BACKEND=redis`). |
| `REDIS_KEY_PREFIX` | Não | `cansei:antidelete:` | Prefixo das chaves gravadas no Redis/Godis. |
| `REDIS_TIMEOUT_MS` | Não | `2000` | Timeout (em ms) de conexão/comando no Redis/Godis antes de degradar para RAM. |
| `WHISPER_ENABLED` | Não | `false` | Ativa a transcrição automática de áudios recebidos em conversas individuais e grupos, respondendo em reply com o texto puro. |
| `WHISPER_BASE_URL` | Não | `http://whisper.whisper.svc:8000` | URL base da API OpenAI-compatible do Whisper (`/v1/audio/transcriptions`). |
| `WHISPER_MODEL` | Não | `deepdml/faster-whisper-large-v3-turbo-ct2` | Modelo enviado no campo `model` para a API do Whisper. |
| `WHISPER_LANGUAGE` | Não | `pt` | Idioma passado para o Whisper (use `auto` para detecção automática). |
| `WHISPER_API_KEY` | Não | - | Token opcional enviado como `Authorization: Bearer` na chamada ao Whisper. |
| `WHISPER_TIMEOUT_MS` | Não | `180000` | Timeout (em ms) de cada transcrição na API do Whisper. |
| `WHISPER_MAX_AUDIO_MB` | Não | `25` | Tamanho máximo (em MB) do áudio aceito para transcrição. |
| `WHISPER_MAX_QUEUE_SIZE` | Não | `50` | Limite máximo de áudios pendentes na fila FIFO interna (concorrência `1`). |
| `WHISPER_TRIGGER_EMOJIS` | Não | `👂,📝` | Emojis que, quando reagidos por você em um áudio, disparam transcrição sob demanda (ignorando cooldown/deduplicação). Use `none` para desativar. |
| `WHISPER_PROGRESS_REACTION` | Não | `⏳` | Reação enviada no áudio enquanto está sendo transcrito e removida ao concluir. Use `none` para desativar. |
| `WHISPER_SUMMARY_MIN_SECONDS` | Não | `60` | Duração mínima (em segundos) para resumir o áudio em tópicos via LLM em vez de mandar o texto inteiro (`0` desativa por duração). |
| `WHISPER_SUMMARY_MIN_CHARS` | Não | `450` | Tamanho mínimo (em caracteres) da transcrição para resumir via LLM caso a duração não atinja o limite (`0` desativa por caracteres). |
| `WHISPER_ALLOWED_JIDS` | Não | `*` | `*` para todos os chats individuais e grupos, ou lista separada por vírgula (aceita `@g.us`). |
| `WHISPER_EXCLUDED_JIDS` | Não | - | Lista opcional de contatos ou grupos (`@g.us`) ignorados na transcrição. |
| `LOG_LEVEL` | Não | `info` | Nível de log: `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`. |
| `AUTH_DIR` | Não | `auth` | Diretório onde a sessão do Baileys é persistida. |
| `DATA_DIR` | Não | `data` | Diretório onde `state.json` e `audit.jsonl` são armazenados. |

---

## Execução

### Desenvolvimento

```bash
npm run dev
```

### Produção

```bash
npm run build
npm start
```

No primeiro início, escaneie o QR Code exibido no terminal (ou nos logs do container). As credenciais da sessão são salvas em `auth/` e reutilizadas nos próximos inícios.

---

## Docker

Build e publicação da imagem:

```bash
docker build --platform linux/amd64 -t pedromol/cansei:latest .
docker push pedromol/cansei:latest
```

Execução local com volumes persistentes:

```bash
docker volume create cansei-auth
docker volume create cansei-data

docker run --rm -it \
  --env-file .env \
  -v cansei-auth:/app/auth \
  -v cansei-data:/app/data \
  pedromol/cansei:latest
```

---

## Kubernetes

O manifest de referência está disponível em [`k8s/deployment.yaml`](k8s/deployment.yaml). Ele inclui:

- `Namespace/cansei`
- `ConfigMap/cansei-config`
- `Secret/cansei-secrets`
- `PersistentVolumeClaim/cansei-storage` (1Gi RWO para manter `auth/` e `data/`)
- `Deployment/cansei` com estratégia `Recreate` e réplica única (`replicas: 1`).

> **Importante:** Cada sessão do WhatsApp Web exige exclusividade. Nunca aumente o número de réplicas.

```bash
kubectl apply -f k8s/deployment.yaml
kubectl -n cansei logs -f deploy/cansei
```

---

## Persistência e Auditoria

### `data/state.json`

Armazenamento atômico do estado de cada contato:

```json
{
  "version": 1,
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "contacts": {
    "5521999999999@s.whatsapp.net": {
      "jid": "5521999999999@s.whatsapp.net",
      "offCount": 2,
      "lastOffAt": "2026-01-01T00:00:00.000Z",
      "lastActionAt": "2026-01-01T00:02:00.000Z",
      "cooldownUntil": "2026-01-02T00:02:00.000Z",
      "blocked": false,
      "blockedAt": null,
      "pending": false,
      "pendingUntil": null,
      "lastKnownExpiration": 604800
    }
  }
}
```

Se o arquivo de estado for corrompido, o sistema preserva uma cópia `state.json.corrupt-<timestamp>` e interrompe a inicialização de forma segura.

### `data/audit.jsonl`

Registro estruturado em JSON Lines para auditoria de todas as decisões tomadas:

```json
{"timestamp":"2026-01-01T00:00:00.000Z","jid":"5521999999999@s.whatsapp.net","event":"reactivated","detectedValue":0,"action":"reactivate","counter":1,"details":{"ephemeralSeconds":604800,"instant":true,"reason":"first_offense"}}
{"timestamp":"2026-01-01T00:10:00.000Z","jid":"5521999999999@s.whatsapp.net","event":"message_sent","detectedValue":0,"action":"send_message","counter":2,"details":{"text":"Prefiro manter as mensagens temporarias ativadas por aqui.","source":"llm","wordCount":8,"stage":"instant_warning"}}
```

Eventos suportados: `detected_disabled`, `auto_enabled_on_message`, `reactivated`, `message_sent`, `message_failed`, `contact_blocked`, `block_failed`, `skipped_blocked`, `skipped_pending`, `skipped_cooldown`, `action_cancelled`, `action_failed`, `blocked_externally`.

---

## Mensagens Geradas por IA (LLM)

- **Diretrizes Estritas:**
  - Frase única em português brasileiro, com limite de até 18 palavras.
  - Tom casual, neutro e direto; sem agressividade, ameaças ou acusações.
  - Nunca menciona bots, automações ou regras de sistema.
- **Tipos de Mensagem:**
  - **Aviso (2ª infração):** Frase curta indicando preferência por manter as mensagens temporárias ativadas.
  - **Despedida (3ª infração):** Frase casual e definitiva antes do bloqueio do contato.
- **Fallback Automático:** Caso a OpenAI esteja offline, sem chave ou retorne texto fora dos parâmetros de validação, uma mensagem fallback segura é selecionada automaticamente.

---

## Testes e Qualidade

O projeto conta com suíte abrangente de testes automatizados:

```bash
npm test          # Executa os 46 testes unitários
npm run typecheck # Verificação estrita de tipos TypeScript
npm run build     # Compilação limpa para dist/
```

---

## Limitações e Boas Práticas

1. **Protocolo Não Oficial:** Atualizações na arquitetura do WhatsApp podem demandar ajustes no Baileys.
2. **Uso Responsável:** Projetado para proteção da privacidade pessoal em conversas diretas. O risco operacional é de responsabilidade do usuário.
3. **Escopo:** O monitor opera exclusivamente em conversas 1 a 1 (ignora deliberadamente grupos, canais, status e newsletters).
