# AGENTS.md

Guia de referência para agentes e contribuidores trabalhando no repositório **cansei**.

## Visão Geral

**cansei** é um monitor de conversas **individuais** do WhatsApp (via Baileys) que detecta quando um contato desativa mensagens temporárias e aplica penalidades progressivas, habilita mensagens temporárias automaticamente em chats legados e reenvia no próprio chat mensagens apagadas pelo remetente (anti-delete em memória).

- **Runtime:** Node.js `>=20` (ESM, `"type": "module"`)
- **Linguagem:** TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, `module: "NodeNext"`)
- **Dependências principais:** `@whiskeysockets/baileys` (versão fixa `6.7.24`), `openai`, `pino`, `dotenv`, `qrcode-terminal`
- **Testes:** `node:test` + `node:assert/strict` executados com `tsx`

## Comandos

```bash
npm run dev        # Desenvolvimento com watch (tsx watch src/index.ts)
npm run typecheck  # Checa tipos de src/ e test/ (tsconfig.json + tsconfig.test.json)
npm test           # Executa toda a suíte unitária (tsx --test test/*.test.ts)
npm run build      # Compila TypeScript para dist/
npm start          # Executa o build compilado (node dist/index.js)
```

Sempre rode `npm run typecheck && npm test && npm run build` após alterações no código.

## Arquitetura e Mapa de Arquivos

```text
src/
├── index.ts      # Entrypoint: conexão Baileys, reconexão, mapeamento @lid <-> @s.whatsapp.net,
│                 # ações externas (GuardActions e AntiDeleteActions), bloqueio IQ e shutdown gracioso
├── guard.ts      # EphemeralGuard: regras de negócio puras, timers, cooldown, retomada pós-restart
├── antidelete.ts # AntiDeleteGuard: cache em memória com TTL/eviction FIFO e reenvio no próprio chat
├── config.ts     # Carregamento/validação de env vars (ConfigError), normalização de JIDs e filtros
├── state.ts      # StateStore (escrita atômica + fila serializada) e AuditLogger (JSONL)
├── llm.ts        # MessageGenerator (OpenAI compatível), sanitização e fallbacks em pt-BR
└── notifier.ts   # TelegramNotifier: alertas HTML para eventos de auditoria

test/
├── antidelete.test.ts
├── config.test.ts
├── guard.test.ts
├── llm.test.ts
├── notifier.test.ts
└── state.test.ts

k8s/deployment.yaml          # Manifest de referência (Deployment 1 réplica, Recreate, PVC)
Dockerfile                   # Multi-stage Node 22 slim, usuário não-root (node)
.github/workflows/build.yml  # CI: testes, typecheck, build (amd64/arm64) e build Docker
```

### Separação de Responsabilidades

- **`src/guard.ts` e `src/antidelete.ts` não devem importar Baileys.** Toda interação com WhatsApp é injetada via `GuardActions` (`setEphemeral`, `sendText`, `block`) e `AntiDeleteActions` (`sendText`, `sendImage`, `sendVideo`, `sendAudio`, `sendSticker`, `sendDocument`, `sendLocation`, `sendContacts`), e tempo/timers via `Scheduler`, `now` e `randomDelayMs`, mantendo a lógica determinística e testável.
- **`src/index.ts` isola detalhes não oficiais do Baileys:** leitura defensiva de payloads, download de mídia (`downloadMediaMessage`), fila `waitForSocket` durante reconexões, mapeamento bidirecional `lidToPn`/`pnToLid`, detecção de revogação via `messages.update` (`WAMessageStubType.REVOKE`) e bloqueio via stanza IQ composta (`jid` + `pn_jid`) com fallback para `sock.updateBlockStatus`.

## Regras de Negócio e Invariantes

1. **Escopo estritamente 1-para-1:** apenas JIDs individuais (`@s.whatsapp.net` e `@lid`). Grupos (`@g.us`), broadcasts, status e newsletters devem ser ignorados em `config.ts` (`normalizeIndividualJid`) e `index.ts` (`shouldIgnoreChatJid`).
2. **Penalidades progressivas (`EphemeralGuard.handleDisabled`):**
   - **1ª desativação (`offCount === 0`):** reativa silenciosamente na hora, incrementa `offCount` para `1` e aplica `cooldownMs`.
   - **2ª desativação (`offCount === 1`):** envia aviso imediato (LLM ou fallback) e agenda reativação com delay aleatório entre `MIN_DELAY_MINUTES` e `MAX_DELAY_MINUTES`. Se o contato reativar antes do prazo, cancela a pendência **sem** incrementar `offCount`.
   - **3ª+ desativação (`offCount >= 2`):** envia mensagem de despedida, reativa mensagens temporárias e bloqueia o contato imediatamente.
3. **Chats legados (`ensureEnabledOnMessage`):** ao receber mensagem normal de contato monitorado cujo chat está com `expiration === 0`, ativa `ephemeralSeconds` em silêncio, sem incrementar `offCount` nem enviar aviso.
4. **Anti-delete em memória (`AntiDeleteGuard`):**
   - Mantém em RAM (nunca em disco ou logs) mensagens recebidas (`!fromMe`) em chats individuais — texto, imagem, vídeo, áudio/voz, figurinha, documento, localização, contato e enquete — com limites configuráveis (`ANTI_DELETE_TTL_HOURS`, `ANTI_DELETE_MAX_CACHE_MB`, `ANTI_DELETE_MAX_MEDIA_MB`, `ANTI_DELETE_MAX_MESSAGES`).
   - Possui filtro de contatos próprio (`ANTI_DELETE_ALLOWED_JIDS` com padrão `*` e `ANTI_DELETE_EXCLUDED_JIDS`), independente de `ALLOWED_JIDS`/`EXCLUDED_JIDS`.
   - Ao receber `WAMessageStubType.REVOKE` em `messages.update` (ou `ProtocolMessage.Type.REVOKE`), aguarda qualquer download em andamento, gera o título via `MessageGenerator.generateDeletedHeader` (com fallback local) e reenvia o conteúdo no próprio chat.
5. **Origem dos eventos:** somente eventos ativos (`chats.update` ou `protocolMessage` de configuração efêmera em `messages.upsert`) disparam `guard.observe(..., 'update')`. Eventos de `chats.upsert` e `messaging-history.set` apenas atualizam `lastKnownExpiration`.
6. **Persistência segura (`StateStore`):** gravação atômica (`*.tmp` + `rename`) com fila interna para serializar mutações. Se `state.json` estiver corrompido ou com `version !== 1`, preserva backup `state.json.corrupt-<timestamp>` e falha explicitamente sem sobrescrever.
7. **Sanitização de LLM (`src/llm.ts`):** `sanitizeMessage` e `sanitizeDeletedHeader` mantêm apenas a primeira linha/frase, aplicam limite de `MAX_MESSAGE_WORDS` (25 palavras) e bloqueiam termos proibidos ou acusações diretas; qualquer falha ou rejeição cai automaticamente nas mensagens fallback em pt-BR.
8. **Exclusividade de sessão:** o WhatsApp Web não suporta múltiplas instâncias simultâneas na mesma sessão. No Kubernetes (`k8s/deployment.yaml`), mantenha sempre `replicas: 1` e `strategy.type: Recreate`.

## Convenções de Código e Testes

- **Imports ESM (`NodeNext`):** use sempre extensão `.js` nos imports relativos em `src/` e `test/` (ex.: `import { loadConfig } from './config.js';`).
- **Tipagem estrita:** respeite `strict: true` e `noUncheckedIndexedAccess: true`. Evite `any`; para payloads incertos do Baileys, use helpers defensivos como `asRecord`.
- **Idioma:** comentários, mensagens de log, erros de validação e nomes de testes são escritos em português.
- **Privacidade em logs e auditoria:** nunca grave conteúdo de conversas dos usuários em logs, disco ou `audit.jsonl`; em `guard.ts` e `antidelete.ts`, mascare JIDs em logs com `maskJid`.
- **Testes unitários:**
  - Use `node:test` e `node:assert/strict`.
  - Use diretórios temporários (`mkdtemp` + `t.after(() => rm(...))`), `pino({ level: 'silent' })` e fakes (`ManualScheduler`, `fetchFn`, `CompletionFactory`, `GuardActions`, `AntiDeleteActions`) — nunca faça chamadas reais de rede nos testes.
  - Ao alterar regras em `antidelete.ts`, `config.ts`, `guard.ts`, `llm.ts`, `notifier.ts` ou `state.ts`, adicione ou atualize os testes correspondentes em `test/`.
- **Commits:** siga Conventional Commits em inglês (`feat:`, `fix:`, `refactor:`, `docs:`), conforme o histórico do repositório.

## Pontos de Atenção e Segurança

- **Versão do Baileys pinada:** `@whiskeysockets/baileys` está fixado em `6.7.24` no `package.json`. Não atualize sem validar eventos de `ephemeralExpiration`, `messages.update` (`WAMessageStubType.REVOKE`), `fetchLatestWaWebVersion` e a stanza IQ de bloqueio.
- **Arquivos sensíveis (nunca commitar):** `.env`, `auth/`, `data/` (`state.json`, `audit.jsonl`) e credenciais reais em `k8s/deployment.yaml`.
- **Permissões em disco:** diretórios `auth/` e `data/` são criados com `0o700` e arquivos de estado/auditoria com `0o600`.
- **Variáveis de ambiente:** ao adicionar novas variáveis em `src/config.ts`, atualize também `.env.example`, `k8s/deployment.yaml` e `README.md`.
