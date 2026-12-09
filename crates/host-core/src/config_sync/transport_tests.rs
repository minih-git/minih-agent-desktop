use super::*;
use reqwest::header::{AUTHORIZATION, IF_MATCH, IF_NONE_MATCH};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const FIXTURE_KEY: &str = "fixture-access-key";

#[derive(Default)]
struct FixtureState {
    // Object name (path after /api/client-backup/objects/) -> (body, strong etag).
    objects: HashMap<String, (Vec<u8>, String)>,
    weak_etag: bool,
    ignore_preconditions: bool,
    read_status: Option<u16>,
    fail_next_read: bool,
    reject_auth: bool,
    /// Serve the listing and delete endpoints, the way a current router does.
    has_listing: bool,
}

pub(crate) struct Fixture {
    pub(crate) endpoint: String,
    pub(crate) task: tokio::task::JoinHandle<()>,
    state: Arc<Mutex<FixtureState>>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn read_request(stream: &mut TcpStream) -> Option<(Method, String, HeaderMap, Vec<u8>)> {
    let mut buffer = Vec::new();
    let header_end;
    loop {
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(index) = buffer.windows(4).position(|v| v == b"\r\n\r\n") {
            header_end = index + 4;
            break;
        }
        if buffer.len() > 1024 * 1024 {
            return None;
        }
    }
    let text = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = text.split("\r\n");
    let mut request = lines.next()?.split_whitespace();
    let method = Method::from_bytes(request.next()?.as_bytes()).ok()?;
    let path = request.next()?.to_string();
    let mut headers = HeaderMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(
                reqwest::header::HeaderName::from_bytes(name.as_bytes()).ok()?,
                HeaderValue::from_str(value.trim()).ok()?,
            );
        }
    }
    let length = headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if length > MAX_REMOTE_OBJECT_BYTES {
        return None;
    }
    while buffer.len() < header_end + length {
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    Some((
        method,
        path,
        headers,
        buffer[header_end..header_end + length].to_vec(),
    ))
}

// A strong, opaque etag that changes with every write, like the router.
fn etag_for(name: &str, version: u64, body: &[u8]) -> String {
    let digest = Sha256::digest(format!("{name}:{version}").as_bytes());
    let _ = body;
    format!("\"{}-{version}\"", hex::encode(&digest[..8]))
}

async fn handle(mut stream: TcpStream, state: Arc<Mutex<FixtureState>>) {
    let Some((method, path, headers, body)) = read_request(&mut stream).await else {
        return;
    };
    let authorized = !state.lock().unwrap().reject_auth
        && headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok())
            == Some(&format!("Bearer {FIXTURE_KEY}"));
    let (status, response, etag) = {
        let mut state = state.lock().unwrap();
        if !authorized {
            (401, b"fixture auth text must not escape".to_vec(), None)
        } else if path == "/api/client-backup/probe" {
            let conditional_writes = !state.ignore_preconditions;
            (
                200,
                serde_json::to_vec(&serde_json::json!({
                    "code": 0,
                    "data": {"conditionalWrites": conditional_writes}
                }))
                .unwrap(),
                None,
            )
        } else if state.has_listing && path.starts_with("/api/client-backup/list") {
            let query = path
                .split_once('?')
                .map(|(_, query)| query)
                .unwrap_or_default();
            let mut prefix = String::new();
            let mut after = String::new();
            let mut limit = 200usize;
            for pair in query.split('&').filter(|pair| !pair.is_empty()) {
                let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                let value = value.replace("%2F", "/").replace("%20", " ");
                match key {
                    "prefix" => prefix = value,
                    "cursor" => after = value,
                    "limit" => limit = value.parse().unwrap_or(200),
                    _ => {}
                }
            }
            let mut names: Vec<&String> = state
                .objects
                .keys()
                .filter(|name| name.starts_with(&prefix) && name.as_str() > after.as_str())
                .collect();
            names.sort();
            let mut items = Vec::new();
            let mut next = None;
            for (index, name) in names.iter().enumerate() {
                if index == limit {
                    // The cursor names the last object this page returned; the
                    // next page starts after it.
                    next = items.len().checked_sub(1).map(|_| names[index - 1].clone());
                    break;
                }
                let (body, _) = &state.objects[*name];
                items.push(serde_json::json!({
                    "name": name,
                    "size": body.len(),
                    "updatedAtMs": 1_700_000_000_000i64,
                }));
            }
            let mut data = serde_json::json!({ "items": items });
            if let Some(cursor) = next {
                data["nextCursor"] = serde_json::json!(cursor);
            }
            (
                200,
                serde_json::to_vec(&serde_json::json!({ "code": 0, "data": data })).unwrap(),
                None,
            )
        } else if method == Method::DELETE {
            match name_of(&path) {
                Some(name) if state.objects.remove(&name).is_some() => (204, Vec::new(), None),
                _ => (404, Vec::new(), None),
            }
        } else if let Some(name) = path.strip_prefix("/api/client-backup/objects/") {
            if method == Method::GET && state.fail_next_read {
                state.fail_next_read = false;
                (503, Vec::new(), None)
            } else {
                match method {
                    Method::GET => {
                        if let Some(status) = state.read_status {
                            (status, Vec::new(), None)
                        } else if let Some((body, etag)) = state.objects.get(name) {
                            let tag = if state.weak_etag {
                                format!("W/{etag}")
                            } else {
                                etag.clone()
                            };
                            (200, body.clone(), Some(tag))
                        } else {
                            (404, Vec::new(), None)
                        }
                    }
                    Method::PUT => {
                        let existing = state.objects.get(name);
                        let conflict = (headers.contains_key(IF_NONE_MATCH) && existing.is_some())
                            || headers.get(IF_MATCH).is_some_and(|value| {
                                existing.is_none_or(|(_, tag)| value != tag.as_str())
                            });
                        if conflict && !state.ignore_preconditions {
                            (412, Vec::new(), None)
                        } else {
                            let version = existing.map_or(1, |(_, tag)| {
                                tag.trim_matches('"')
                                    .rsplit('-')
                                    .next()
                                    .and_then(|v| v.parse::<u64>().ok())
                                    .unwrap_or(1)
                                    + 1
                            });
                            let etag = etag_for(name, version, &body);
                            state.objects.insert(name.to_string(), (body, etag.clone()));
                            (201, Vec::new(), Some(etag))
                        }
                    }
                    _ => (405, Vec::new(), None),
                }
            }
        } else {
            (404, Vec::new(), None)
        }
    };
    let mut response_headers = format!(
        "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.len()
    );
    if let Some(etag) = etag {
        response_headers.push_str(&format!("ETag: {etag}\r\n"));
    }
    if status == 307 {
        response_headers.push_str("Location: http://127.0.0.1:1/must-not-follow\r\n");
    }
    response_headers.push_str("\r\n");
    stream.write_all(response_headers.as_bytes()).await.unwrap();
    stream.write_all(&response).await.unwrap();
}

/// The object name a request path names, if it is one.
fn name_of(path: &str) -> Option<String> {
    path.strip_prefix("/api/client-backup/objects/")
        .map(|name| name.replace("%20", " "))
}

pub(crate) async fn fixture_with_listing() -> Fixture {
    let fixture = fixture(false).await;
    fixture.state.lock().unwrap().has_listing = true;
    fixture
}

pub(crate) async fn fixture(weak_etag: bool) -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new(FixtureState {
        weak_etag,
        ..Default::default()
    }));
    let serving_state = state.clone();
    let task = tokio::spawn(async move {
        let mut requests = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                result = listener.accept() => {
                    let (stream, _) = result.unwrap();
                    requests.spawn(handle(stream, serving_state.clone()));
                }
                result = requests.join_next(), if !requests.is_empty() => { result.unwrap().unwrap(); }
            }
        }
    });
    Fixture {
        endpoint,
        task,
        state,
    }
}

pub(crate) async fn fixture_ignoring_preconditions() -> Fixture {
    let fixture = fixture(false).await;
    fixture.state.lock().unwrap().ignore_preconditions = true;
    fixture
}

fn config(endpoint: &str) -> RouterConfig {
    RouterConfig {
        root: endpoint.into(),
        fallback_root: None,
        access_key: FIXTURE_KEY.into(),
        allow_insecure_http: true,
    }
}

#[tokio::test]
async fn a_lan_forward_that_never_answers_retries_the_public_address() -> Result<()> {
    // A healthy sync must not die because the tunnel forward accepted the
    // connection and stayed silent: one retry on the account's public address.
    let fixture = fixture(false).await;
    let dead_forward = "http://127.0.0.1:9";
    let transport = RouterTransport::new(&RouterConfig {
        root: dead_forward.into(),
        fallback_root: Some(fixture.endpoint.clone()),
        access_key: FIXTURE_KEY.into(),
        allow_insecure_http: true,
    })?;
    assert!(transport.probe().await?.conditional_writes);
    assert!(
        transport
            .put_if_none("vault/one/head", b"body".to_vec())
            .await?
    );
    Ok(())
}

#[tokio::test]
async fn a_reachable_lan_forward_is_used_without_touching_the_public_address() -> Result<()> {
    let fixture = fixture(false).await;
    let transport = RouterTransport::new(&RouterConfig {
        root: fixture.endpoint.clone(),
        fallback_root: Some("http://127.0.0.1:9".into()),
        access_key: FIXTURE_KEY.into(),
        allow_insecure_http: true,
    })?;
    assert!(transport.probe().await?.conditional_writes);
    Ok(())
}

#[tokio::test]
async fn a_refused_public_address_is_not_accepted_as_a_fallback() -> Result<()> {
    // The fallback goes through the same validator as the root: a strict policy
    // never gains a plaintext public hop just because it was named second.
    let refused = RouterTransport::new(&RouterConfig {
        root: "http://127.0.0.1:9".into(),
        fallback_root: Some("http://router.example.test".into()),
        access_key: FIXTURE_KEY.into(),
        allow_insecure_http: false,
    });
    assert!(refused.is_err());
    Ok(())
}

#[tokio::test]
async fn probe_reports_router_self_test_result() -> Result<()> {
    let fixture = fixture(false).await;
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    assert!(transport.probe().await?.conditional_writes);
    let broken = fixture_ignoring_preconditions().await;
    let transport = RouterTransport::new(&config(&broken.endpoint))?;
    assert!(!transport.probe().await?.conditional_writes);
    Ok(())
}

#[tokio::test]
async fn objects_round_trip_with_strong_etags() -> Result<()> {
    let fixture = fixture(false).await;
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    assert!(transport.get("vault/v1/head").await?.is_none());
    assert!(
        transport
            .put_if_none("vault/v1/head", b"one".to_vec())
            .await?
    );
    let (body, etag) = transport.get("vault/v1/head").await?.expect("object");
    assert_eq!(body, b"one");
    let etag = etag.expect("strong etag");
    assert!(
        transport
            .put_if_match("vault/v1/head", &etag, b"two".to_vec())
            .await?
    );
    // Stale etag must not replace the object.
    assert!(
        !transport
            .put_if_match("vault/v1/head", &etag, b"stale".to_vec())
            .await?
    );
    // Create-only writes never replace an existing object.
    assert!(
        !transport
            .put_if_none("vault/v1/head", b"must-not-replace".to_vec())
            .await?
    );
    let (body, new_etag) = transport.get("vault/v1/head").await?.expect("object");
    assert_eq!(body, b"two");
    assert_ne!(etag, new_etag.expect("strong etag"));
    Ok(())
}

#[tokio::test]
async fn weak_etags_are_ignored() -> Result<()> {
    let fixture = fixture(true).await;
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    assert!(
        transport
            .put_if_none("vault/v1/head", b"one".to_vec())
            .await?
    );
    let (_, etag) = transport.get("vault/v1/head").await?.expect("object");
    assert!(
        etag.is_none(),
        "weak etags must not be used as preconditions"
    );
    Ok(())
}

#[tokio::test]
async fn unsafe_object_paths_are_rejected_locally() -> Result<()> {
    let fixture = fixture(false).await;
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    for name in [
        "",
        "../escape",
        "vault//head",
        "vault/./head",
        "vault/../head",
    ] {
        assert!(
            transport.get(name).await.is_err(),
            "{name} must be rejected"
        );
        assert!(transport.put_if_none(name, Vec::new()).await.is_err());
    }
    Ok(())
}

#[tokio::test]
async fn http_root_requires_relaxed_policy_and_lan_host() -> Result<()> {
    let public_http = RouterConfig {
        root: "http://router.example.test".into(),
        fallback_root: None,
        access_key: FIXTURE_KEY.into(),
        allow_insecure_http: true,
    };
    assert!(RouterTransport::new(&public_http).is_err());
    let https = RouterConfig {
        root: "https://router.example.test".into(),
        fallback_root: None,
        access_key: FIXTURE_KEY.into(),
        allow_insecure_http: false,
    };
    assert!(RouterTransport::new(&https).is_ok());
    Ok(())
}

#[tokio::test]
async fn redirects_are_not_followed() -> Result<()> {
    let fixture = fixture(false).await;
    fixture.state.lock().unwrap().read_status = Some(307);
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    let error = transport.get("vault/v1/head").await.unwrap_err();
    assert!(error.to_string().starts_with("CONFIG_SYNC_REDIRECT:"));
    Ok(())
}

#[tokio::test]
async fn auth_errors_map_to_fixed_messages_without_body_text() -> Result<()> {
    let fixture = fixture(false).await;
    fixture.state.lock().unwrap().reject_auth = true;
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    let error = transport.get("vault/v1/head").await.unwrap_err();
    let text = error.to_string();
    assert!(text.starts_with("CONFIG_SYNC_AUTH:"), "{text}");
    assert!(!text.contains("fixture auth text"), "{text}");
    Ok(())
}

#[tokio::test]
async fn network_failures_map_to_offline_errors() -> Result<()> {
    let transport = RouterTransport::new(&RouterConfig {
        root: "http://127.0.0.1:9".into(),
        fallback_root: None,
        access_key: FIXTURE_KEY.into(),
        allow_insecure_http: true,
    })?;
    let error = transport.get("vault/v1/head").await.unwrap_err();
    assert!(error.to_string().starts_with("CONFIG_SYNC_NETWORK:"));
    assert!(remote_error_is_offline(&error));
    Ok(())
}

#[tokio::test]
async fn listing_pages_through_a_namespace_and_omits_the_last_cursor() -> Result<()> {
    let fixture = fixture_with_listing().await;
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    for index in 0..3 {
        let name = format!("vault/v1/objects/object-{index}");
        assert!(transport.put_if_none(&name, vec![b'x'; index + 1]).await?);
    }
    assert!(
        transport
            .put_if_none("vault/other/objects/foreign", b"y".to_vec())
            .await?
    );
    let (first, next) = transport
        .list_objects("vault/v1/", None, 2)
        .await?
        .expect("the listing endpoint answers");
    assert_eq!(first.len(), 2, "a page honours the limit");
    assert_eq!(first[0].name, "vault/v1/objects/object-0");
    assert_eq!(first[0].size, 1);
    let cursor = next.expect("a short page reports a cursor");
    let (second, next) = transport
        .list_objects("vault/v1/", Some(&cursor), 2)
        .await?
        .expect("second page");
    assert_eq!(second.len(), 1);
    assert!(
        next.is_none(),
        "the last page omits the cursor field entirely"
    );
    assert!(
        second
            .iter()
            .all(|object| object.name.starts_with("vault/v1/")),
        "a listing never reports another namespace"
    );
    Ok(())
}

#[tokio::test]
async fn delete_reports_gone_as_false_and_a_missing_endpoint_as_none() -> Result<()> {
    let fixture = fixture_with_listing().await;
    let transport = RouterTransport::new(&config(&fixture.endpoint))?;
    assert!(
        transport
            .put_if_none("vault/v1/objects/doomed", b"x".to_vec())
            .await?
    );
    assert_eq!(
        transport.delete("vault/v1/objects/doomed").await?,
        Some(true)
    );
    assert_eq!(
        transport.delete("vault/v1/objects/doomed").await?,
        Some(false),
        "a 404 is a deletion that already happened"
    );
    let legacy = super::tests::fixture(false).await;
    let transport = RouterTransport::new(&config(&legacy.endpoint))?;
    assert_eq!(
        transport.list_objects("vault/v1/", None, 200).await?,
        None,
        "a gateway without a listing endpoint degrades instead of failing"
    );
    // A gateway with no delete endpoint answers 404 for the method, which is
    // indistinguishable from "already gone"; both mean nothing is left to do.
    assert_eq!(
        transport.delete("vault/v1/objects/anything").await?,
        Some(false)
    );
    Ok(())
}
