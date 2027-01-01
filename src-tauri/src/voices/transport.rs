//! A catalog-only HTTPS transport with bounded redirects and public-address DNS.
#![allow(clippy::wildcard_imports)]

use reqwest::{
    Url,
    dns::{Addrs, Name, Resolve, Resolving},
};
use std::net::IpAddr;
use std::sync::Arc;

use super::*;

struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addresses = tokio::time::timeout(
                Duration::from_secs(15),
                tokio::net::lookup_host((host.as_str(), 443)),
            )
            .await??;
            let addresses: Vec<_> = addresses.filter(|address| public(address.ip())).collect();
            if addresses.is_empty() {
                return Err(
                    std::io::Error::other("Voice host has no allowed public address").into(),
                );
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

fn public(address: IpAddr) -> bool {
    // IPv6 is deliberately not used: it avoids mapped/transition address bypasses.
    let IpAddr::V4(address) = address else {
        return false;
    };
    let [a, b, c, _] = address.octets();
    !address.is_private()
        && !address.is_loopback()
        && !address.is_link_local()
        && !address.is_broadcast()
        && !address.is_documentation()
        && !address.is_multicast()
        && a != 0
        && a < 224
        && !(a == 100 && (64..=127).contains(&b))
        && !(a == 192 && b == 0 && c == 0)
        && !(a == 198 && (b == 18 || b == 19))
}

fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some("github.com" | "release-assets.githubusercontent.com")
        )
}

pub(super) fn download(
    spec: &VoiceSpec,
    token: &CancelToken,
    deadline: Instant,
) -> Result<Box<dyn Read>, AppError> {
    // One bounded runtime owns every request and body read. The installer runs
    // on a plain blocking thread, so it must not depend on an ambient runtime.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| failure(&format!("Voice download could not start ({error}).")))?;
    // Building inside the runtime keeps reqwest's internal tasks on it.
    let client = runtime
        .block_on(async {
            reqwest::Client::builder()
                .https_only(true)
                .no_proxy()
                .connect_timeout(Duration::from_secs(15))
                .read_timeout(Duration::from_secs(10))
                .redirect(reqwest::redirect::Policy::none())
                .referer(false)
                .no_gzip()
                .no_brotli()
                .no_deflate()
                .no_zstd()
                .dns_resolver(Arc::new(PublicDns))
                .build()
        })
        .map_err(network)?;
    let mut url = Url::parse(&spec.url).map_err(|_| failure("Invalid built-in voice URL."))?;
    for _ in 0..=3 {
        check(token, deadline)?;
        if !allowed(&url) {
            return Err(failure(
                "Voice download redirected outside its approved HTTPS origins.",
            ));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(failure("Voice download timed out; Retry."));
        }
        let response = runtime
            .block_on(async { client.get(url.clone()).timeout(remaining).send().await })
            .map_err(network)?;
        check(token, deadline)?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| failure("Voice redirect has no valid location."))?;
            url = url
                .join(location)
                .map_err(|_| failure("Invalid voice redirect."))?;
            continue;
        }
        let response = response.error_for_status().map_err(network)?;
        if response
            .content_length()
            .is_some_and(|length| length > u64::from(spec.size))
        {
            return Err(failure("Voice download exceeds its pinned size."));
        }
        return Ok(Box::new(BodyReader {
            runtime,
            response,
            pending: Vec::new(),
        }));
    }
    Err(failure("Too many voice download redirects."))
}

fn network(error: reqwest::Error) -> AppError {
    // Signed asset redirect query strings never enter user-visible errors/logs.
    failure(&format!(
        "Voice download failed; check the connection and Retry ({})",
        error.without_url()
    ))
}

/// Pulls response chunks through the download runtime for one bounded read.
struct BodyReader {
    runtime: tokio::runtime::Runtime,
    response: reqwest::Response,
    pending: Vec<u8>,
}

impl Read for BodyReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.pending.is_empty() {
            let Self {
                runtime,
                response,
                pending,
            } = self;
            match runtime.block_on(response.chunk()) {
                Ok(Some(chunk)) => pending.extend_from_slice(&chunk),
                Ok(None) => return Ok(0),
                Err(error) => return Err(std::io::Error::other(error.without_url().to_string())),
            }
        }
        let count = self.pending.len().min(buffer.len());
        buffer[..count].copy_from_slice(&self.pending[..count]);
        self.pending.drain(..count);
        Ok(count)
    }
}
