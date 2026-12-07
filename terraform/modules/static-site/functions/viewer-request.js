// CloudFront Function (cloudfront-js-2.0), viewer-request. Rendered by Terraform's
// templatefile(): the only substitution is the canonical host below, so keep this
// file free of template interpolation syntax (dollar-brace or percent-brace).
//
// 1. Canonical host: when set, any other name on the distribution (the apex,
//    www) answers 301 to the same path and query on the canonical host. Every
//    alias serving identical pages made Google treat them as duplicates and pick
//    its own canonical for pages without a rel=canonical.
// 2. Directory index: with OAC (S3 REST origin, not the website endpoint)
//    CloudFront only serves an index document for "/", so "/dir/" and
//    extensionless clean URLs are rewritten to the directory's index.html.
var CANONICAL_HOST = "${canonical_host}";

function queryString(qs) {
  var parts = [];
  for (var key in qs) {
    var entry = qs[key];
    var values = entry.multiValue ? entry.multiValue : [entry];
    for (var i = 0; i < values.length; i++) {
      parts.push(values[i].value === "" ? key : key + "=" + values[i].value);
    }
  }
  return parts.length ? "?" + parts.join("&") : "";
}

function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";

  if (CANONICAL_HOST && host && host !== CANONICAL_HOST) {
    return {
      statusCode: 301,
      statusDescription: "Moved Permanently",
      headers: {
        location: { value: "https://" + CANONICAL_HOST + uri + queryString(request.querystring) },
        "cache-control": { value: "max-age=3600" },
      },
    };
  }

  if (uri.endsWith("/")) {
    request.uri = uri + "index.html";
  } else if (!uri.split("/").pop().includes(".")) {
    request.uri = uri + "/index.html";
  }
  return request;
}
