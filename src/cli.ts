#!/usr/bin/env node
import { loadEnv, paths } from "./env.js";
import { serve } from "./main.js";
import { PasswordStore } from "./web/auth.js";
import { TokenStore } from "./web/tokens.js";
import { runUpdater } from "./updater/daemon.js";
import { saveLogin } from "./updater/registry.js";
import { runHelper } from "./helpers/agent.js";

/**
 * reviewbot serve            start the bot (the container's command)
 * reviewbot reset-password   back to the default password `admin`; every session ends
 * reviewbot set-password     reads a new password from stdin
 * reviewbot create-token <name>  creates an MCP token and prints it once
 * reviewbot list-tokens / revoke-token <id>
 * reviewbot updater          the self-updater (the updater container's command)
 * reviewbot helper           a helper without the admin UI (compose files of earlier versions; now any ReviewBot can be a helper: Settings → Work as a helper)
 * reviewbot registry-login <registry> <user>  stores the updater's registry login; reads the token from stdin
 * reviewbot version
 */
async function main(argv: string[]) {
  const command = argv[0] ?? "serve";
  const env = loadEnv();
  const passwords = () => new PasswordStore(paths(env).password);
  switch (command) {
    case "serve":
      serve();
      return;
    case "reset-password":
      passwords().reset();
      console.log("Admin password reset to the default 'admin'. Log in and change it.");
      return;
    case "set-password": {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      await passwords().set(Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, ""));
      console.log("Admin password changed.");
      return;
    }
    case "create-token": {
      const { token } = new TokenStore(paths(env).tokens).create(argv.slice(1).join(" ") || "cli");
      console.log(token);
      return;
    }
    case "list-tokens":
      for (const t of new TokenStore(paths(env).tokens).list()) console.log(`${t.id}  ${t.prefix}…  ${t.name}  created ${t.createdAt}  last used ${t.lastUsedAt ?? "never"}`);
      return;
    case "revoke-token":
      console.log(new TokenStore(paths(env).tokens).revoke(argv[1] ?? "") ? "Revoked." : "No such token.");
      return;
    case "updater":
      await runUpdater();
      return;
    case "helper":
      await runHelper(process.env, env);
      return;
    case "registry-login": {
      const [registry = "", user = ""] = argv.slice(1);
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      saveLogin(process.env.DOCKER_CONFIG || "/root/.docker", registry, user, Buffer.concat(chunks).toString("utf8").trim());
      console.log(`Login for ${registry} stored.`);
      return;
    }
    case "version":
      console.log(env.version);
      return;
    default:
      console.error(`Unknown command ${command}. Commands: serve, reset-password, set-password, create-token, list-tokens, revoke-token, updater, helper, registry-login, version`);
      process.exit(2);
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
