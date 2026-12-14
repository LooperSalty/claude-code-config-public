//! mcp-lazy : proxy stdio paresseux pour serveurs MCP.
//!
//! Répond à `initialize`, `ping` et aux `*/list` depuis un cache disque, et ne
//! lance le vrai serveur qu'au premier message qui en a besoin (typiquement
//! `tools/call`). L'arbre de processus du serveur vit dans un Job Windows :
//! il meurt avec le proxy, sans orphelins.
//!
//! Usage : `mcp-lazy [--name NOM] -- commande [args...]`
//! `MCP_LAZY_DISABLE=1` désactive le cache (passage direct).

mod cache;
mod job;
mod logx;
mod spawn;

use cache::{Cache, LIST_METHODS};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

const INIT_ID: &str = "mcp-lazy:init";
const TOOLS_ID: &str = "mcp-lazy:tools";
const LEVEL_ID: &str = "mcp-lazy:level";
/// Sonde envoyée par Claude Code ≥ 2.1.3xx avant `initialize` (protocole 2026-07-28).
const DISCOVER: &str = "server/discover";
const PROBE_PREFIX: &str = "server/discover@";
const START_TIMEOUT: Duration = Duration::from_secs(180);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

enum Event {
    Client(Vec<u8>),
    ClientEof,
    Child(u64, Vec<u8>),
    ChildEof(u64),
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum Phase {
    /// Aucun serveur : on répond depuis le cache.
    Lazy,
    /// Serveur lancé, `initialize` interne en attente ; les messages client sont mis en file.
    Starting,
    /// Serveur actif : relais transparent dans les deux sens.
    Live,
}

struct Live {
    child: Child,
    /// Écritures vers le stdin du serveur, faites par un thread dédié (jamais bloquant ici).
    writer: Sender<Vec<u8>>,
    job: Option<job::Job>,
}

struct Proxy {
    name: String,
    command: Vec<String>,
    cache: Cache,
    bypass_cache: bool,
    /// `MCP_LAZY_TRACE=1` : journalise chaque message du client (diagnostic).
    trace: bool,
    tx: Sender<Event>,
    phase: Phase,
    live: Option<Live>,
    generation: u64,
    started_at: Instant,
    init_params: Option<Value>,
    client_initialized: bool,
    /// `logging/setLevel` reçu pendant le sommeil, rejoué au réveil.
    log_level: Option<Value>,
    buffer: Vec<Vec<u8>>,
    /// Requêtes client relayées au serveur : id JSON → méthode (vide si page suivante).
    pending: HashMap<String, String>,
}

fn parse(line: &[u8]) -> Option<Value> {
    serde_json::from_slice(line.trim_ascii()).ok()
}

fn method(msg: &Value) -> Option<&str> {
    msg.get("method")?.as_str()
}

fn request_id(msg: &Value) -> Option<&Value> {
    msg.get("id").filter(|id| !id.is_null())
}

/// Clé de cache d'une sonde `server/discover`, par version de protocole annoncée.
fn probe_key(msg: &Value) -> String {
    let protocol = msg
        .pointer("/params/_meta/io.modelcontextprotocol~1protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or("?");
    format!("{PROBE_PREFIX}{protocol}")
}

/// Éléments d'un message : le message lui-même, ou chaque élément d'un batch JSON-RPC.
fn items(msg: &Value) -> Vec<&Value> {
    match msg {
        Value::Array(list) => list.iter().collect(),
        single => vec![single],
    }
}

/// Thread d'écriture vers le serveur ; un échec équivaut à un serveur arrêté.
fn spawn_writer(mut stdin: ChildStdin, tx: Sender<Event>, generation: u64) -> Sender<Vec<u8>> {
    let (writer, lines) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || {
        for line in lines {
            if write_line(&mut stdin, &line).is_err() {
                let _ = tx.send(Event::ChildEof(generation));
                return;
            }
        }
    });
    writer
}

fn has_next_page(result: &Value) -> bool {
    result.get("nextCursor").is_some_and(|cursor| !cursor.is_null())
}

fn write_line<W: Write>(out: &mut W, line: &[u8]) -> std::io::Result<()> {
    out.write_all(line)?;
    if !line.ends_with(b"\n") {
        out.write_all(b"\n")?;
    }
    out.flush()
}

fn pump<R, F>(source: R, tx: Sender<Event>, on_line: F, on_eof: Event)
where
    R: Read + Send + 'static,
    F: Fn(Vec<u8>) -> Event + Send + 'static,
{
    thread::spawn(move || {
        let mut reader = BufReader::with_capacity(64 * 1024, source);
        loop {
            let mut line = Vec::new();
            match reader.read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx.send(on_line(line)).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = tx.send(on_eof);
    });
}

impl Proxy {
    fn run(&mut self, rx: Receiver<Event>) {
        loop {
            let event = if self.phase == Phase::Starting {
                let left = START_TIMEOUT.saturating_sub(self.started_at.elapsed());
                match rx.recv_timeout(left) {
                    Ok(event) => event,
                    Err(RecvTimeoutError::Timeout) => {
                        self.abort_start("délai de démarrage dépassé");
                        continue;
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            } else {
                match rx.recv() {
                    Ok(event) => event,
                    Err(_) => break,
                }
            };
            match event {
                Event::Client(line) => self.on_client(line),
                Event::ClientEof => break,
                Event::Child(generation, line) if generation == self.generation => self.on_child(line),
                Event::ChildEof(generation) if generation == self.generation => self.on_child_eof(),
                Event::Child(..) | Event::ChildEof(_) => {}
            }
        }
        self.shutdown();
    }

    // ---------- messages du client (Claude) ----------

    fn on_client(&mut self, line: Vec<u8>) {
        if line.trim_ascii().is_empty() {
            return;
        }
        if self.trace {
            let shown = &line[..line.len().min(400)];
            logx::log(&self.name, &format!("← client : {}", String::from_utf8_lossy(shown).trim_end()));
        }
        match self.phase {
            Phase::Live => self.forward_to_child(line),
            Phase::Starting => self.buffer.push(line),
            Phase::Lazy => self.on_client_lazy(line),
        }
    }

    fn on_client_lazy(&mut self, line: Vec<u8>) {
        let Some(msg) = parse(&line).filter(Value::is_object) else {
            return self.wake(line, "message non standard");
        };
        let Some(meth) = method(&msg).map(str::to_owned) else {
            return; // réponse du client alors qu'aucune requête serveur n'est en cours
        };
        let Some(id) = request_id(&msg).cloned() else {
            if meth == "notifications/initialized" {
                self.client_initialized = true;
            }
            return; // autres notifications : inutiles tant que le serveur dort
        };
        match meth.as_str() {
            "initialize" => self.on_initialize(line, &msg, &id),
            "ping" => self.reply(&id, json!({})),
            DISCOVER => match self.cache.probe(&probe_key(&msg)) {
                Some(response) if !self.bypass_cache => self.reply_cached(&id, response),
                _ => self.wake(line, DISCOVER),
            },
            "logging/setLevel" => {
                self.log_level = msg.get("params").cloned();
                self.reply(&id, json!({}));
            }
            list if LIST_METHODS.contains(&list) && msg.pointer("/params/cursor").is_none() => {
                match self.cache.lists.get(list).cloned() {
                    Some(result) if !self.bypass_cache => self.reply(&id, result),
                    _ => self.wake(line, list),
                }
            }
            other => self.wake(line, other),
        }
    }

    fn on_initialize(&mut self, line: Vec<u8>, msg: &Value, id: &Value) {
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
        let protocol = params.get("protocolVersion").and_then(Value::as_str).map(str::to_owned);
        self.init_params = Some(params);
        self.client_initialized = false;
        match self.cache.initialize_for(protocol.as_deref()) {
            Some(result) if !self.bypass_cache => {
                logx::log(&self.name, "initialize servi depuis le cache (serveur non lancé)");
                self.reply(id, result);
            }
            _ => self.start_passthrough(line),
        }
    }

    /// Démarrage différé : on initialise le serveur nous-mêmes puis on rejoue la file.
    fn wake(&mut self, first: Vec<u8>, reason: &str) {
        let Some(params) = self.init_params.clone() else {
            return self.start_passthrough(first);
        };
        self.buffer.push(first);
        if !self.spawn_child(reason) {
            return;
        }
        self.phase = Phase::Starting;
        self.started_at = Instant::now();
        self.send_child(&json!({"jsonrpc": "2.0", "id": INIT_ID, "method": "initialize", "params": params}));
    }

    /// Pas de cache exploitable : relais direct dès `initialize` (et remplissage du cache).
    fn start_passthrough(&mut self, first: Vec<u8>) {
        self.buffer.push(first);
        let reason = if self.init_params.is_some() { "cache absent ou protocole différent" } else { "message reçu avant initialize" };
        if !self.spawn_child(reason) {
            return;
        }
        self.phase = Phase::Live;
        self.flush_buffer();
    }

    fn flush_buffer(&mut self) {
        for line in std::mem::take(&mut self.buffer) {
            self.forward_to_child(line);
        }
    }

    fn forward_to_child(&mut self, line: Vec<u8>) {
        if let Some(msg) = parse(&line) {
            for item in items(&msg) {
                self.track_request(item);
            }
        }
        self.write_child(&line);
    }

    fn track_request(&mut self, item: &Value) {
        match (method(item), request_id(item)) {
            (Some(meth), Some(id)) => {
                if meth == "initialize" {
                    self.init_params = item.get("params").cloned();
                }
                let tag = if meth == DISCOVER {
                    probe_key(item)
                } else if item.pointer("/params/cursor").is_some() {
                    String::new()
                } else {
                    meth.to_owned()
                };
                self.pending.insert(id.to_string(), tag);
            }
            (Some("notifications/initialized"), None) => self.client_initialized = true,
            _ => {}
        }
    }

    // ---------- messages du serveur ----------

    fn on_child(&mut self, line: Vec<u8>) {
        if let Some(msg) = parse(&line) {
            if method(&msg).is_none() {
                match msg.get("id").and_then(Value::as_str) {
                    Some(INIT_ID) => return self.on_internal_init(&msg),
                    Some(TOOLS_ID) => return self.on_internal_tools(&msg),
                    Some(LEVEL_ID) => return,
                    _ => {}
                }
            }
            for item in items(&msg) {
                if method(item).is_some() {
                    continue; // requête ou notification du serveur : relais simple
                }
                let tag = item.get("id").and_then(|id| self.pending.remove(&id.to_string()));
                if let Some(tag) = tag {
                    self.snoop(&tag, item);
                }
            }
        }
        self.write_client(&line);
    }

    /// Mémorise les réponses `initialize` / `*/list` pour les prochaines sessions.
    fn snoop(&mut self, tag: &str, msg: &Value) {
        if tag.starts_with(PROBE_PREFIX) {
            // On mémorise aussi une erreur (« méthode inconnue ») : c'est la réponse attendue
            // d'un serveur ancien, et Claude enchaîne alors sur `initialize`.
            let response = match (msg.get("result"), msg.get("error")) {
                (Some(result), _) => json!({"result": result}),
                (None, Some(error)) => json!({"error": error}),
                (None, None) => return,
            };
            return self.cache.set_probe(tag, response);
        }
        let Some(result) = msg.get("result") else { return };
        if tag == "initialize" {
            let protocol = self.init_params.as_ref().and_then(|p| p.get("protocolVersion")).and_then(Value::as_str);
            self.cache.set_initialize(protocol, result.clone());
        } else if LIST_METHODS.contains(&tag) && !has_next_page(result) {
            self.cache.set_list(tag, result.clone());
        }
    }

    fn on_internal_init(&mut self, msg: &Value) {
        if self.phase != Phase::Starting {
            return;
        }
        let Some(result) = msg.get("result") else {
            let detail = msg.get("error").map(Value::to_string).unwrap_or_default();
            return self.abort_start(&format!("initialize refusé par le serveur : {detail}"));
        };
        let protocol = self.init_params.as_ref().and_then(|p| p.get("protocolVersion")).and_then(Value::as_str);
        self.cache.set_initialize(protocol, result.clone());
        if self.client_initialized {
            self.send_child(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));
        }
        if let Some(params) = self.log_level.take() {
            self.send_child(&json!({"jsonrpc": "2.0", "id": LEVEL_ID, "method": "logging/setLevel", "params": params}));
        }
        self.phase = Phase::Live;
        self.flush_buffer();
        if result.pointer("/capabilities/tools").is_some() {
            self.send_child(&json!({"jsonrpc": "2.0", "id": TOOLS_ID, "method": "tools/list", "params": {}}));
        }
    }

    /// Compare la vraie liste d'outils au cache ; prévient le client si elle a changé.
    fn on_internal_tools(&mut self, msg: &Value) {
        let Some(result) = msg.get("result").filter(|r| !has_next_page(r)) else { return };
        let previous = self.cache.lists.get("tools/list");
        let unchanged = previous == Some(result);
        let had_previous = previous.is_some();
        if unchanged {
            return;
        }
        self.cache.set_list("tools/list", result.clone());
        if had_previous {
            logx::log(&self.name, "liste d'outils modifiée : client notifié");
            let note = json!({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"});
            self.write_client(note.to_string().as_bytes());
        }
    }

    fn on_child_eof(&mut self) {
        let status = self.live.as_mut().and_then(|live| live.child.try_wait().ok().flatten());
        let detail = status.map_or_else(|| "flux fermé".to_owned(), |s| s.to_string());
        logx::log(&self.name, &format!("serveur arrêté ({detail})"));
        let why = format!("mcp-lazy : le serveur « {} » s'est arrêté ({detail})", self.name);
        self.kill_child();
        let in_flight: Vec<String> = self.pending.drain().map(|(id, _)| id).collect();
        for id in in_flight.iter().filter_map(|id| serde_json::from_str::<Value>(id).ok()) {
            self.reply_error(&id, &why);
        }
        self.fail_buffered(&why);
        self.phase = Phase::Lazy;
    }

    // ---------- cycle de vie du serveur ----------

    fn spawn_child(&mut self, reason: &str) -> bool {
        let mut child = match spawn::spawn(&self.command) {
            Ok(child) => child,
            Err(err) => {
                let why = format!("mcp-lazy : impossible de lancer « {} » : {err}", self.command[0]);
                logx::log(&self.name, &why);
                self.fail_buffered(&why);
                return false;
            }
        };
        // Le processus est créé suspendu : on l'enferme dans le Job avant qu'il ne lance quoi que ce soit.
        let job = job::Job::attach_and_resume(&child);
        if job.is_none() {
            logx::log(&self.name, "Job Object indisponible : des sous-processus pourraient survivre");
        }
        let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
            let _ = child.kill();
            self.fail_buffered("mcp-lazy : pipes du serveur indisponibles");
            return false;
        };
        self.generation += 1;
        let generation = self.generation;
        pump(stdout, self.tx.clone(), move |line| Event::Child(generation, line), Event::ChildEof(generation));
        let writer = spawn_writer(stdin, self.tx.clone(), generation);
        logx::log(&self.name, &format!("lancement réel (pid {}, déclencheur : {reason})", child.id()));
        self.live = Some(Live { child, writer, job });
        true
    }

    fn abort_start(&mut self, why: &str) {
        logx::log(&self.name, why);
        self.kill_child();
        self.fail_buffered(&format!("mcp-lazy : {why}"));
        self.phase = Phase::Lazy;
    }

    fn kill_child(&mut self) {
        self.generation += 1; // les lignes restantes de l'ancien processus seront ignorées
        if let Some(Live { mut child, writer, job }) = self.live.take() {
            drop(writer);
            let _ = child.kill();
            let _ = child.wait();
            drop(job); // ferme le Job : tue aussi les petits-enfants
        }
    }

    fn shutdown(&mut self) {
        let Some(Live { mut child, writer, job }) = self.live.take() else { return };
        drop(writer); // le thread vide sa file puis ferme stdin : arrêt propre possible
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        while Instant::now() < deadline && !matches!(child.try_wait(), Ok(Some(_))) {
            thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        drop(job);
    }

    // ---------- écriture ----------

    fn fail_buffered(&mut self, why: &str) {
        for line in std::mem::take(&mut self.buffer) {
            let Some(msg) = parse(&line) else { continue };
            for item in items(&msg) {
                if let (Some(_), Some(id)) = (method(item), request_id(item)) {
                    self.reply_error(id, why);
                }
            }
        }
    }

    fn reply(&mut self, id: &Value, result: Value) {
        let msg = json!({"jsonrpc": "2.0", "id": id, "result": result});
        self.write_client(msg.to_string().as_bytes());
    }

    /// Rejoue une réponse mise en cache (`{"result": …}` ou `{"error": …}`) avec l'id courant.
    fn reply_cached(&mut self, id: &Value, response: Value) {
        let mut msg = json!({"jsonrpc": "2.0", "id": id});
        if let (Some(target), Value::Object(fields)) = (msg.as_object_mut(), response) {
            target.extend(fields);
        }
        self.write_client(msg.to_string().as_bytes());
    }

    fn reply_error(&mut self, id: &Value, why: &str) {
        let msg = json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32603, "message": why}});
        self.write_client(msg.to_string().as_bytes());
    }

    fn write_client(&mut self, line: &[u8]) {
        let failed = write_line(&mut std::io::stdout().lock(), line).is_err();
        if failed {
            self.shutdown();
            std::process::exit(0);
        }
    }

    fn write_child(&mut self, line: &[u8]) {
        if let Some(live) = self.live.as_ref() {
            // Un échec d'écriture remonte en ChildEof via le thread d'écriture.
            let _ = live.writer.send(line.to_vec());
        }
    }

    fn send_child(&mut self, msg: &Value) {
        self.write_child(msg.to_string().as_bytes());
    }
}

fn parse_args(args: &[String]) -> (String, Vec<String>) {
    match args {
        [flag, name, rest @ ..] if flag == "--name" => {
            let command = rest.strip_prefix(&["--".to_owned()][..]).unwrap_or(rest);
            (name.clone(), command.to_vec())
        }
        [sep, rest @ ..] if sep == "--" => ("serveur".to_owned(), rest.to_vec()),
        _ => ("serveur".to_owned(), args.to_vec()),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (name, command) = parse_args(&args);
    if command.is_empty() {
        eprintln!("usage : mcp-lazy [--name NOM] -- commande [args...]");
        std::process::exit(2);
    }
    let (tx, rx) = mpsc::channel();
    pump(std::io::stdin(), tx.clone(), Event::Client, Event::ClientEof);
    let mut proxy = Proxy {
        cache: Cache::load(&name, &command),
        bypass_cache: std::env::var_os("MCP_LAZY_DISABLE").is_some(),
        trace: std::env::var_os("MCP_LAZY_TRACE").is_some(),
        name,
        command,
        tx,
        phase: Phase::Lazy,
        live: None,
        generation: 0,
        started_at: Instant::now(),
        init_params: None,
        client_initialized: false,
        log_level: None,
        buffer: Vec::new(),
        pending: HashMap::new(),
    };
    proxy.run(rx);
}
