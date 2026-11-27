# Externí hlídání výpadku

`scripts/uptime-check.mjs` (čistý Node 18+) kontroluje `GET {RADIO_URL}/api/radio/status`:
HTTP 200, `broadcasting: true` a `nowPlaying.startedAt` není starší než 10 min.
Při chybě pošle zprávu na Discord webhook, exit code 1. Hlásí přechod OK→chyba,
znovu po 60 min trvání a „obnoveno“ při návratu. Spouštěj ho **mimo** server rádia.

Env: `RADIO_URL` (výchozí `https://radio.filmos.vip`), `ALERT_WEBHOOK_URL`,
`MAX_AGE_MIN` (10), `REPEAT_MIN` (60), `UPTIME_STATE_FILE` (výchozí v tmp složce).

## Cron (každé 2 minuty)

```
*/2 * * * * ALERT_WEBHOOK_URL='https://discord.com/api/webhooks/…' UPTIME_STATE_FILE=$HOME/.miss-radio-uptime.json /usr/bin/node /cesta/scripts/uptime-check.mjs >/dev/null 2>&1
```

## GitHub Actions (příklad, ulož jako `.github/workflows/uptime.yml` v jiném repu)

Pozor: stav se mezi běhy neuchová, takže bez cache hlásí každý běh při chybě znovu.
Proto je v příkladu `actions/cache` na stavový soubor.

```yaml
name: uptime
on:
  schedule:
    - cron: "*/5 * * * *"
  workflow_dispatch:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@v4
        with:
          path: uptime-state.json
          key: uptime-state-${{ github.run_id }}
          restore-keys: uptime-state-
      - run: node scripts/uptime-check.mjs
        env:
          ALERT_WEBHOOK_URL: ${{ secrets.ALERT_WEBHOOK_URL }}
          UPTIME_STATE_FILE: uptime-state.json
```

# Zálohy dat (poznámka k nasazení)

Uptime hlídání výše je mimo server; zálohy naopak dělá rádio samo: plánovač v broadcasteru
(`src/lib/backup-scheduler.ts`, registrace ve startu `src/broadcaster/server.ts`) denně po 04:00
pražského času uloží `backups/miss-radio-backup-<datum>-<čas>.tar.gz` (metadata bez audia a bez tajemství,
posledních 7). Env: `RADIO_BACKUP=0` vypne, `RADIO_BACKUP_HOUR`, `RADIO_BACKUP_KEEP`. Chyba → Discord alert
(`DISCORD_WEBHOOK_URL`). Na serveru nic neinstaluj a nenastavuj cron — logika je v `dist/broadcaster.cjs`.

Záloha na stejném disku nechrání před ztrátou serveru: občas ji stáhni z panelu (Files → backups/ → Download)
a vyzkoušej `node scripts/restore.mjs <archiv> --verify` lokálně. `.env.local` v záloze NENÍ — drž si ho zvlášť.
