# ArdiSafe v2 — Backend Completo

## Architettura

```
┌─────────────┐    ┌──────────────────┐    ┌─────────┐
│ Sensori     │───▶│ zigbee2mqtt      │───▶│  MQTT   │
│ Zigbee      │    │ :8080            │    │  Broker │
└─────────────┘    └──────────────────┘    └────┬────┘
                                                │
                        ┌───────────────────────┼───────────────────────┐
                        │                       │                       │
                   ┌────▼─────┐          ┌──────▼──────┐        ┌──────▼──────┐
                   │  API     │          │  Pairing    │        │  MongoDB    │
                   │  :3000   │          │  :3001      │        │  :27017     │
                   └────┬─────┘          └─────────────┘        └─────────────┘
                        │
              ┌─────────┴──────────┐
              │                    │
        ┌─────▼──────┐    ┌───────▼──────┐
        │    Auth    │    │   Building   │
        │   :3010    │    │    :3020     │
        └────────────┘    └─────────────┘
                │
        ┌───────▼────────┐
        │   Frontend     │
        │    :8088       │
        └────────────────┘
```

## Avvio su Windows (con ConBee II)

```powershell
# Avvia tutto con un solo comando:
.\start.ps1
```

## Avvio manuale

```powershell
# 1. Carica driver ConBee II
wsl -d docker-desktop sh -c "modprobe cdc_acm"

# 2. Collega ConBee II (modifica 1-1 con il tuo BUSID da: usbipd list)
usbipd attach --wsl --busid 1-1

# 3. Avvia i container
docker compose up -d
```

## Servizi e porte

| Servizio          | Porta | Descrizione                          |
|-------------------|-------|--------------------------------------|
| Dashboard         | 8088  | Frontend ArdiSafe                    |
| Zigbee2MQTT       | 8080  | Interfaccia Zigbee                   |
| Auth Service      | 3010  | Login, utenti, ruoli                 |
| Building Service  | 3020  | Edifici, piani, stanze               |
| API               | 3000  | Sensori, attuatori, dashboard config |
| Pairing Service   | 3001  | Pairing device Zigbee                |
| MongoDB           | 27017 | Database                             |
| MQTT Broker       | 1883  | Broker MQTT interno                  |

## Credenziali default

- **Admin**: `admin` / `admin123`
- **MongoDB**: `admin` / `password`

⚠️ Cambia le password in produzione!

## API principali

### Auth Service (:3010)
```
POST /auth/login              → { username, password } → JWT token
GET  /auth/me                 → profilo utente (con token)
GET  /auth/users              → lista utenti (admin)
POST /auth/users              → crea utente (admin)
PATCH /auth/users/:id/scope   → assegna edificio/piano/stanza
GET  /auth/audit              → log operazioni (admin)
PATCH /auth/config            → configura soglie sistema (admin)
```

### Building Service (:3020)
```
GET    /buildings              → lista edifici
POST   /buildings              → crea edificio (admin)
POST   /buildings/:id/image    → carica planimetria
GET    /buildings/:id/floors   → piani edificio
POST   /buildings/:bId/floors  → crea piano (admin)
POST   /floors/:id/image       → carica planimetria piano
GET    /floors/:id/rooms       → stanze piano
POST   /floors/:fId/rooms      → crea stanza (admin)
POST   /rooms/:id/image        → carica immagine stanza
```

### API (:3000)
```
GET    /devices                → lista device (filtrata per scope)
PATCH  /devices/:id            → modifica device
PATCH  /devices/:id/placement  → posiziona su mappa (x, y)
GET    /devices/:id/latest     → ultima lettura
GET    /devices/:id/readings   → storico
POST   /devices/:id/on         → accendi (solo attuatori)
POST   /devices/:id/off        → spegni (solo attuatori)
POST   /devices/:id/command    → comando custom
GET    /status/sensors         → stato sensori (online/down)
GET    /dashboard/config       → config dashboard personale
PUT    /dashboard/config       → salva config dashboard
```

### Pairing Service (:3001)
```
POST  /pairing/start                          → attiva pairing (admin)
POST  /pairing/stop                           → disattiva pairing (admin)
GET   /pairing/status                         → stato pairing
GET   /pairing/devices                        → tutti i device
PATCH /pairing/devices/:ieee/rename           → rinomina
PATCH /pairing/devices/:ieee/kind             → sensor/actuator
PATCH /pairing/devices/:ieee/assign           → assegna stanza/piano/edificio
PATCH /pairing/devices/:ieee/buttons          → configura pulsanti
GET   /pairing/devices/:ieee/data             → ultima lettura
```

## Struttura scope utente

Gli utenti hanno uno **scope** che determina cosa vedono:

```json
// Admin → tutto
{ "scope": null, "role": "admin" }

// Utente con accesso all'edificio 1
{ "scope": { "type": "building", "id": "64f..." } }

// Utente con accesso solo al piano
{ "scope": { "type": "floor", "id": "64f..." } }

// Utente con accesso solo alla stanza
{ "scope": { "type": "room", "id": "64f..." } }
```

## Comandi utili

```bash
# Vedi i log di un servizio
docker compose logs -f auth-service
docker compose logs -f api

# Ricostruisci un solo servizio
docker compose up -d --build auth-service

# Ferma tutto
docker compose down

# Ferma e resetta il database (⚠️ cancella i dati!)
docker compose down -v
```
