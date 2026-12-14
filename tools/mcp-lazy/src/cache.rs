//! Cache disque des réponses `initialize` et `*/list` d'un serveur MCP.

use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;

/// Méthodes de listing servies depuis le cache tant que le serveur dort.
pub const LIST_METHODS: [&str; 4] = [
    "tools/list",
    "prompts/list",
    "resources/list",
    "resources/templates/list",
];

pub struct Cache {
    path: PathBuf,
    key: String,
    protocol: Option<String>,
    initialize: Option<Value>,
    pub lists: Map<String, Value>,
    /// Réponses complètes (`result` ou `error`) aux sondes comme `server/discover@<protocole>`.
    probes: Map<String, Value>,
}

/// Dossier de travail : `%USERPROFILE%\.claude\mcp-lazy`.
pub fn base_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".claude")
        .join("mcp-lazy")
}

fn fnv1a(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn sanitize(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

impl Cache {
    /// Charge le cache associé à ce nom + cette commande (ignoré si la commande a changé).
    pub fn load(name: &str, command: &[String]) -> Cache {
        let key = format!("{:016x}", fnv1a(&command.join("\u{0}")));
        let path = base_dir()
            .join("cache")
            .join(format!("{}-{}.json", sanitize(name), &key[..8]));
        let stored = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .filter(|v| v.get("key").and_then(Value::as_str) == Some(key.as_str()));
        let field = |name: &str| stored.as_ref().and_then(|v| v.get(name)).cloned();
        Cache {
            protocol: field("protocol").and_then(|p| p.as_str().map(str::to_owned)),
            initialize: field("initialize").filter(Value::is_object),
            lists: match field("lists") {
                Some(Value::Object(map)) => map,
                _ => Map::new(),
            },
            probes: match field("probes") {
                Some(Value::Object(map)) => map,
                _ => Map::new(),
            },
            path,
            key,
        }
    }

    /// Réponse `initialize` en cache, seulement si le client demande la même version du protocole.
    pub fn initialize_for(&self, protocol: Option<&str>) -> Option<Value> {
        if self.protocol.as_deref() == protocol {
            self.initialize.clone()
        } else {
            None
        }
    }

    pub fn set_initialize(&mut self, protocol: Option<&str>, result: Value) {
        self.protocol = protocol.map(str::to_owned);
        self.initialize = Some(result);
        self.save();
    }

    pub fn set_list(&mut self, method: &str, result: Value) {
        self.lists.insert(method.to_owned(), result);
        self.save();
    }

    pub fn probe(&self, key: &str) -> Option<Value> {
        self.probes.get(key).cloned()
    }

    pub fn set_probe(&mut self, key: &str, response: Value) {
        self.probes.insert(key.to_owned(), response);
        self.save();
    }

    fn save(&self) {
        let doc = json!({
            "key": self.key,
            "protocol": self.protocol,
            "initialize": self.initialize,
            "lists": self.lists,
            "probes": self.probes,
        });
        let Ok(bytes) = serde_json::to_vec_pretty(&doc) else { return };
        if let Some(dir) = self.path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let tmp = self.path.with_extension(format!("{}.tmp", std::process::id()));
        if fs::write(&tmp, bytes).is_ok() && fs::rename(&tmp, &self.path).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }
}
