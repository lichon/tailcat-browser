# Lessons

- When a user gives a terse architectural hint (e.g. "use localhost:<port> in iframe instead of self domain"), restate the concrete request/response flow before planning a large rewrite. In this project "localhost" meant rewriting target-origin URLs inside the iframe so the service worker fetches them from tailcat, not running a local Node proxy.
- For crypto/protocol reimplementations, verify each primitive (HMAC/KDF/BLAKE2s/NaCl box) against the Go reference before debugging higher layers; a single KDF nesting mistake surfaced as an opaque "invalid initiation message".
