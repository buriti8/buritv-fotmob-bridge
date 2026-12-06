# buritv-fotmob-bridge

Puente a `fotmob.com` para BuriTV ([buritv_web](../buritv_web)), que alimenta la "agenda"
(qué partido está dando cada canal). La API de FotMob pide un header anti-bot (`x-mas`), pero
sus páginas ya traen los mismos datos en el HTML (`<script id="__NEXT_DATA__">`): el puente
baja la página con un GET normal y devuelve ese JSON. Sin navegador, usa ~30 MB de RAM y entra
de sobra en el plan free de Render (512 MB).

## Rutas

- `GET /health` → `{ ok: true }`, sin autenticación.
- `GET /api/data/tvguide?country=co` → guía de TV, igual que la API de FotMob (días agrupados
  por fecha UTC). Acepta `timezone=...` por compatibilidad, pero no cambia la respuesta.
- `GET /api/data/matches?ids=1,2,3` → `{ leagues: [{ matches: [{ id, status, home, away }] }] }`
  con el estado de esos partidos (en vivo, minuto, marcador), leído de la página de cada uno.
  Hasta 30 ids por pedido.

Todas salvo `/health` exigen el header `X-Bridge-Key` con el valor de `BRIDGE_KEY`; si no
coincide, `401`.

## Probar localmente

Solo hace falta Node 22 (no tiene dependencias):

```powershell
$env:BRIDGE_KEY="loquesea"
npm start
```

```powershell
curl -H "X-Bridge-Key: loquesea" "http://localhost:10000/api/data/tvguide?country=co"
```

## Con Docker (como se despliega en Render)

```powershell
docker build -t buritv-fotmob-bridge .
docker run --rm -p 10000:10000 --memory=512m --cpus=0.1 -e BRIDGE_KEY=loquesea buritv-fotmob-bridge
```

(`--memory=512m --cpus=0.1` son los límites del plan free de Render.)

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
de eso tarda en levantar. Mientras BuriTV lo esté consultando regularmente (hay
partidos en vivo) se mantiene despierto solo.
