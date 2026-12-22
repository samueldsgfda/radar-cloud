# ZeroBypass Radar Cloud (link fixo 24/7)

Este diretório é o **site hospedado** do radar. Ele fica online 24/7 em uma URL fixa (ex.: `https://radar.seudominio.com`) e recebe snapshots do app local (seu PC com FiveM + cheat aberto).

## Como funciona (modelo realista)

- **Site hospedado (este servidor):** sempre online, com URL fixa. Serve a página `/radar-share?token=...`.
- **App local (agente):** roda no seu PC, lê os dados do FiveM e envia (`POST /api/agent/push`) para este site.
- **Radar ao vivo:** só aparece quando o **PC + FiveM + app local** estiverem online enviando snapshots.
- **Link compartilhável:** funciona em qualquer rede/celular porque aponta para o domínio hospedado (não para seu IP).

> Não dá para o radar "ler o FiveM" direto da nuvem. O jogo roda no seu PC; por isso existe o agente local.

## 1) Subir o site (Render + domínio .com) — recomendado

### A. Criar o serviço
1. Crie um repositório no GitHub contendo esta pasta `cloud/` (ou o conteúdo dela na raiz do repo).
2. No Render: **New +** → **Web Service** → conecte o repo.
3. Configure:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`

### B. Variáveis de ambiente (Environment)
Defina no painel do Render:

- `AGENT_KEY` = uma senha longa aleatória (ex.: 32+ chars)
- `PUBLIC_BASE_URL` = sua URL fixa pública
  - com domínio próprio: `https://radar.seudominio.com`
  - sem domínio próprio (Render): `https://seu-app.onrender.com`

### C. Domínio .com (URL fixa bonita)
1. No Render, no serviço: **Settings → Custom Domains** → adicione `radar.seudominio.com` (ou o domínio que quiser).
2. No provedor do domínio (RegistroBR/Cloudflare/GoDaddy etc.), crie o DNS que o Render pedir (normalmente um **CNAME**).
3. Aguarde o SSL ficar ativo.
4. Coloque essa mesma URL em `PUBLIC_BASE_URL`.

## 2) Conectar o app local (seu PC) ao site

No app (painel local): **Misc → Quick Actions → Radar Online (Cloud 24/7)**
1. **URL do site hospedado (fixa):** `https://radar.seudominio.com`
2. **AGENT_KEY:** a mesma do servidor
3. Clique **Salvar configuracao**
4. Clique **Ativar envio**

O app passa a enviar snapshots para `POST /api/agent/push`.

## 3) Gerar o link público do radar

No painel local: aba **Radar**
1. Clique **Ativar e gerar link**
2. Copie o link (vai sair com sua URL fixa + token)

O link abre em qualquer lugar (celular/4G/outra rede). Quando o PC/parche estiver offline, a página continua abrindo e mostra “Aguardando dados do agente local”.

## Endpoints (para debug)

- `GET /api/health` — status do servidor
- `GET /api/status` — status público (modo cloud)
- `GET /radar-share?token=...` — página do radar compartilhado
- `GET /api/radar/public?token=...` — JSON do radar (usado pela página)
- `POST /api/agent/push` — agente envia snapshot (Authorization: Bearer <AGENT_KEY>)
- `GET/POST /api/agent/share` — agente gerencia share/link (auth)

## Teste rápido local (opcional)

```bash
cd cloud
npm install
set AGENT_KEY=teste123
set PUBLIC_BASE_URL=http://localhost:3000
npm start
```

Abra: `http://localhost:3000/api/health`

## Observações de segurança

- O link público usa um **token**. Quem tiver o link vê o radar.
- Use `AGENT_KEY` forte e não compartilhe.
- Para produção, prefira HTTPS (Render já fornece).
- O `state.json` guarda token/config localmente no servidor (em `data/`).
