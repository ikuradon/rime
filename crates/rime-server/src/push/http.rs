use std::{future::Future, sync::Arc, time::Duration};

use anyhow::Result;
use axum::{
  body::Body,
  http::{Request, StatusCode, header},
};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use rustls::{ClientConfig, RootCertStore, pki_types::ServerName};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use url::{Host, Position, Url};

use super::destination::{Destination, PushDestinations};

pub(super) struct Http {
  public: TlsConnector,
  loopback: Option<TlsConnector>,
}

pub(super) struct Post {
  sender: http1::SendRequest<Body>,
  request: Request<Body>,
  ttl: u64,
}

impl Post {
  // Hyper queues the request synchronously. Only polling the HTTP connection
  // performs socket I/O. The returned future just waits for the response.
  pub(super) fn start(
    mut self,
    now: u64,
    deadline: Option<u64>,
  ) -> Option<impl Future<Output = Result<StatusCode, hyper::Error>> + Send + 'static> {
    let ttl = deadline.map_or(self.ttl, |until| self.ttl.min(until.saturating_sub(now)));
    if ttl == 0 {
      return None;
    }
    self.request.headers_mut().insert("ttl", ttl.into());
    let response = self.sender.send_request(self.request);
    Some(async move { Ok(response.await?.status()) })
  }
}

impl Http {
  pub(super) fn new(policy: &PushDestinations) -> Result<Self> {
    let tls = |roots| -> Result<_> {
      Ok(TlsConnector::from(Arc::new(
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
          .with_safe_default_protocol_versions()?
          .with_root_certificates(roots)
          .with_no_client_auth(),
      )))
    };
    let loopback = policy
      .loopback_ca
      .as_ref()
      .map(|ca| {
        let mut roots = RootCertStore::empty();
        roots.add(ca.clone())?;
        tls(roots)
      })
      .transpose()?;
    Ok(Self {
      public: tls(RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
      })?,
      loopback,
    })
  }

  // The caller supplies only approved socket addresses. TLS and Host still use
  // the original authority. A one-shot HTTP connection cannot follow Location.
  pub(super) async fn post<F>(
    &self,
    target: Destination,
    make_request: impl FnOnce(&Url) -> Option<(Request<Body>, u64)>,
    start: impl AsyncFnOnce(Post) -> Result<Option<F>>,
  ) -> Result<Option<StatusCode>>
  where
    F: Future<Output = Result<StatusCode, hyper::Error>>,
  {
    let url = target.url;
    let name = match url
      .host()
      .ok_or_else(|| anyhow::anyhow!("missing push host"))?
    {
      Host::Domain(name) => ServerName::try_from(name.to_owned())?,
      Host::Ipv4(ip) => ServerName::IpAddress(ip.into()),
      Host::Ipv6(ip) => ServerName::IpAddress(ip.into()),
    };
    let connector = if target.loopback {
      self
        .loopback
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("loopback Web Push is disabled"))?
    } else {
      &self.public
    };

    for address in target.addresses {
      // Bound each handshake so an unreachable first DNS answer cannot eat the
      // whole request budget. Never retry a request after writing it.
      let connect = async {
        let socket = TcpStream::connect(address).await?;
        connector.connect(name.clone(), socket).await
      };
      if let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_secs(2), connect).await {
        let Some((mut request, ttl)) = make_request(&url) else {
          return Ok(None);
        };
        *request.uri_mut() = url[Position::BeforePath..].parse()?;
        request.headers_mut().insert(
          header::HOST,
          url[Position::BeforeHost..Position::AfterPort].parse()?,
        );
        let (sender, mut connection) = http1::Builder::new()
          .max_buf_size(16 * 1024)
          .handshake(TokioIo::new(stream))
          .await?;
        let Some(response) = start(Post {
          sender,
          request,
          ttl,
        })
        .await?
        else {
          return Ok(None);
        };
        tokio::pin!(response);
        return tokio::select! {
          biased;
          result = &mut response => Ok(Some(result?)),
          _ = &mut connection => Ok(Some(response.await?)),
        };
      }
    }
    Err(anyhow::anyhow!("push service connection failed"))
  }
}
