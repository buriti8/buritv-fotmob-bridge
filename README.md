# buritv-fotmob-bridge

Puente que scrapea `fotmob.com` con un Chromium headless (Puppeteer) para esquivar su
protección anti-bot (`x-mas`), y expone el resultado con la misma forma de URL que la API
real de FotMob. Usado por [BuriTV](../buritv_web) para alimentar la "agenda" (qué partido está
dando cada canal).

## Rutas

- `GET /health` → `{ ok: true }`, sin autenticación.
- `GET /api/data/tvguide?country=co` → guía de TV (sin horario local).
- `GET /api/data/tvguide?country=co&timezone=America/Bogota` → guía de TV (con horario local;
  trae partidos nocturnos que la variante sin `timezone` pierde por el corte a las 00:00 UTC).
- `GET /api/data/matches?date=...&timezone=...` → estado de los partidos de hoy (el `date` se
  ignora, siempre se consulta "hoy" desde la home de FotMob, que ya incluye madrugada).

Todas salvo `/health` exigen el header `X-Bridge-Key` con el valor de `BRIDGE_KEY`; si no
coincide, `401`.

## Probar localmente

Necesitás Chrome o Chromium instalado. Con Chrome de Windows, por ejemplo:

```powershell
$env:PUPPETEER_EXECUTABLE_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:BRIDGE_KEY="loquesea"
npm install
npm start
```

```powershell
curl -H "X-Bridge-Key: loquesea" "http://localhost:10000/api/data/tvguide?country=co"
```

## Con Docker (como se despliega en Render)

```powershell
docker build -t buritv-fotmob-bridge .
docker run --rm -p 10000:10000 -e BRIDGE_KEY=loquesea buritv-fotmob-bridge
```

## Desplegar en Render

1. Subí esta carpeta a un repo de GitHub (propio, no hace falta que sea público).
2. En Render: **New → Blueprint**, apuntá al repo — `render.yaml` ya define el servicio
   (Docker, plan free) y genera un `BRIDGE_KEY` solo. Si preferís crearlo a mano: **New → Web
   Service**, entorno **Docker**, y agregá la variable de entorno `BRIDGE_KEY` vos mismo.
3. Una vez desplegado, copiá la URL que te da Render (`https://buritv-fotmob-bridge-xxxx.onrender.com`)
   y el valor de `BRIDGE_KEY` (Dashboard → Environment).
4. En BuriTV (`buritv_web`), configurá esas dos variables de entorno:
   - `FOTMOB_BRIDGE_URL=https://buritv-fotmob-bridge-xxxx.onrender.com/api/data`
   - `FOTMOB_BRIDGE_KEY=<el mismo BRIDGE_KEY>`

El plan free de Render duerme el servicio tras ~15 min sin tráfico; el primer pedido después
de eso tarda 30-50 s en levantar. Mientras BuriTV lo esté consultando regularmente (hay
partidos en vivo) se mantiene despierto solo.
