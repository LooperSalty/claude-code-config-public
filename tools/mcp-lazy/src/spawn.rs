//! Lancement du vrai serveur : résolution PATH/PATHEXT (npx → npx.cmd, uvx → uvx.exe).

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

fn resolve(program: &str) -> PathBuf {
    let path = Path::new(program);
    let extensions: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
        .split(';')
        .filter(|ext| !ext.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    // « python3.11 » n'a pas d'extension exécutable : on le cherche quand même dans PATH.
    let has_exec_extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| extensions.contains(&format!(".{}", ext.to_ascii_lowercase())));
    if path.components().count() > 1 || has_exec_extension {
        return path.to_path_buf();
    }
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .flat_map(|dir| extensions.iter().map(move |ext| dir.join(format!("{program}{ext}"))))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| path.to_path_buf())
}

/// Lance la commande avec stdin/stdout en pipe ; stderr hérité (journal du client MCP).
/// Sous Windows le processus naît suspendu : `Job::attach_and_resume` le relance.
pub fn spawn(command: &[String]) -> std::io::Result<Child> {
    let mut cmd = Command::new(resolve(&command[0]));
    cmd.args(&command[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_SUSPENDED: u32 = 0x0000_0004;
        cmd.creation_flags(CREATE_SUSPENDED);
    }
    cmd.spawn()
}
