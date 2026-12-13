import { jwtVerify } from "jose";

export async function recordsSubject(token, keys, issuer) {
  const { payload } = await jwtVerify(token, keys, {
    issuer,
    audience: "records-api",
    algorithms: ["RS256"],
    requiredClaims: ["sub", "exp"],
  });
  if (
    payload.azp !== "poker-b" ||
    !String(payload.scope).split(" ").includes("records.read")
  ) {
    throw Object.assign(new Error("Record permission required"), {
      status: 403,
    });
  }
  return payload.sub;
}
