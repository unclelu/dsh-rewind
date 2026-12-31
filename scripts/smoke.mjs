/**
 * Build smoke (remediation T11 / HS-L7): dynamically import the built host
 * bundle so product-level top-level errors surface right after the build,
 * instead of waiting for verify:host. Requires `lib/` (run after build).
 */
await import(new URL('../lib/index.js', import.meta.url))
console.log('host bundle smoke ok')
