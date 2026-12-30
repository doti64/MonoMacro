//! One WebSocket connection. A task keeps it alive and collects messages
//! while the macro does other things.

use crate::net::{cause, shown};
use futures_util::{SinkExt, StreamExt};
use monomacro_core::modules::MAX_TEXT;
use parking_lot::Mutex;
use reqwest::header::HeaderMap;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::{connect_async_with_config, MaybeTlsStream, WebSocketStream};
use url::Url;

type Stream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Messages that the macro has not picked up yet.
const MAX_WAITING: usize = 1000;
const MAX_WAITING_BYTES: usize = 4 * MAX_TEXT;
const PING: Duration = Duration::from_secs(30);
/// Without any sign of life for this long, the connection counts as lost.
const SILENCE: Duration = Duration::from_secs(90);
const SEND_PATIENCE: Duration = Duration::from_secs(30);
const CLOSE_PATIENCE: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Inbox {
    messages: VecDeque<String>,
    bytes: usize,
    missed: u64,
    closed: Option<String>,
}

#[derive(Default)]
struct Shared {
    inbox: Mutex<Inbox>,
    news: Notify,
}

impl Shared {
    fn push(&self, text: &str) {
        let mut inbox = self.inbox.lock();
        inbox.bytes += text.len();
        inbox.messages.push_back(text.to_owned());
        while inbox.messages.len() > MAX_WAITING || inbox.bytes > MAX_WAITING_BYTES {
            let Some(old) = inbox.messages.pop_front() else { break };
            inbox.bytes -= old.len();
            inbox.missed += 1;
        }
        drop(inbox);
        self.news.notify_one();
    }

    fn closed(&self, reason: String) {
        self.inbox.lock().closed.get_or_insert(reason);
        self.news.notify_one();
    }
}

enum Command {
    Send(String, oneshot::Sender<Result<(), String>>),
    Close,
}

pub struct Socket {
    commands: mpsc::Sender<Command>,
    shared: Arc<Shared>,
    task: tokio::sync::Mutex<JoinHandle<()>>,
}

fn explain(e: &Error) -> String {
    match e {
        Error::Http(response) => format!("the server answered {}", response.status()),
        e => cause(e),
    }
}

async fn serve(mut stream: Stream, mut commands: mpsc::Receiver<Command>, shared: Arc<Shared>) {
    let mut heard = Instant::now();
    let mut ping = tokio::time::interval(PING);
    let reason = loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(Command::Send(text, done)) => {
                    let result = timeout(SEND_PATIENCE, stream.send(Message::text(text))).await;
                    let result = result.map_or_else(|_| Err("the server does not accept data".to_owned()), |r| r.map_err(|e| explain(&e)));
                    let lost = result.clone().err();
                    let _ = done.send(result);
                    if let Some(reason) = lost {
                        break reason;
                    }
                }
                Some(Command::Close) | None => {
                    let goodbye = async {
                        if stream.close(None).await.is_ok() {
                            while let Some(Ok(_)) = stream.next().await {}
                        }
                    };
                    let _ = timeout(CLOSE_PATIENCE, goodbye).await;
                    break "it was closed".into();
                }
            },
            message = stream.next() => {
                heard = Instant::now();
                match message {
                    Some(Ok(Message::Text(text))) => shared.push(&text),
                    Some(Ok(Message::Binary(_))) => shared.inbox.lock().missed += 1,
                    Some(Ok(Message::Close(frame))) => {
                        let why = frame.map(|f| format!(" ({} {})", u16::from(f.code), f.reason)).unwrap_or_default();
                        shared.closed(format!("the server closed it{}", why.replace(" )", ")")));
                    }
                    // Pings are answered automatically.
                    Some(Ok(_)) => {}
                    Some(Err(e)) => break explain(&e),
                    None => break "the server closed it".into(),
                }
            },
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE {
                    break "the server does not respond any more".into();
                }
                if !matches!(timeout(SEND_PATIENCE, stream.send(Message::Ping(Default::default()))).await, Ok(Ok(()))) {
                    break "the connection was lost".into();
                }
            }
        }
    };
    shared.closed(reason);
}

impl Socket {
    pub async fn open(url: &Url, headers: HeaderMap) -> Result<Socket, String> {
        let failed = |e: Error| format!("Could not connect to {}: {}.", shown(url), explain(&e));
        let mut request = url.as_str().into_client_request().map_err(failed)?;
        request.headers_mut().extend(headers);
        let limits = WebSocketConfig::default().max_message_size(Some(MAX_TEXT)).max_frame_size(Some(MAX_TEXT)).read_buffer_size(16 * 1024);
        let (stream, _) = connect_async_with_config(request, Some(limits), true).await.map_err(failed)?;
        let (commands, receiver) = mpsc::channel(1);
        let shared = Arc::new(Shared::default());
        let task = tokio::spawn(serve(stream, receiver, shared.clone()));
        Ok(Socket { commands, shared, task: task.into() })
    }

    fn lost(&self, name: &str) -> String {
        let inbox = self.shared.inbox.lock();
        format!("The WebSocket \"{name}\" is closed: {}.", inbox.closed.as_deref().unwrap_or("the connection was lost"))
    }

    pub async fn send(&self, name: &str, text: String) -> Result<(), String> {
        if self.shared.inbox.lock().closed.is_some() {
            return Err(self.lost(name));
        }
        let (done, result) = oneshot::channel();
        if self.commands.send(Command::Send(text, done)).await.is_err() {
            return Err(self.lost(name));
        }
        match result.await {
            Ok(result) => result.map_err(|e| format!("Could not send to \"{name}\": {e}.")),
            Err(_) => Err(self.lost(name)),
        }
    }

    /// The oldest message and how many were dropped before it.
    pub async fn receive(&self, name: &str) -> Result<(String, u64), String> {
        loop {
            {
                let mut inbox = self.shared.inbox.lock();
                if let Some(text) = inbox.messages.pop_front() {
                    inbox.bytes -= text.len();
                    // Several tasks may wait here, but news wakes only one of them.
                    if !inbox.messages.is_empty() {
                        self.shared.news.notify_one();
                    }
                    return Ok((text, std::mem::take(&mut inbox.missed)));
                }
                if inbox.closed.is_some() {
                    drop(inbox);
                    self.shared.news.notify_one();
                    return Err(self.lost(name));
                }
            }
            // Remembers news from before this call.
            self.shared.news.notified().await;
        }
    }

    pub async fn close(&self) {
        let _ = self.commands.send(Command::Close).await;
        let mut task = self.task.lock().await;
        if !task.is_finished() {
            let _ = timeout(CLOSE_PATIENCE + Duration::from_secs(1), &mut *task).await;
        }
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        self.task.get_mut().abort();
    }
}
