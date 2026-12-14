# claude-relay

Proxy local qui permet à Claude Code (terminal **et** extension VS Code) de continuer à travailler quand la limite d'usage de l'abonnement Claude est atteinte, puis de rendre la main à Claude automatiquement au reset, **dans la même session**.

```
Claude Code (CLI / VS Code)
        │  ANTHROPIC_BASE_URL=http://127.0.0.1:3789
        ▼
   claude-relay ──► api.anthropic.com        (normal : transmis tel quel, OAuth compris)
        │
        └─ limite atteinte (429 « unified rejected ») ──► LLM gratuits (Mistral, NVIDIA, Kilo, LLM7…)
                                                        traduction Anthropic ⇄ OpenAI, outils, streaming
```

## Fonctionnement

1. **Normal** : chaque requête part telle quelle vers Anthropic. Le relais lit seulement les en-têtes `anthropic-ratelimit-unified-*`.
2. **Limite atteinte** : le 429 n'est pas renvoyé à Claude Code. Le relais note l'heure de reset (`…-5h-reset` / `…-7d-reset`) et sert la requête via la chaîne de modèles gratuits (`config.json` → `chains`). Si un provider renvoie 429/5xx, il passe au suivant.
3. **Pendant le relais** : Claude Code continue normalement (outils, fichiers, MCP). Chaque message du modèle de secours commence par `⚡ [Relais <provider/modèle>]`.
4. **Au reset** : la requête suivante repart vers Claude. Comme Claude Code renvoie tout l'historique à chaque requête, Claude retrouve le contexte complet, et le relais ajoute une **note de reprise** dans le prompt système pour qu'il vérifie le travail fait pendant son absence. S'il reprend au milieu d'une boucle d'outils lancée par le relais, le *thinking* est désactivé pour ce seul tour (sinon l'API refuserait la requête).
5. Session fermée entre-temps ? `claude --continue` (ou l'historique de VS Code) reprend avec tout le contexte : les transcripts sont locaux.

## Commandes

```
claude-relay status        qui répond en ce moment (Claude ou secours), providers, événements
claude-relay check         teste chaque modèle de secours
claude-relay mode fallback forcer le relais (test)   ·   claude-relay mode auto   (défaut)
claude-relay enable        brancher Claude Code (settings.json + hook SessionStart + démarrage Windows)
claude-relay disable       débrancher (connexion directe à Anthropic)
claude-relay keys          fichier des clés API : %USERPROFILE%\.claude-relay\.env
claude-relay logs 50       journal
```

## Ce que `enable` modifie

- `~/.claude/settings.json` → `env` :
  - `ANTHROPIC_BASE_URL=http://127.0.0.1:3789`
  - `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` — variable interne de Claude Code : sans elle, une URL personnalisée désactive l'outil Advisor, le catalogue de modèles servi, Remote Control… (vérifié dans les logs `--debug`). Le relais est transparent pour Anthropic, l'hypothèse est donc exacte.
  - `ENABLE_TOOL_SEARCH=true` — garde le chargement différé des outils MCP.
- un hook `SessionStart` → `claude-relay ensure` (redémarre le relais s'il est arrêté) ;
- `Démarrage\claude-relay.vbs` → lance le relais (superviseur avec redémarrage automatique) à l'ouverture de session.

L'extension VS Code lit le même `settings.json` : aucun réglage séparé n'est nécessaire.
Sauvegarde automatique : `~/.claude/settings.json.bak-claude-relay`.

## Fournisseurs gratuits

Sans clé : **Kilo Code** (`nemotron-3-super`, `laguna-s`, `kilo-auto/free`, 200 req/h par IP) et **LLM7** (`DeepSeek-V4-Flash`).
Avec clé (dans `~/.claude-relay/.env`), essayés en premier : Mistral (recommandé, FR), NVIDIA NIM, OpenRouter, Groq, Gemini (offre gratuite indisponible dans l'EEE).
Catalogue source : [mnfst/awesome-free-llm-apis](https://github.com/mnfst/awesome-free-llm-apis), cloné dans `~/tools/awesome-free-llm-apis` ; la skill `free-llm-apis` est installée dans `~/.claude/skills`.

Personnalisation : `~/.claude-relay/config.json` surcharge `config.json` (chaînes, modèles, port…).

## Sécurité

Écoute uniquement sur `127.0.0.1`. Refuse toute requête portant un en-tête `Origin` (navigateur), tout `Host` non local (anti DNS-rebinding), et les routes de contrôle `POST /relay/*` sans l'en-tête `x-claude-relay: 1`. Les en-têtes `Authorization` et les clés API ne sont jamais journalisés.

## Limites

- Les modèles gratuits sont nettement moins bons que Claude, d'où la note de reprise.
- Les images ne sont pas transmises au relais (modèles texte), sauf si l'étape de chaîne a `"vision": true`.
- Les outils serveur Anthropic (web search, advisor) ne sont pas disponibles pendant le relais.
- Si le relais est arrêté alors que Claude Code y est branché, Claude Code ne joint plus l'API : `claude-relay ensure` ou `claude-relay disable`.

## Tests

```
npm test
```
