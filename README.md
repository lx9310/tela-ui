# tela-ui

Tela console front-end (Node, zero deps). The UI reads `app/version.json` -> `repo`, fetches `https://raw.githubusercontent.com/lx9310/tela-ui/main/app/manifest.json`, verifies every file's SHA-256 and only then swaps files, then restarts itself.
