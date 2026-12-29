mod common;
use common::{result, value, Bench};
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::picture::Picture;
use serde_json::{json, Value as Json};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use url::Url;

const SECRET: &str = "S3cretToken";

/// What the server says next: status line, headers and body. "hang" and "drop" do that instead.
type Script = Arc<Mutex<VecDeque<(&'static str, &'static str, &'static str)>>>;
type Requests = Arc<Mutex<Vec<(String, String, Vec<u8>, Instant)>>>;

/// Stands in for Discord on this computer. Without a script it accepts everything.
struct Discord {
    port: u16,
    script: Script,
    requests: Requests,
}

impl Discord {
    fn start() -> Discord {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Discord { port: listener.local_addr().unwrap().port(), script: Default::default(), requests: Default::default() };
        let (script, requests) = (server.script.clone(), server.requests.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (script, requests) = (script.clone(), requests.clone());
                std::thread::spawn(move || answer(stream, &script, &requests));
            }
        });
        server
    }

    fn bench(&self, dry: bool) -> Bench {
        let b = Bench::with(&[], dry);
        for id in ["w", "other"] {
            b.hooks.lock().unwrap().insert(id.into(), Url::parse(&format!("http://127.0.0.1:{}/api/webhooks/{id}/{SECRET}", self.port)).unwrap());
        }
        b
    }

    fn say(&self, status: &'static str, headers: &'static str, body: &'static str) {
        self.script.lock().unwrap().push_back((status, headers, body));
    }

    fn count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    fn last(&self) -> (String, String, Vec<u8>, Instant) {
        self.requests.lock().unwrap().last().unwrap().clone()
    }
}

fn answer(mut stream: TcpStream, script: &Script, requests: &Requests) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    loop {
        let mut first = String::new();
        reader.read_line(&mut first).ok()?;
        let path = first.split(' ').nth(1)?.to_owned();
        let (mut length, mut kind) = (0, String::new());
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).ok()?;
            let Some((k, v)) = line.trim().split_once(':') else { break };
            match k.to_lowercase().as_str() {
                "content-length" => length = v.trim().parse().ok()?,
                "content-type" => kind = v.trim().into(),
                _ => {}
            }
        }
        let mut body = vec![0; length];
        reader.read_exact(&mut body).ok()?;
        requests.lock().unwrap().push((path, kind, body, Instant::now()));
        let next = script.lock().unwrap().pop_front();
        let (status, headers, body) = next.unwrap_or(("200 OK", "", r#"{"id":"987654321"}"#));
        match status {
            "hang" => std::thread::sleep(Duration::from_secs(20)),
            "drop" => return None,
            _ => {}
        }
        write!(stream, "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len()).ok()?;
    }
}

fn message(extra: Json) -> Json {
    let mut out = json!({ "webhook": "w", "content": "hi" });
    out.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    out
}

fn picture(width: u32, height: u32) -> Arc<Picture> {
    let rgba = (0..width * height).flat_map(|i| [i as u8, 100, 200, 255]).collect();
    Picture::new(width, height, rgba).unwrap()
}

fn find(body: &[u8], part: &[u8]) -> Option<usize> {
    body.windows(part.len()).position(|w| w == part)
}

#[test]
fn texts_and_embeds() {
    let d = Discord::start();
    let mut b = d.bench(false);
    let reply = b.ok("discord.send", message(json!({ "content": "Hello @everyone ä", "username": "Bot", "avatarUrl": "https://example.com/a.png", "threadId": "42" })));
    assert_eq!(result(&reply), "987654321");
    let (path, kind, body, _) = d.last();
    assert_eq!((path.as_str(), kind.as_str()), ("/api/webhooks/w/S3cretToken?wait=true&thread_id=42", "application/json"));
    let body: Json = serde_json::from_slice(&body).unwrap();
    assert_eq!(body, json!({ "content": "Hello @everyone ä", "username": "Bot", "avatar_url": "https://example.com/a.png", "allowed_mentions": { "parse": [] } }));

    let embed = json!({
        "content": "", "mentions": true, "embed": "form", "embedTitle": "Title", "embedText": "a\nb", "embedUrl": "https://example.com", "embedColor": "#ff8000",
        "embedFields": "CPU: 5%\nTime: 10:30", "embedInline": true, "embedAuthor": "Me", "embedFooter": "End", "embedTime": true
    });
    b.ok("discord.send", message(embed));
    let mut body: Json = serde_json::from_slice(&d.last().2).unwrap();
    let time = body["embeds"][0].as_object_mut().unwrap().remove("timestamp").unwrap();
    assert!(chrono_like(time.as_str().unwrap()), "{time}");
    assert_eq!(
        body,
        json!({
            "allowed_mentions": { "parse": ["users", "roles", "everyone"] },
            "embeds": [{ "title": "Title", "description": "a\nb", "url": "https://example.com", "color": 0xff8000, "author": { "name": "Me" }, "footer": { "text": "End" },
                "fields": [{ "name": "CPU", "value": "5%", "inline": true }, { "name": "Time", "value": "10:30", "inline": true }] }]
        })
    );
    b.ok("discord.send", message(json!({ "embed": "json", "embedJson": "[{\"title\": \"a\"}, {\"title\": \"b\"}]" })));
    assert!(String::from_utf8(d.last().2).unwrap().contains(r#""embeds":[{"title":"a"},{"title":"b"}]"#));
}

fn chrono_like(text: &str) -> bool {
    text.len() == 24 && text.ends_with('Z') && text.contains('T')
}

#[test]
fn images_and_files() {
    let d = Discord::start();
    let mut b = d.bench(false);
    b.put("read/report ä.txt", "file content");
    b.put("outside/private.txt", "x");
    b.images = vec![picture(30, 20), picture(5, 5)];
    let files = format!("{}\n", b.path("read/report ä.txt").display());
    b.ok("discord.send", message(json!({ "images": ["a", "b"], "files": files, "embed": "form", "embedTitle": "Shot", "embedImage": true })));
    let (_, kind, body, _) = d.last();
    assert!(kind.starts_with("multipart/form-data"));
    let text = String::from_utf8_lossy(&body).into_owned();
    for part in ["name=\"payload_json\"", "name=\"files[0]\"; filename=\"image1.png\"", "name=\"files[1]\"; filename=\"image2.png\"", "name=\"files[2]\"", "file content", "attachment://image1.png"] {
        assert!(text.contains(part), "{part}: {}", &text[..text.len().min(900)]);
    }
    // The image arrives as it was.
    let start = find(&body, b"\x89PNG").unwrap();
    let sent = image::load_from_memory(&body[start..]).unwrap().into_rgba8();
    assert_eq!((sent.width(), sent.height(), sent.into_raw() == b.images[0].rgba), (30, 20, true));

    b.images.truncate(1);
    b.ok("discord.send", message(json!({ "images": ["a"], "imageFormat": "jpeg", "quality": 50, "embed": "form", "embedTitle": "x", "embedImage": true })));
    let body = d.last().2;
    assert!(find(&body, b"\xff\xd8\xff").is_some() && find(&body, b"attachment://image1.jpg").is_some());

    // Files outside the allowed folders stay on this computer.
    let sent = d.count();
    b.images.clear();
    let outside = b.path("outside/private.txt").display().to_string();
    b.fail("discord.send", message(json!({ "files": outside })), "Settings > File access");
    let missing = b.path("read/none.txt").display().to_string();
    b.fail("discord.send", message(json!({ "files": missing })), "none.txt");
    let folder = b.path("read").display().to_string();
    b.fail("discord.send", message(json!({ "files": folder })), "is not a file");
    assert_eq!(d.count(), sent);
}

#[test]
fn rate_limits_are_respected() {
    let d = Discord::start();
    let mut b = d.bench(false);
    d.say("429 Too Many Requests", "Retry-After: 9\r\n", r#"{"message": "You are being rate limited.", "retry_after": 0.7, "global": false}"#);
    let start = Instant::now();
    b.ok("discord.send", message(json!({ "retries": 0 })));
    assert!((700..3000).contains(&start.elapsed().as_millis()), "{:?}", start.elapsed());
    assert!(b.log.iter().any(|l| l.contains("limits how fast")), "{:?}", b.log);

    // The next message waits before Discord has to refuse it, other webhooks do not.
    d.say("200 OK", "X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset-After: 0.8\r\n", "{}");
    b.ok("discord.send", message(json!({})));
    let start = Instant::now();
    b.ok("discord.send", message(json!({ "webhook": "other" })));
    assert!(start.elapsed().as_millis() < 500);
    b.ok("discord.send", message(json!({})));
    assert!(start.elapsed().as_millis() >= 700, "{:?}", start.elapsed());

    // A global limit is for all webhooks.
    d.say("429 Too Many Requests", "", r#"{"retry_after": 0.6, "global": true}"#);
    d.say("429 Too Many Requests", "", r#"{"retry_after": 4000}"#);
    let start = Instant::now();
    b.fail("discord.send", message(json!({ "webhook": "other" })), "does not accept more messages");
    assert!(start.elapsed().as_millis() >= 600);
    d.say("429 Too Many Requests", "", r#"{"retry_after": 5000}"#);
    b.fail("discord.send", message(json!({ "webhook": "other" })), "does not accept more messages");
}

#[test]
fn failures_do_not_repeat_messages_or_reveal_addresses() {
    let d = Discord::start();
    let mut b = d.bench(false);
    let mut errors = Vec::new();
    let mut fail = |b: &mut Bench, params: Json, expected: &str, requests: usize| {
        let before = d.count();
        match b.run("discord.send", message(params)) {
            Err(Fault::Failed(e)) => {
                assert!(e.contains(expected), "{e}");
                errors.push(e);
            }
            _ => panic!("worked, not {expected}"),
        }
        assert_eq!(d.count() - before, requests, "{expected}");
    };
    // It may have been created although the answer got lost.
    d.say("hang", "", "");
    fail(&mut b, json!({ "timeoutMs": 300, "retries": 3 }), "did not answer within", 1);
    d.say("drop", "", "");
    fail(&mut b, json!({ "retries": 3 }), "Could not reach Discord", 1);
    d.say("500 Internal Server Error", "", "");
    fail(&mut b, json!({ "retries": 3 }), "has problems (status 500)", 1);
    d.say("400 Bad Request", "", r#"{"message": "Invalid Form Body", "code": 50035, "errors": {"embeds": {"0": {"title": {"_errors": [{"code": "X", "message": "Too long."}]}}}}}"#);
    fail(&mut b, json!({}), "Invalid Form Body (embeds.0.title: Too long)", 1);
    d.say("413 Payload Too Large", "", "");
    fail(&mut b, json!({}), "too large for this Discord server", 1);
    d.say("302 Found", "Location: http://127.0.0.1:1/\r\n", "");
    fail(&mut b, json!({}), "refused the message: status 302", 1);
    // An unknown thread says nothing about the webhook.
    d.say("404 Not Found", "", r#"{"message": "Unknown Channel", "code": 10003}"#);
    fail(&mut b, json!({}), "Unknown Channel", 1);
    d.say("404 Not Found", "", r#"{"message": "Unknown Webhook", "code": 10015}"#);
    fail(&mut b, json!({}), "does not know this webhook", 1);
    // Not asked again right away
    fail(&mut b, json!({}), "waits a minute", 0);
    fail(&mut b, json!({ "webhook": "gone" }), "not set up", 0);
    // Repeated if it certainly was not created
    d.say("503 Service Unavailable", "Retry-After: 0\r\n", "");
    b.ok("discord.send", message(json!({ "webhook": "other", "retries": 1 })));
    // Nobody listens
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    b.hooks.lock().unwrap().insert("dead".into(), Url::parse(&format!("http://127.0.0.1:{port}/api/webhooks/1/{SECRET}")).unwrap());
    fail(&mut b, json!({ "webhook": "dead", "retries": 1 }), "Could not reach Discord", 0);
    let all = format!("{errors:?} {:?}", b.log);
    assert!(!all.contains(SECRET) && !all.contains("api/webhooks"), "{all}");
}

#[test]
fn stopping_ends_waiting() {
    for (status, body) in [("hang", ""), ("429 Too Many Requests", r#"{"retry_after": 60}"#)] {
        let d = Discord::start();
        let mut b = d.bench(false);
        d.say(status, "", body);
        let control = b.control.clone();
        let stop = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            control.stop();
            Instant::now()
        });
        assert!(matches!(b.run("discord.send", message(json!({}))), Err(Fault::Stopped)), "{status}");
        assert!(stop.join().unwrap().elapsed() < Duration::from_millis(300), "{status}");
    }
}

#[test]
fn dry_runs_send_nothing() {
    let d = Discord::start();
    let mut b = d.bench(true);
    b.images = vec![picture(3, 3)];
    let reply = b.ok("discord.send", message(json!({ "images": ["a"] })));
    assert!(reply.message.contains("Dry run") && d.count() == 0);
    b.fail("discord.send", message(json!({ "webhook": "gone" })), "not set up");
}

/* ---- Images ---- */

fn image_of(value: Value) -> Arc<Picture> {
    let Value::Image(Some(image)) = value else { panic!("no image") };
    image
}

#[test]
fn images_are_resized_saved_and_opened() {
    let mut b = Bench::new();
    b.images = vec![picture(200, 100)];
    let mut size = |params: Json| {
        let reply = b.ok("image.resize", json!({ "image": ["a"], "mode": params["mode"], "width": params["width"], "height": params["height"], "percent": params["percent"] }));
        let image = image_of(value(&reply, "result"));
        (image.width, image.height)
    };
    assert_eq!(size(json!({ "mode": "fit", "width": 50, "height": 50 })), (50, 25));
    assert_eq!(size(json!({ "mode": "fit", "width": 5000, "height": 5000 })), (200, 100));
    assert_eq!(size(json!({ "mode": "exact", "width": 7, "height": 90 })), (7, 90));
    assert_eq!(size(json!({ "mode": "percent", "percent": 150 })), (300, 150));
    assert_eq!(size(json!({ "mode": "percent", "percent": 1 })), (2, 1));
    b.images = vec![Picture::new(32768, 1024, vec![9; 32768 * 1024 * 4]).unwrap()];
    b.fail("image.resize", json!({ "image": ["a"], "mode": "percent", "percent": 1000 }), "too large");

    b.images = vec![picture(200, 100)];
    for (name, exact) in [("a.png", true), ("a.webp", true), ("a.bmp", true), ("a.JPG", false)] {
        let path = format!("@write/{name}");
        b.ok("image.save", json!({ "image": ["a"], "path": path, "quality": 85 }));
        let opened = image_of(value(&b.ok("image.load", json!({ "path": path })), "result"));
        assert_eq!((opened.width, opened.height, opened.rgba == b.images[0].rgba), (200, 100, exact), "{name}");
        b.fail("image.save", json!({ "image": ["a"], "path": path }), "already exists");
    }
    // Replacing needs full access.
    b.fail("image.save", json!({ "image": ["a"], "path": "@write/a.png", "overwrite": true }), "Settings > File access");
    b.fail("image.save", json!({ "image": ["a"], "path": "@read/a.png" }), "Settings > File access");
    b.fail("image.load", json!({ "path": "@outside/a.png" }), "Settings > File access");
    b.put("full/a.jpg", "old");
    b.ok("image.save", json!({ "image": ["a"], "path": "@full/a.jpg", "overwrite": true, "quality": 10 }));
    let small = std::fs::metadata(b.path("full/a.jpg")).unwrap().len();
    assert!(small < std::fs::metadata(b.path("write/a.JPG")).unwrap().len());
    b.put("read/broken.png", "\u{89}PNG no");
    b.fail("image.load", json!({ "path": "@read/broken.png" }), "not a readable image");

    // Transparent parts are kept or become white.
    b.images = vec![Picture::new(1, 1, vec![0, 0, 0, 0]).unwrap()];
    b.ok("image.save", json!({ "image": ["a"], "path": "@full/t.png" }));
    b.ok("image.save", json!({ "image": ["a"], "path": "@full/t.bmp" }));
    assert_eq!(image_of(value(&b.ok("image.load", json!({ "path": "@full/t.png" })), "result")).rgba, [0; 4]);
    assert_eq!(image_of(value(&b.ok("image.load", json!({ "path": "@full/t.bmp" })), "result")).rgba, [255; 4]);
    assert_eq!(b.leftovers(), 0);

    let mut dry = Bench::with(&[], true);
    dry.images = vec![picture(2, 2)];
    dry.ok("image.save", json!({ "image": ["a"], "path": "@full/x.png" }));
    assert!(!dry.path("full/x.png").exists());
}

/// Memory over time: `cargo test --release --test discord soak -- --ignored --nocapture`.
#[test]
#[ignore]
fn soak() {
    let seconds = std::env::var("SECONDS_").ok().and_then(|s| s.parse().ok()).unwrap_or(40);
    let d = Discord::start();
    let mut b = d.bench(false);
    b.images = vec![picture(1920, 1080)];
    let (start, mut rounds) = (Instant::now(), 0);
    while start.elapsed() < Duration::from_secs(seconds) {
        let small = image_of(value(&b.ok("image.resize", json!({ "image": ["a"], "mode": "percent", "percent": 25 })), "result"));
        let full = std::mem::replace(&mut b.images, vec![small]);
        b.ok("image.save", json!({ "image": ["a"], "path": "@full/a.png", "overwrite": true }));
        b.ok("image.load", json!({ "path": "@full/a.png" }));
        b.ok("discord.send", message(json!({ "images": ["a"], "imageFormat": "jpeg", "quality": 80 })));
        b.images = full;
        b.log.clear();
        d.requests.lock().unwrap().clear();
        rounds += 1;
    }
    println!("{rounds} rounds");
}
