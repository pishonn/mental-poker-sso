// Browser-build replacement for blake-hash / blake2b, which circomlibjs only
// uses for EdDSA and Pedersen helpers that this app never calls. Failing loudly
// is safer than silently bundling Node stream polyfills.
export default function unavailableHash(): never {
  throw new Error("This hash function is not included in the browser build");
}
