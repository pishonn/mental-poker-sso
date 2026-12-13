import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = ".runtime";
const home = process.env.KC_HOME ?? join(dir, "keycloak-26.4.7");
const configPath = join(dir, "course-local.json");
const previous = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : null;
if (previous) {
  // Keep the passwords and OIDC secrets on existing Docker volumes.
  if (previous.player1) process.exit(0);
  if (!previous.learner) throw Error("Unknown local account configuration");
  previous.player1 = previous.learner;
  delete previous.learner;
}
const random = () => randomBytes(24).toString("hex");
const config = previous ?? {
  a: random(),
  b: random(),
  player1: random(),
  player2: random(),
  player3: random(),
  observer: random(),
};
const clients = ["a", "b"].map((role, index) => {
  const origin = ["http://127.0.0.1:9191", "http://localhost:9192"][index];
  return {
    clientId: "poker-" + role,
    protocol: "openid-connect",
    enabled: true,
    publicClient: false,
    secret: config[role],
    standardFlowEnabled: true,
    directAccessGrantsEnabled: false,
    redirectUris: [origin + "/callback"],
    webOrigins: [origin],
    defaultClientScopes: [
      "profile",
      "basic",
      ...(role === "b" ? ["records.read"] : []),
    ],
    attributes: {
      "pkce.code.challenge.method": "S256",
      "post.logout.redirect.uris": origin + "/signed-out",
      "backchannel.logout.url": origin + "/backlogout",
      "backchannel.logout.session.required": "true",
    },
  };
});
const realm = {
  realm: "poker-study",
  enabled: true,
  sslRequired: "external",
  displayName: "Mental Poker",
  clients,
  clientScopes: [
    {
      name: "profile",
      protocol: "openid-connect",
      attributes: { "include.in.token.scope": "true" },
      protocolMappers: [
        {
          name: "username",
          protocol: "openid-connect",
          protocolMapper: "oidc-usermodel-property-mapper",
          config: {
            "user.attribute": "username",
            "claim.name": "preferred_username",
            "jsonType.label": "String",
            "id.token.claim": "true",
            "access.token.claim": "true",
          },
        },
      ],
    },
    {
      name: "basic",
      protocol: "openid-connect",
      protocolMappers: [
        {
          name: "sub",
          protocol: "openid-connect",
          protocolMapper: "oidc-sub-mapper",
          config: { "access.token.claim": "true" },
        },
        {
          name: "sid",
          protocol: "openid-connect",
          protocolMapper: "oidc-session-state-mapper",
          config: { "id.token.claim": "true", "access.token.claim": "true" },
        },
      ],
    },
    {
      name: "records.read",
      protocol: "openid-connect",
      attributes: { "include.in.token.scope": "true" },
      protocolMappers: [
        {
          name: "records-api",
          protocol: "openid-connect",
          protocolMapper: "oidc-audience-mapper",
          config: {
            "included.custom.audience": "records-api",
            "access.token.claim": "true",
            "id.token.claim": "false",
          },
        },
      ],
    },
  ],
  users: ["player1", "player2", "player3", "observer"].map((username) => ({
    username,
    firstName: username,
    lastName: "Demo",
    email: username + "@example.invalid",
    emailVerified: true,
    enabled: true,
    credentials: [
      { type: "password", value: config[username], temporary: false },
    ],
  })),
};
mkdirSync(join(home, "data/import"), { recursive: true });
writeFileSync(join(home, "data/import/study.json"), JSON.stringify(realm), {
  mode: 0o600,
});
writeFileSync(configPath, JSON.stringify(config), {
  mode: 0o600,
});
