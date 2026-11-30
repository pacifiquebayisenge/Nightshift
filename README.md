# Night Shift

Een lokaal AI-softwareteam. Deze eerste versie bespreekt een idee met je, bewaart
een goedgekeurde productbrief en zet die om in tickets via een aparte worker.

## Op je Mac draaien

Gebruik Node.js 24 of nieuwer, installeer pnpm 10.34.9 en start Ollama. Kies een geïnstalleerd model.
De standaard is `qwen3.5:9b`. Gebruik dezelfde omgevingsvariabelen voor de webapp
en de worker als je die aanpast.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open http://127.0.0.1:3000. Start de planner in een tweede terminal vanuit
dezelfde repo.

```sh
pnpm worker
```

Maak een project, bespreek je idee met de Product Manager, pas de brief aan en
klik op **Start bouw**. De worker plant tickets en het projectlogboek toont wat
er gebeurd is. Laat één worker tegelijk draaien. Een onderbroken planning kan
na herstart opnieuw beginnen. Een mislukte planning kun je opnieuw klaarzetten
door de worker te starten met `pnpm worker --retry-failed`.

| Variabele | Standaard |
| --- | --- |
| `OLLAMA_URL` | `http://127.0.0.1:11434` |
| `OLLAMA_MODEL` | `qwen3.5:9b` |
| `NIGHT_SHIFT_DB` | `.night-shift/project.sqlite` |

Deze versie is bedoeld voor lokaal gebruik op loopback. De volgende bouwstap is
ticketuitvoering met een Git-workspace, QA en een lokale preview.
