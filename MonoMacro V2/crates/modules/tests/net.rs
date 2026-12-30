mod common;
use common::{result, value, Bench};
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use serde_json::{json, Value as Json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A server on this computer. `/echo` answers with the request as JSON.
fn serve() -> (u16, Arc<AtomicU32>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicU32::new(0));
    let counter = hits.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let counter = counter.clone();
            std::thread::spawn(move || handle(stream, port, &counter));
        }
    });
    (port, hits)
}

fn handle(mut stream: TcpStream, port: u16, hits: &AtomicU32) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split(' ');
    let (method, path) = (parts.next()?.to_owned(), parts.next()?.to_owned());
    let mut headers = serde_json::Map::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        let Some((k, v)) = line.trim().split_once(':') else { break };
        headers.insert(k.to_lowercase(), json!(v.trim()));
    }
    let length = headers.get("content-length").and_then(|l| l.as_str()?.parse().ok()).unwrap_or(0);
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    let hit = hits.fetch_add(1, Ordering::SeqCst);
    let mut answer = |status: &str, extra: &str, body: &str| {
        let _ = write!(stream, "HTTP/1.1 {status}\r\nConnection: close\r\n{extra}Content-Length: {}\r\n\r\n{body}", body.len());
    };
    match path.split('?').next()? {
        "/echo" => answer("200 OK", "", &json!({ "method": method, "path": path, "headers": headers, "body": String::from_utf8_lossy(&body) }).to_string()),
        "/missing" => answer("404 Not Found", "", "gone"),
        "/flaky" if hit < 2 => answer("503 Service Unavailable", "Retry-After: 0\r\n", ""),
        "/flaky" => answer("200 OK", "", "fine"),
        "/broken" => answer("500 Internal Server Error", "", ""),
        "/latin" => {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Length: 1\r\n\r\n\xe4");
        }
        "/other-host" => answer("302 Found", &format!("Location: http://localhost:{port}/echo\r\n"), ""),
        "/forbidden-host" => answer("302 Found", &format!("Location: http://127.0.0.2:{port}/echo\r\n"), ""),
        "/same-host" => answer("307 Temporary Redirect", "Location: /echo\r\n", ""),
        "/loop" => answer("302 Found", "Location: /loop\r\n", ""),
        "/file-scheme" => answer("302 Found", "Location: file:///C:/Windows/win.ini\r\n", ""),
        "/cut" => {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nonly this");
        }
        "/endless" => {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
            while stream.write_all(&[b'x'; 65536]).is_ok() {}
        }
        "/slow" => std::thread::sleep(Duration::from_secs(20)),
        "/large" => {
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", 20 << 20);
            for _ in 0..320 {
                let _ = stream.write_all(&[7; 65536]);
            }
        }
        _ => answer("400 Bad Request", "", ""),
    }
    Some(())
}

fn bench(port: u16) -> Bench {
    Bench::with(&[&format!("127.0.0.1:{port}"), &format!("localhost:{port}")], false)
}

#[test]
fn requests() {
    let (port, _) = serve();
    let mut b = bench(port);
    let url = |path: &str| format!("http://127.0.0.1:{port}{path}");
    let mut echo = |params: Json| -> Json {
        let reply = b.ok("http.request", params);
        assert_eq!(value(&reply, "status"), Value::Num(200.0));
        assert!(!reply.message.contains("secret"), "{}", reply.message);
        serde_json::from_str(&result(&reply)).unwrap()
    };
    let r = echo(json!({ "url": url("/echo?a=1"), "query": "key = secret&x\nq=ä b", "headers": "X-Key: secret: yes\n\nAccept: text/plain" }));
    assert_eq!(r["path"], "/echo?a=1&key=secret%26x&q=%C3%A4+b");
    assert_eq!((&r["headers"]["x-key"], &r["method"]), (&json!("secret: yes"), &json!("GET")));
    let r = echo(json!({ "method": "POST", "url": url("/echo"), "bodyType": "json", "body": "{\"a\":1}" }));
    assert_eq!((&r["body"], &r["headers"]["content-type"]), (&json!("{\"a\":1}"), &json!("application/json")));
    let r = echo(json!({ "method": "PUT", "url": url("/echo"), "bodyType": "form", "body": "a=1 2\nb=&" }));
    assert_eq!((&r["body"], &r["method"]), (&json!("a=1+2&b=%26"), &json!("PUT")));
    assert_eq!(echo(json!({ "method": "DELETE", "url": url("/echo") }))["method"], "DELETE");
    // The key only goes to the server it was meant for.
    let r = echo(json!({ "url": url("/other-host"), "headers": "X-Key: secret" }));
    assert_eq!(r["headers"]["x-key"], Json::Null);
    let r = echo(json!({ "method": "POST", "url": url("/same-host"), "headers": "X-Key: k", "bodyType": "text", "body": "hi" }));
    assert_eq!((&r["headers"]["x-key"], &r["body"], &r["method"]), (&json!("k"), &json!("hi"), &json!("POST")));
    assert_eq!(result(&b.ok("http.request", json!({ "url": url("/latin") }))), "ä");
}

#[test]
fn failures() {
    let (port, hits) = serve();
    let mut b = bench(port);
    let url = |path: &str| format!("http://127.0.0.1:{port}{path}");
    b.fail("http.request", json!({ "url": format!("http://127.0.0.2:{port}/echo") }), "may not connect to 127.0.0.2");
    b.fail("http.request", json!({ "url": url("/forbidden-host") }), "may not connect to 127.0.0.2");
    b.fail("http.request", json!({ "url": url("/file-scheme") }), "invalid address");
    b.fail("http.request", json!({ "url": url("/loop") }), "redirects too often");
    b.fail("http.request", json!({ "url": url("/echo"), "headers": "Host: x" }), "cannot be used");
    b.fail("http.request", json!({ "url": url("/echo"), "headers": "just text" }), "one \"name: value\" per line");
    b.fail("http.request", json!({ "url": url("/echo"), "bodyType": "json", "body": "{" }), "not valid JSON");
    b.fail("http.request", json!({ "url": "file:///C:/x" }), "must start with");
    b.fail("http.request", json!({ "url": url("/endless") }), "too large");
    b.fail("http.request", json!({ "url": url("/cut") }), "connection failed");
    b.fail("http.request", json!({ "url": url("/slow?token=secret"), "timeoutMs": 200 }), "/slow did not answer within");
    // The answer is available although the step fails.
    let reply = b.run("http.request", json!({ "url": url("/missing"), "failOnStatus": true })).ok().unwrap();
    assert_eq!((value(&reply, "status"), result(&reply)), (Value::Num(404.0), "gone".into()));
    assert!(reply.failure.unwrap().contains("404 Not Found"));
    assert_eq!(value(&b.ok("http.request", json!({ "url": url("/missing") })), "status"), Value::Num(404.0));
    // Repeats
    hits.store(0, Ordering::SeqCst);
    assert_eq!(result(&b.ok("http.request", json!({ "url": url("/flaky"), "retries": 3 }))), "fine");
    assert_eq!((hits.load(Ordering::SeqCst), b.log.len()), (3, 2));
    // The server may already have done something, so POST is not repeated.
    hits.store(0, Ordering::SeqCst);
    b.fail("http.request", json!({ "method": "POST", "url": url("/broken"), "retries": 3, "failOnStatus": true }), "500");
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let mut b = bench(closed);
    b.fail("http.request", json!({ "url": format!("http://127.0.0.1:{closed}/?token=secret") }), "Could not connect");
}

#[test]
fn downloads_and_uploads() {
    let (port, _) = serve();
    let mut b = bench(port);
    let url = |path: &str| format!("http://127.0.0.1:{port}{path}");
    b.ok("http.download", json!({ "url": url("/large"), "path": "@write/l.bin", "maxMb": 100 }));
    assert_eq!(std::fs::metadata(b.path("write/l.bin")).unwrap().len(), 20 << 20);
    b.fail("http.download", json!({ "url": url("/large"), "path": "@write/l.bin" }), "already exists");
    b.fail("http.download", json!({ "url": url("/large"), "path": "@write/l.bin", "overwrite": true }), "may not replace");
    b.fail("http.download", json!({ "url": url("/large"), "path": "@outside/l.bin" }), "may not use");
    b.fail("http.download", json!({ "url": url("/large"), "path": "@full/x", "maxMb": 1 }), "larger than the limit");
    b.fail("http.download", json!({ "url": url("/endless"), "path": "@full/x", "maxMb": 1 }), "larger than the limit");
    b.fail("http.download", json!({ "url": url("/cut"), "path": "@full/x" }), "connection failed");
    b.fail("http.download", json!({ "url": url("/missing"), "path": "@full/x" }), "404");
    // A failed download keeps the old file.
    b.put("full/old", "old");
    b.fail("http.download", json!({ "url": url("/cut"), "path": "@full/old", "overwrite": true }), "connection failed");
    assert_eq!(b.text("full/old"), "old");
    b.ok("http.download", json!({ "url": url("/echo"), "path": "@full/old", "overwrite": true }));
    assert!(b.text("full/old").contains("GET") && !b.path("full/x").exists());

    b.put("read/up.txt", "content ä");
    let mut upload = |params: Json| -> Json { serde_json::from_str(&result(&b.ok("http.upload", params))).unwrap() };
    let r = upload(json!({ "method": "PUT", "url": url("/echo"), "path": "@read/up.txt", "format": "raw" }));
    assert_eq!((&r["method"], &r["body"]), (&json!("PUT"), &json!("content ä")));
    let r = upload(json!({ "url": url("/echo"), "path": "@read/up.txt", "field": "doc" }));
    let body = r["body"].as_str().unwrap();
    assert!(r["method"] == "POST" && body.contains("name=\"doc\"; filename=\"up.txt\"") && body.contains("content ä"), "{body}");
    b.fail("http.upload", json!({ "url": url("/echo"), "path": "@outside/x", "field": "f" }), "may not use");
    b.fail("http.upload", json!({ "url": url("/echo"), "path": "@read", "field": "f" }), "Could not read");
    assert_eq!(b.leftovers(), 0);
}

#[test]
fn dry_runs_do_not_connect() {
    let (port, hits) = serve();
    let site = format!("127.0.0.1:{port}");
    let mut b = Bench::with(&[&site], true);
    b.put("read/a", "a");
    for (kind, params) in [
        ("http.request", json!({ "method": "POST", "url": format!("http://{site}/echo") })),
        ("http.download", json!({ "url": format!("http://{site}/echo"), "path": "@full/x" })),
        ("http.upload", json!({ "url": format!("http://{site}/echo"), "path": "@read/a", "field": "f" })),
        ("ws.open", json!({ "url": format!("ws://{site}/"), "connection": "a" })),
        ("ws.send", json!({ "text": "x", "connection": "a" })),
        ("ws.receive", json!({ "connection": "a" })),
    ] {
        assert!(b.ok(kind, params).message.starts_with("Dry run"), "{kind}");
    }
    b.fail("http.request", json!({ "url": "http://127.0.0.2/" }), "may not connect");
    assert_eq!(hits.load(Ordering::SeqCst), 0);
}

fn stopped_quickly(b: &mut Bench, kind: &str, params: Json) {
    let stopper = b.control.clone();
    let stop = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        stopper.stop();
        Instant::now()
    });
    assert!(matches!(b.run(kind, params), Err(Fault::Stopped)), "{kind}");
    let took = stop.join().unwrap().elapsed();
    assert!(took < Duration::from_millis(200), "{kind}: {took:?}");
}

#[test]
fn stopping() {
    let (port, _) = serve();
    let url = |path: &str| format!("http://127.0.0.1:{port}{path}");
    stopped_quickly(&mut bench(port), "http.request", json!({ "url": url("/slow") }));
    stopped_quickly(&mut bench(port), "http.request", json!({ "url": url("/broken"), "retries": 10 }));
    let mut b = bench(port);
    stopped_quickly(&mut b, "http.download", json!({ "url": url("/endless"), "path": "@full/x", "maxMb": 1_000_000 }));
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(b.leftovers(), 0);
}

/* ---- WebSocket ---- */

/// Sends every message back. `close` ends the connection, `many` sends 1500 messages.
fn serve_sockets() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                use tokio_tungstenite::tungstenite::{accept, Message};
                let Ok(mut ws) = accept(stream) else { return };
                while let Ok(message) = ws.read() {
                    match message {
                        Message::Text(t) if t.as_str() == "close" => drop(ws.close(None)),
                        Message::Text(t) if t.as_str() == "many" => (0..1500).for_each(|i| drop(ws.send(Message::text(i.to_string())))),
                        Message::Text(t) => drop(ws.send(Message::Text(t))),
                        _ => {}
                    }
                }
            });
        }
    });
    port
}

#[test]
fn websockets() {
    let port = serve_sockets();
    let mut b = bench(port);
    let open = |name: &str| json!({ "url": format!("ws://127.0.0.1:{port}/x?token=secret"), "connection": name });
    let receive = |name: &str, time: u32| json!({ "connection": name, "timeoutMs": time });
    b.fail("ws.send", json!({ "connection": "a", "text": "x" }), "no open WebSocket \"a\"");
    b.fail("ws.open", json!({ "url": "ws://127.0.0.2/", "connection": "a" }), "may not connect");
    let message = b.ok("ws.open", open("a")).message;
    assert!(!message.contains("secret"), "{message}");
    b.ok("ws.open", open("b"));
    b.ok("ws.send", json!({ "connection": "a", "text": "hällo" }));
    assert_eq!(result(&b.ok("ws.receive", receive("a", 5000))), "hällo");
    b.fail("ws.receive", receive("b", 100), "No message on \"b\"");
    // Messages arrive while the macro does something else, but do not pile up without limit.
    b.ok("ws.send", json!({ "connection": "b", "text": "many" }));
    std::thread::sleep(Duration::from_millis(800));
    let first = b.ok("ws.receive", receive("b", 1000));
    assert_eq!(result(&first), "500");
    assert!(first.message.contains("500 binary or older message(s) were dropped"), "{}", first.message);
    b.ok("ws.send", json!({ "connection": "a", "text": "last" }));
    b.ok("ws.send", json!({ "connection": "a", "text": "close" }));
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(result(&b.ok("ws.receive", receive("a", 1000))), "last");
    b.fail("ws.receive", receive("a", 0), "the server closed it");
    b.fail("ws.send", json!({ "connection": "a", "text": "x" }), "is closed");
    // Opening it again works.
    b.ok("ws.open", open("a"));
    b.ok("ws.close", json!({ "connection": "a" }));
    b.ok("ws.close", json!({ "connection": "a" }));
    while matches!(b.run("ws.receive", receive("b", 50)), Ok(r) if r.failure.is_none()) {}
    stopped_quickly(&mut b, "ws.receive", receive("b", 0));
}

#[test]
fn dropping_a_run_closes_its_connections() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let mut ws = tokio_tungstenite::tungstenite::accept(listener.accept().unwrap().0).unwrap();
        while let Ok(message) = ws.read() {
            if message.is_close() {
                return true;
            }
        }
        false
    });
    let mut b = bench(port);
    b.ok("ws.open", json!({ "url": format!("ws://127.0.0.1:{port}"), "connection": "a" }));
    drop(b);
    assert!(server.join().unwrap(), "said goodbye");
}

/// Repeats one kind of step for a while, to watch the memory of the process from outside:
/// `SOAK=http cargo test --release -p monomacro-modules --test net soak -- --ignored`
#[test]
#[ignore]
fn soak() {
    let kind = std::env::var("SOAK").unwrap_or_default();
    let seconds = std::env::var("SECONDS_").ok().and_then(|s| s.parse().ok()).unwrap_or(40);
    let (port, _) = serve();
    let sockets = serve_sockets();
    let mut b = Bench::with(&["127.0.0.1:*"], false);
    let url = |path: &str| format!("http://127.0.0.1:{port}{path}");
    b.put("full/a.txt", "a");
    b.ok("ws.open", json!({ "url": format!("ws://127.0.0.1:{sockets}"), "connection": "a" }));
    let end = Instant::now() + Duration::from_secs(seconds);
    let mut rounds = 0;
    while Instant::now() < end {
        match &*kind {
            "http" => drop(b.ok("http.request", json!({ "url": url("/echo") }))),
            "fail" => drop(b.run("http.request", json!({ "url": "http://127.0.0.1:1/", "timeoutMs": 100 }))),
            "download" => drop(b.ok("http.download", json!({ "url": url("/echo"), "path": "@full/d", "overwrite": true }))),
            "upload" => drop(b.ok("http.upload", json!({ "url": url("/echo"), "path": "@full/a.txt", "field": "f" }))),
            "socket" => {
                b.ok("ws.send", json!({ "connection": "a", "text": "x".repeat(1000) }));
                b.ok("ws.receive", json!({ "connection": "a", "timeoutMs": 5000 }));
            }
            "exists" => {
                b.ok("file.exists", json!({ "path": "@full/a.txt" }));
                rounds += 1;
                continue;
            }
            "reopen" => drop(b.ok("ws.open", json!({ "url": format!("ws://127.0.0.1:{sockets}"), "connection": "a" }))),
            "watch" => {
                b.put("full/w.txt", "x");
                let _ = b.run("file.watch", json!({ "path": "@full", "pattern": "*.txt", "timeoutMs": 200 }));
            }
            _ => {
                b.ok("file.write", json!({ "path": "@full/a.txt", "text": "text", "mode": "overwrite" }));
                b.ok("file.copy", json!({ "path": "@full/a.txt", "to": "@full/b.txt", "overwrite": true }));
                b.ok("file.list", json!({ "path": "@full" }));
                b.ok("file.read", json!({ "path": "@full/b.txt" }));
            }
        }
        rounds += 1;
        // Windows keeps the ports of closed connections for a while.
        std::thread::sleep(Duration::from_millis(8));
    }
    println!("{kind}: {rounds} rounds");
}

#[test]
fn tasks_share_connections() {
    let port = serve_sockets();
    let site = format!("127.0.0.1:{port}");
    let mut b = Bench::with(&[&site], false);
    let mut other = b.task();
    b.ok("ws.open", json!({ "url": format!("ws://{site}/"), "connection": "a", "timeoutMs": 5000 }));
    // Two tasks pick up messages of the same connection. None is lost and none comes twice.
    let threads: Vec<_> = (0..2)
        .map(|_| {
            let mut t = b.task();
            std::thread::spawn(move || {
                let mut got = Vec::new();
                while let Ok(r) = t.run("ws.receive", json!({ "connection": "a", "timeoutMs": 1500 })) {
                    if r.failure.is_some() {
                        break;
                    }
                    got.push(result(&r).parse::<u32>().unwrap());
                }
                got
            })
        })
        .collect();
    for i in 0..100 {
        other.ok("ws.send", json!({ "connection": "a", "text": i.to_string() }));
    }
    let mut all: Vec<u32> = threads.into_iter().flat_map(|t| t.join().unwrap()).collect();
    all.sort();
    assert_eq!(all, (0..100).collect::<Vec<_>>());

    // A task that waits learns that another one closed the connection.
    let mut waiting = b.task();
    let thread = std::thread::spawn(move || waiting.run("ws.receive", json!({ "connection": "a", "timeoutMs": 0 })));
    std::thread::sleep(Duration::from_millis(100));
    other.ok("ws.close", json!({ "connection": "a" }));
    assert!(thread.join().unwrap().unwrap().failure.unwrap().contains("is closed"));

    // Stopping one task does not affect the others.
    b.ok("ws.open", json!({ "url": format!("ws://{site}/"), "connection": "a", "timeoutMs": 5000 }));
    other.control.stop();
    assert!(matches!(other.run("ws.send", json!({ "connection": "a", "text": "x" })), Err(Fault::Stopped)));
    drop(other);
    b.ok("ws.send", json!({ "connection": "a", "text": "still here" }));
    assert_eq!(result(&b.ok("ws.receive", json!({ "connection": "a", "timeoutMs": 5000 }))), "still here");
}
