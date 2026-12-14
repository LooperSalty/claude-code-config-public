# eco-router

Mod Claude Code qui économise des tokens en déléguant automatiquement les sous-tâches aux modèles moins chers.

- **Agents** : `eco-router:scout` (Haiku, lecture seule : recherche, lecture, résumé) et `eco-router:worker` (Sonnet : implémentation routinière, tests, docs, scripts).
- **Routage auto** : un spawn `general-purpose`, `claude` ou `Explore` sans modèle explicite est classé par mots-clés (FR/EN). Les cas ambigus peuvent passer par un mini-appel Haiku. La tâche part alors sur Haiku ou Sonnet. Jamais pour un fork, un teammate, une reprise, un workflow ou un type d'agent d'un autre plugin, et jamais vers un modèle plus cher que le parent.
- **Consigne système** : une courte section demande au modèle principal de déléguer et de garder pour lui le raisonnement complexe.
- **Outil `quick`** : micro-tâche textuelle sur Haiku (reformuler, classer, extraire, résumer) sans lancer d'agent.
- **Suivi** : ligne de statut `💸 éco: N→haiku M→sonnet`. `/eco` affiche les stats de la session et le cumul.

## Commandes

- `/eco` : stats et mode
- `/eco off | equilibre | max-eco` : change le mode (`equilibre` par défaut)
- `/eco llm on | off` : classement LLM des tâches ambiguës
- `/eco reset` : remet les stats à zéro
