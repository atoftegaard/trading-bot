# Backup af hemmeligheder

`secrets.tar.gpg` er en krypteret backup af den fil, der ikke ligger i git:

- `backend/.env`: Saxo-nøgler og tokens, News API-nøgle og Anthropic-nøgle

Den er krypteret med en adgangskode (AES256). Adgangskoden ligger ikke i repoet. Uden den kan backup'en ikke åbnes.

## Gendan

Kør i PowerShell fra roden af repoet. Du bliver bedt om adgangskoden, og den nuværende `backend/.env` bliver overskrevet:

```powershell
& "C:\Program Files\Git\usr\bin\gpg.exe" -o secrets.tar -d backup/secrets.tar.gpg; tar -xf secrets.tar; Remove-Item secrets.tar
```

## Opdater

Når en hemmelighed ændres (fx når Saxo-tokenet fornyes), så lav en ny backup fra roden af repoet. Du bliver bedt om adgangskoden to gange. Brug den samme som før, så du kun skal huske én:

```powershell
tar -cf secrets.tar backend/.env; & "C:\Program Files\Git\usr\bin\gpg.exe" --symmetric --cipher-algo AES256 --yes -o backup/secrets.tar.gpg secrets.tar; Remove-Item secrets.tar
```

Commit og push derefter `backup/secrets.tar.gpg`.

Databasen `backend/trading-bot.db` er ikke med: den indeholder kun demo- og paper-data og genskabes automatisk.
