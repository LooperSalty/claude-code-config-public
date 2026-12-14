# Installer la configuration Claude

Un seul script, `configurer.mjs`, règle Claude dans le **terminal**, dans **VS Code** et dans **Claude Desktop**.

| Client | Ce que le script règle |
|---|---|
| Terminal | `~/.claude` : réglages, instructions, règles, commandes, skills, workflows, plugins et serveurs MCP |
| VS Code | Extension Claude Code et ses réglages. Elle lit aussi `~/.claude`, donc tout ce qui précède |
| Claude Desktop | Serveurs MCP des conversations. L'onglet Code lit aussi `~/.claude` |

## 1. Préparer (environ 5 min)

Il faut Git, Node.js 22 ou plus récent, et au moins un des trois clients. Sous Windows, dans PowerShell :

```powershell
winget install Git.Git OpenJS.NodeJS.LTS
winget install Microsoft.VisualStudioCode Anthropic.Claude   # VS Code et Claude Desktop, si tu les veux
irm https://claude.ai/install.ps1 | iex                  # Claude Code
```

Sous macOS ou Linux, installe les mêmes outils avec ton gestionnaire de paquets, puis Claude Code avec `curl -fsSL https://claude.ai/install.sh | bash`.

Ferme puis rouvre le terminal, lance `claude` une fois pour te connecter, et ouvre Claude Desktop une fois si tu l'utilises.

## 2. Récupérer le dépôt

```bash
git clone https://github.com/LooperSalty/claude-code-config-public.git
cd claude-code-config-public
```

## 3. Regarder, puis installer

```bash
node configurer.mjs --simulation   # montre ce qui va changer, sans rien modifier
node configurer.mjs                # installe
```

Ensuite, redémarre Claude Code, recharge VS Code, et quitte complètement Claude Desktop avant de le rouvrir.

| Option | Effet |
|---|---|
| `--simulation` | N'écrit rien et n'installe rien |
| `--avec-skills` | Ajoute les skills de `claude-home/skills-sources.json`, pris dans leurs dépôts d'origine |
| `--sans-plugins` | N'installe pas les plugins |
| `--sans-mcp` | N'ajoute pas les serveurs MCP |
| `--cible=code,vscode,desktop` | Ne règle que ces clients. `~/.claude`, commun à tous, est toujours mis à jour |

## 4. Clés facultatives

Les serveurs MCP qui demandent une clé sont ignorés tant qu'elle manque ; le script te dit laquelle.

1. Copie `.env.example` en `.env` et remplis les lignes utiles. Git ignore ce fichier.
2. Relance `node configurer.mjs`.

Les clés sont alors copiées dans la configuration de Claude sur ta machine, en clair.

## 5. Vérifier

```bash
claude plugin list
claude mcp list
```

- **VS Code** : ouvre le panneau Claude Code, tape `/` et cherche une commande du dépôt, par exemple `/atelier`.
- **Claude Desktop** : Réglages → Développeur affiche les serveurs MCP ajoutés.

## Mettre à jour

```bash
git pull
node configurer.mjs
```

## Ce que le script fait de tes fichiers

- **`settings.json`** : le dépôt l'emporte sur les réglages en commun. Tes autres réglages restent.
- **Instructions, règles, commandes, skills** : un fichier du même nom est remplacé. Les autres restent. Ton `CLAUDE.md` global est donc remplacé.
- **VS Code et Claude Desktop** : seuls les réglages manquants sont ajoutés.
- **Sauvegarde** : chaque fichier remplacé est d'abord copié dans `~/.claude/sauvegardes/<date>/`.

## Revenir en arrière

1. Recopie les fichiers depuis `~/.claude/sauvegardes/<date>/` vers leur emplacement d'origine.
2. Retire un plugin avec `claude plugin uninstall <nom>` et un serveur avec `claude mcp remove --scope user <nom>`.

## En cas de problème

| Message | Solution |
|---|---|
| `Claude Code absent` | Installe Claude Code, rouvre le terminal, relance |
| `commande « code » absente` | Dans VS Code, Ctrl+Maj+P, puis « Shell Command: Install 'code' command in PATH » (macOS). Sous Windows, réinstalle VS Code en cochant « Ajouter à PATH » |
| `Claude Desktop absent ou jamais ouvert` | Ouvre l'application une fois, puis relance |
| `laissé tel quel` | Ce fichier contient une erreur de syntaxe : corrige-la, puis relance. Rien n'a été écrasé |
| Un plugin en échec | Relance : les plugins déjà installés sont sautés |

Les plugins et les skills viennent de dépôts tiers et suivent leur dernière version. Retire de `settings.json` ceux que tu ne veux pas avant de lancer le script.
