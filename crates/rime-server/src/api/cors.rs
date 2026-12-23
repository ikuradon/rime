use std::sync::Arc;

use axum::{
  extract::{Request, State},
  http::{HeaderValue, Method, StatusCode, header},
  middleware::Next,
  response::{IntoResponse as _, Response},
};

/// Lets pages of the configured origins call `/v1`. An `Origin` is compared in full, and the answer names the
/// configured value. Every other origin, `null` included, gets no permission.
pub(super) async fn pages(
  State(origins): State<Arc<[HeaderValue]>>,
  request: Request,
  next: Next,
) -> Response {
  let path = request.uri().path();
  if path != "/v1" && !path.starts_with("/v1/") {
    return next.run(request).await;
  }
  let headers = request.headers();
  let mut sent = headers.get_all(header::ORIGIN).iter();
  let allowed_origin = match (sent.next(), sent.next()) {
    (Some(origin), None) => origins.iter().find(|allowed| *allowed == origin).cloned(),
    _ => None,
  };
  if request.method() == Method::OPTIONS {
    let method = headers
      .get(header::ACCESS_CONTROL_REQUEST_METHOD)
      .and_then(|value| value.to_str().ok());
    let allowed_headers = headers
      .get_all(header::ACCESS_CONTROL_REQUEST_HEADERS)
      .iter()
      .all(|value| {
        value.to_str().is_ok_and(|names| {
          names.split(',').all(|name| {
            let name = name.trim();
            name.eq_ignore_ascii_case("authorization")
              || name.eq_ignore_ascii_case("content-type")
              || name.eq_ignore_ascii_case("x-rime-protocol")
          })
        })
      });
    let mut response = if let Some(origin) = allowed_origin
      && matches!(method, Some("GET" | "POST" | "PUT" | "DELETE"))
      && allowed_headers
    {
      let mut response = StatusCode::NO_CONTENT.into_response();
      let headers = response.headers_mut();
      headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
      headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, DELETE"),
      );
      headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("authorization, content-type, x-rime-protocol"),
      );
      headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
      );
      response
    } else {
      StatusCode::FORBIDDEN.into_response()
    };
    response.headers_mut().append(
      header::VARY,
      HeaderValue::from_static(
        "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
      ),
    );
    return response;
  }
  let mut response = next.run(request).await;
  let headers = response.headers_mut();
  headers.append(header::VARY, HeaderValue::from_static("Origin"));
  if let Some(origin) = allowed_origin {
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
  }
  response
}
