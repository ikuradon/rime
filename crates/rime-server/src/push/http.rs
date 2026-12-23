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

/// Why a request got no answer.
#[derive(Clone, Copy, Debug)]
pub(super) enum PostError {
  Timeout,
  Connection,
  Request,
  /// The caller's `start` failed.
  Start,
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
    make_request: impl FnOnce(&Url) -> Result<Option<(Request<Body>, u64)>, PostError>,
    start: impl AsyncFnOnce(Post) -> Result<Option<F>>,
  ) -> Result<Option<StatusCode>, PostError>
  where
    F: Future<Output = Result<StatusCode, hyper::Error>>,
  {
    let url = target.url;
    let name = match url.host().ok_or(PostError::Request)? {
      Host::Domain(name) => {
        ServerName::try_from(name.to_owned()).map_err(|_| PostError::Request)?
      }
      Host::Ipv4(ip) => ServerName::IpAddress(ip.into()),
      Host::Ipv6(ip) => ServerName::IpAddress(ip.into()),
    };
    let connector = if target.loopback {
      self.loopback.as_ref().ok_or(PostError::Request)?
    } else {
      &self.public
    };

    let mut failure = PostError::Connection;
    for address in target.addresses {
      // Bound each handshake so an unreachable first DNS answer cannot eat the
      // whole request budget. Never retry a request after writing it.
      let connect = async {
        let socket = TcpStream::connect(address).await?;
        connector.connect(name.clone(), socket).await
      };
      let connected = tokio::time::timeout(Duration::from_secs(2), connect).await;
      failure = if connected.is_err() {
        PostError::Timeout
      } else {
        PostError::Connection
      };
      if let Ok(Ok(stream)) = connected {
        let Some((mut request, ttl)) = make_request(&url)? else {
          return Ok(None);
        };
        *request.uri_mut() = url[Position::BeforePath..]
          .parse()
          .map_err(|_| PostError::Request)?;
        request.headers_mut().insert(
          header::HOST,
          url[Position::BeforeHost..Position::AfterPort]
            .parse()
            .map_err(|_| PostError::Request)?,
        );
        let (sender, mut connection) = http1::Builder::new()
          .max_buf_size(16 * 1024)
          .handshake(TokioIo::new(stream))
          .await
          .map_err(|_| PostError::Connection)?;
        let Some(response) = start(Post {
          sender,
          request,
          ttl,
        })
        .await
        .map_err(|_| PostError::Start)?
        else {
          return Ok(None);
        };
        tokio::pin!(response);
        let result = tokio::select! {
          biased;
          result = &mut response => result,
          _ = &mut connection => response.await,
        };
        return result.map(Some).map_err(|_| PostError::Connection);
      }
    }
    Err(failure)
  }
}
