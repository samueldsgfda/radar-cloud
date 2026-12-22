# Deploy rápido (URL fixa .com)

## Opção A — Render (mais simples)

1. Suba esta pasta `cloud/` para um repo no GitHub.
2. Render -> New Web Service -> selecione o repo.
3. Build: `npm install` | Start: `npm start`
4. Env vars:
   - `AGENT_KEY` = (senha longa)
   - `PUBLIC_BASE_URL` = `https://radar.seudominio.com`
5. Adicione o domínio custom no Render e aponte o DNS (CNAME).
6. No app local: configure a mesma URL + AGENT_KEY e ative o envio.

## Opção B — VPS (Docker)

```bash
docker build -t zerobypass-radar .
docker run -d --restart unless-stopped -p 3000:3000 \
  -e AGENT_KEY="SUA_CHAVE_FORTE" \
  -e PUBLIC_BASE_URL="https://radar.seudominio.com" \
  -v $(pwd)/data:/app/data \
  --name zerobypass-radar zerobypass-radar
```

Depois coloque Nginx/Caddy na frente com HTTPS e domínio.
