use super::gc::RemoteObject;
use super::gc::LIST_PATH;
use anyhow::{anyhow, bail, Result};
use reqwest::header::{HeaderMap, HeaderValue, ETAG, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Client, Method, StatusCode, Url};
use std::net::IpAddr;
use std::time::Duration;

#[cfg(test)]
#[path = "transport_tests.rs"]
pub(crate) mod tests;

const MAX_REMOTE_OBJECT_BYTES: usize = 64 * 1024 * 1024;

// Deliberately not Debug: the bearer credential must never enter logs.
pub struct RouterConfig {
    /// Minih Router control-plane root, e.g. `https://router.hmini.org`.
    /// A `/v1` data-plane suffix is not allowed here; `connection::control_root`
    /// strips it before a transport is built.
    pub root: String,
    /// The address to retry once on when `root` is a LAN forward that does not
    /// answer. It is validated exactly like `root`.
    pub fallback_root: Option<String>,
    pub access_key: String,
    pub allow_insecure_http: bool,
}

/// What `POST /api/client-backup/probe` reported.
///
/// `namespace_id`, `used_bytes` and `quota_bytes` are optional because a router
/// that predates them answers without them. A missing namespace id keeps the
/// account-fingerprint identity this build always used; a missing quota simply
/// means the page shows no usage.
#[derive(Debug, Clone, Default)]
pub struct ProbeResult {
    pub conditional_writes: bool,
    pub namespace_id: Option<String>,
    /// Bytes this account's backup namespace uses, when the router reports it.
    pub used_bytes: Option<u64>,
    /// The account's backup quota in bytes, when the router reports it.
    pub quota_bytes: Option<u64>,
}

pub struct RouterTransport {
    client: Client,
    base: Url,
    authorization: HeaderValue,
    /// The public address this transport retries once on, when the request went
    /// to a LAN forward that never answered. A LAN forward can accept the
    /// connection and stay silent, so the first failed request discovers it.
    fallback: Option<Url>,
}

fn safe_path(value: &str) -> Result<()> {
    if value.is_empty() || value.len() > 1024 {
        bail!("CONFIG_SYNC_INVALID: invalid backup object path length");
    }
    for segment in value.split('/') {
        if segment.is_empty()
            || matches!(segment, "." | "..")
            || !segment
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.~ ".contains(&c))
        {
            bail!("CONFIG_SYNC_INVALID: unsafe backup object path");
        }
    }
    Ok(())
}

fn is_lan_http_host(host: &str) -> bool {
    let host = host
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if matches!(host.as_str(), "localhost" | "localhost.localdomain") || host.ends_with(".local") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => {
            ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
        }
        Err(_) => false,
    }
}

pub(super) fn validate_root(raw: &str, allow_insecure_http: bool) -> Result<Url> {
    let url =
        Url::parse(raw.trim()).map_err(|_| anyhow!("CONFIG_SYNC_INVALID: invalid router root"))?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        bail!(
            "CONFIG_SYNC_INVALID: router root must be an HTTP(S) URL without userinfo, query or fragment"
        );
    }
    if url.scheme() == "http"
        && (!allow_insecure_http || !is_lan_http_host(url.host_str().unwrap_or_default()))
    {
        bail!(
            "CONFIG_SYNC_INVALID: HTTP requires relaxed network policy and a private LAN endpoint"
        );
    }
    Ok(url)
}

impl RouterTransport {
    pub fn new(config: &RouterConfig) -> Result<Self> {
        let base = validate_root(&config.root, config.allow_insecure_http)?;
        let key = config.access_key.trim();
        if key.is_empty() || key.len() > 4096 {
            bail!("CONFIG_SYNC_INVALID: Minih Router access key is missing or too long");
        }
        let authorization = HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| {
            anyhow!("CONFIG_SYNC_INVALID: Minih Router access key is not a header value")
        })?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|_| anyhow!("CONFIG_SYNC_NETWORK: could not create router client"))?;
        let fallback = match config.fallback_root.as_deref() {
            Some(root) if !root.trim().is_empty() => {
                let url = validate_root(root, config.allow_insecure_http)?;
                (url != base).then_some(url)
            }
            _ => None,
        };
        Ok(Self {
            client,
            base,
            fallback,
            authorization,
        })
    }

    /// `{root}/api/client-backup/objects/{relative}` with spaces percent-encoded.
    fn object_url(&self, relative: &str) -> Result<Url> {
        safe_path(relative)?;
        let base_path = self.base.path().trim_end_matches('/');
        let mut url = self.base.clone();
        url.set_path(&format!(
            "{base_path}/api/client-backup/objects/{}",
            relative.replace(' ', "%20")
        ));
        url.set_query(None);
        Ok(url)
    }

    async fn send(
        &self,
        method: Method,
        url: Url,
        body: Vec<u8>,
        mut headers: HeaderMap,
    ) -> Result<reqwest::Response> {
        if body.len() > MAX_REMOTE_OBJECT_BYTES {
            bail!("CONFIG_SYNC_LIMIT_EXCEEDED: backup object is too large");
        }
        headers.insert(reqwest::header::AUTHORIZATION, self.authorization.clone());
        let first = self
            .client
            .request(method.clone(), url.clone())
            .headers(headers.clone())
            .body(body.clone())
            .send()
            .await;
        // A LAN forward can accept the connection and never answer, so the
        // first failed request is what reveals it. One retry on the public
        // address keeps a healthy vault reachable without a policy change.
        let retry = match (&first, &self.fallback) {
            (Err(error), Some(fallback)) if error.is_connect() || error.is_timeout() => {
                Some(fallback)
            }
            _ => None,
        };
        let response = match retry {
            Some(fallback) => {
                let retried = url_with_base(fallback, &url);
                self.client
                    .request(method, retried)
                    .headers(headers)
                    .body(body)
                    .send()
                    .await
                    .map_err(request_error)?
            }
            None => first.map_err(request_error)?,
        };
        if response.status().is_redirection() {
            bail!("CONFIG_SYNC_REDIRECT: use the direct Minih Router address; redirects are not followed");
        }
        Ok(response)
    }

    async fn limited_bytes(mut response: reqwest::Response) -> Result<Vec<u8>> {
        if response
            .content_length()
            .is_some_and(|size| size > MAX_REMOTE_OBJECT_BYTES as u64)
        {
            bail!("CONFIG_SYNC_LIMIT_EXCEEDED: remote object is too large");
        }
        let mut result = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(request_error)? {
            if result.len().saturating_add(chunk.len()) > MAX_REMOTE_OBJECT_BYTES {
                bail!("CONFIG_SYNC_LIMIT_EXCEEDED: remote object is too large");
            }
            result.extend_from_slice(&chunk);
        }
        Ok(result)
    }

    pub async fn get(&self, relative: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        let response = self
            .send(
                Method::GET,
                self.object_url(relative)?,
                Vec::new(),
                HeaderMap::new(),
            )
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if response.status() != StatusCode::OK {
            return Err(response_error("read", response).await);
        }
        let etag = response
            .headers()
            .get(ETAG)
            .and_then(|value| value.to_str().ok())
            .filter(|value| valid_etag(value))
            .map(str::to_string);
        Ok(Some((Self::limited_bytes(response).await?, etag)))
    }

    async fn conditional_put(
        &self,
        relative: &str,
        body: Vec<u8>,
        headers: HeaderMap,
    ) -> Result<bool> {
        let response = self
            .send(Method::PUT, self.object_url(relative)?, body, headers)
            .await?;
        match response.status() {
            StatusCode::PRECONDITION_FAILED | StatusCode::CONFLICT => Ok(false),
            status if status.is_success() => Ok(true),
            _ => Err(response_error("write", response).await),
        }
    }

    pub async fn put_if_none(&self, relative: &str, body: Vec<u8>) -> Result<bool> {
        let mut headers = HeaderMap::new();
        headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*"));
        self.conditional_put(relative, body, headers).await
    }

    pub async fn put_if_match(&self, relative: &str, etag: &str, body: Vec<u8>) -> Result<bool> {
        if !valid_etag(etag) {
            bail!("CONFIG_SYNC_INVALID: a strong backup ETag is required");
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            IF_MATCH,
            HeaderValue::from_str(etag)
                .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: invalid backup ETag"))?,
        );
        self.conditional_put(relative, body, headers).await
    }

    /// The router backend proves its conditional-write contract itself; this
    /// request only asks it to run that self-test for this account.
    pub async fn probe(&self) -> Result<ProbeResult> {
        let base_path = self.base.path().trim_end_matches('/');
        let mut url = self.base.clone();
        url.set_path(&format!("{base_path}/api/client-backup/probe"));
        url.set_query(None);
        let response = self
            .send(Method::POST, url, Vec::new(), HeaderMap::new())
            .await?;
        if response.status() != StatusCode::OK {
            return Err(response_error("probe", response).await);
        }
        let body: serde_json::Value = serde_json::from_slice(&Self::limited_bytes(response).await?)
            .map_err(|_| anyhow!("CONFIG_SYNC_REMOTE: router probe returned a malformed body"))?;
        if body.get("code") != Some(&serde_json::json!(0)) {
            bail!("CONFIG_SYNC_REMOTE: router probe was rejected");
        }
        let data = body.get("data");
        let conditional_writes = data
            .and_then(|data| data.get("conditionalWrites"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let text = |key: &str| {
            data.and_then(|data| data.get(key))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.len() <= 128)
                .map(str::to_string)
        };
        let number = |key: &str| {
            data.and_then(|data| data.get(key))
                .and_then(serde_json::Value::as_u64)
        };
        Ok(ProbeResult {
            conditional_writes,
            // The router's namespace id is 32 lowercase hex characters. Any
            // other shape is not an identity this build can compare, so it is
            // read as absent and the account fingerprint stays the only one.
            namespace_id: text("namespaceId").filter(|value| {
                value.len() == 32
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            }),
            used_bytes: number("usedBytes"),
            quota_bytes: number("quotaBytes"),
        })
    }
}

/// One page of a namespace listing.
///
/// Both `404` and `405` mean this router has no listing endpoint, which is a
/// router this build cannot collect garbage on — not a sync failure.
impl RouterTransport {
    pub async fn list_objects(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<Option<(Vec<RemoteObject>, Option<String>)>> {
        let base_path = self.base.path().trim_end_matches('/');
        let mut url = self.base.clone();
        url.set_path(&format!("{base_path}{LIST_PATH}"));
        let limit = limit.clamp(1, 1000);
        let mut query = format!("prefix={}&limit={}", urlencode(prefix), limit);
        if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
            query.push_str(&format!("&cursor={}", urlencode(cursor)));
        }
        url.set_query(Some(&query));
        let response = self
            .send(Method::GET, url, Vec::new(), HeaderMap::new())
            .await?;
        match response.status() {
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => return Ok(None),
            StatusCode::OK => {}
            _ => return Err(response_error("list", response).await),
        }
        let body: serde_json::Value = serde_json::from_slice(&Self::limited_bytes(response).await?)
            .map_err(|_| anyhow!("CONFIG_SYNC_REMOTE: router listing returned a malformed body"))?;
        if body.get("code") != Some(&serde_json::json!(0)) {
            bail!("CONFIG_SYNC_REMOTE: router listing was rejected");
        }
        let data = body.get("data").cloned().unwrap_or(serde_json::Value::Null);
        let items = data
            .get("items")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut objects = Vec::with_capacity(items.len());
        for item in items {
            let Some(name) = item.get("name").and_then(serde_json::Value::as_str) else {
                continue;
            };
            objects.push(RemoteObject {
                name: name.to_string(),
                size: item
                    .get("size")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or_default(),
                updated_at_ms: item
                    .get("updatedAtMs")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or_default(),
            });
        }
        let next = data
            .get("nextCursor")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        Ok(Some((objects, next)))
    }

    /// Delete one object. `Ok(false)` means it was already gone, and a router
    /// without a delete endpoint answers `Ok(None)`.
    pub async fn delete(&self, relative: &str) -> Result<Option<bool>> {
        let response = self
            .send(
                Method::DELETE,
                self.object_url(relative)?,
                Vec::new(),
                HeaderMap::new(),
            )
            .await?;
        match response.status() {
            StatusCode::NOT_FOUND => Ok(Some(false)),
            StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED => Ok(None),
            status if status.is_success() => Ok(Some(true)),
            _ => Err(response_error("delete", response).await),
        }
    }
}

fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (byte as char).to_string()
            }
            other => format!("%{other:02X}"),
        })
        .collect()
}

fn valid_etag(value: &str) -> bool {
    value.len() >= 3
        && value.len() <= 256
        && value.starts_with('"')
        && value.ends_with('"')
        && value[1..value.len() - 1]
            .bytes()
            .all(|c| c.is_ascii_graphic() && c != b'"')
}

/// The same object on another root: the LAN forward and the public address
/// serve one namespace, so only the origin changes.
fn url_with_base(base: &Url, url: &Url) -> Url {
    let mut next = base.clone();
    next.set_path(url.path());
    next.set_query(url.query());
    next
}

fn request_error(error: reqwest::Error) -> anyhow::Error {
    if error.is_timeout() {
        anyhow!("CONFIG_SYNC_TIMEOUT: Minih Router request timed out")
    } else {
        anyhow!("CONFIG_SYNC_NETWORK: Minih Router could not be reached; check the network and TLS certificate")
    }
}

// The error body is operator-controlled text and may echo request material;
// never include it. Only the mapped status code is reported.
async fn response_error(operation: &str, mut response: reqwest::Response) -> anyhow::Error {
    let _ = response.chunk().await;
    status_error(operation, response.status())
}

fn status_error(operation: &str, status: StatusCode) -> anyhow::Error {
    let code = match status.as_u16() {
        401 => "AUTH",
        403 => "PERMISSION",
        404 => "NOT_FOUND",
        409 => "CONFLICT",
        413 | 507 => "QUOTA",
        429 => "RATE_LIMIT",
        500..=599 => "SERVER",
        _ => "REMOTE",
    };
    anyhow!(
        "CONFIG_SYNC_{code}: Minih Router {operation} returned HTTP {}",
        status.as_u16()
    )
}

pub fn remote_error_is_offline(error: &anyhow::Error) -> bool {
    let text = error.to_string();
    [
        "CONFIG_SYNC_NETWORK:",
        "CONFIG_SYNC_TIMEOUT:",
        "CONFIG_SYNC_SERVER:",
        "CONFIG_SYNC_RATE_LIMIT:",
    ]
    .iter()
    .any(|prefix| text.starts_with(prefix))
}
