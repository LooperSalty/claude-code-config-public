# Configuration Claude

Une configuration prête à l'emploi pour Claude Code dans le terminal, Claude Code dans VS Code et Claude Desktop. Les textes et les commandes sont en français.

```bash
git clone https://github.com/LooperSalty/claude-code-config-public.git
cd claude-code-config-public
node configurer.mjs --simulation   # montre ce qui va changer
node configurer.mjs                # installe
```

Prérequis, options, retour en arrière : **[INSTALL.md](INSTALL.md)**.

## Contenu

| Élément | Rôle |
|---|---|
| `configurer.mjs` | Installe le tout dans les trois clients, avec sauvegarde et simulation |
| `settings.json` | Réglages et liste des plugins |
| `mcp-servers.json` | Serveurs MCP, et le client qui reçoit chacun |
| `clients/vscode.json` | Réglages de l'extension VS Code |
| `claude-home/` | Instructions globales, règles, commande `/atelier`, skills, workflows |
| `claude-mods/` | Plugins : `agent-link` (agents qui se coordonnent, relais de session), `eco-router` (petites tâches confiées à des modèles moins chers), `pytorch-helper`, `threejs-snippets`, `jupyter-tools` |
| `tools/mcp-lazy/` | Lanceur en Rust : un serveur MCP ne démarre qu'à son premier appel |
| `tools/claude-relay/` | Relais local vers des modèles gratuits quand la limite d'usage est atteinte |
| `tools/atelier/` | Banc d'essai des workflows « Atelier » |

### Seulement les plugins

```bash
claude plugin marketplace add LooperSalty/claude-code-config-public
claude plugin install eco-router@looper-mods
```

### L'Atelier

`/atelier` mène un projet de l'idée à la recette avec des agents : cadrage, architecture, plan, réalisation, revue, recette. Voir [son README](claude-home/workflows/README.md).

## Avant d'installer

- Lis `settings.json` : il active une trentaine de plugins de dépôts tiers, qui suivent leur dernière version. Retire ceux dont tu ne veux pas.
- Aucune autorisation automatique n'est donnée à Claude : c'est à toi de choisir ce qu'il peut faire sans demander.
- Ton `~/.claude/CLAUDE.md` est remplacé, après sauvegarde.

## Tests

```bash
node --test tools/configurer/configurer.test.mjs
```

## Licence

[MIT](LICENSE). Les règles de `claude-home/rules/` viennent d'un autre projet : voir [THIRD_PARTY.md](THIRD_PARTY.md).
