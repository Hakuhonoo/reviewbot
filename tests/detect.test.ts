import { describe, expect, it } from "vitest";
import { detectDatabases, idFromVariable, parseCompose, parseEnvFile, parsePrisma, urlKind } from "../src/core/detect.js";

const files = (map: Record<string, string>) => async (path: string) => map[path] ?? null;

describe("detect: parsers", () => {
  it("reads the datasource of a Prisma schema: provider, url and directUrl (not the shadow database)", () => {
    const schema = `generator client { provider = "prisma-client-js" }
datasource db {
  provider          = "postgresql"
  url               = env("DATABASE_URL")
  directUrl         = env("DIRECT_URL")
  shadowDatabaseUrl = env("SHADOW_URL")
}`;
    expect(parsePrisma(schema)).toEqual([{ provider: "postgresql", env: ["DATABASE_URL", "DIRECT_URL"] }]);
  });

  it("knows a database by its URL scheme, and names it from its variable", () => {
    expect(urlKind("postgres://u:p@h/db")).toBe("postgresql");
    expect(urlKind('"postgresql://h/db"')).toBe("postgresql");
    expect(urlKind("mysql://h/db")).toBe("mysql");
    expect(urlKind("mongodb+srv://h/db")).toBe("mongodb");
    expect(urlKind("rediss://h:6379")).toBe("redis");
    expect(urlKind("https://example.com")).toBeNull();
    expect(idFromVariable("DATABASE_URL")).toBe("main");
    expect(idFromVariable("DIRECT_URL")).toBe("main");
    expect(idFromVariable("ANALYTICS_DATABASE_URL")).toBe("analytics");
    expect(idFromVariable("AUDIT_DB_URL")).toBe("audit");
    expect(idFromVariable("REDIS_URL")).toBe("redis");
  });

  it("reads env files and compose services", () => {
    expect(parseEnvFile('# comment\nexport A="x"\nB = y\nnot a line')).toEqual([["A", "x"], ["B", "y"]]);
    const compose = `services:
  db:
    image: postgres:16
  cache:
    image: "redis:7-alpine"
  web:
    build: .
volumes:
  data:
`;
    expect(parseCompose(compose)).toEqual([{ service: "db", kind: "postgresql" }, { service: "cache", kind: "redis" }]);
  });
});

describe("detect: what a repository needs", () => {
  it("Prisma first; env files add other databases; two variables of one database are one; kinds ReviewBot cannot make are shown, not applicable", async () => {
    const found = await detectDatabases(
      files({
        "prisma/schema.prisma": 'datasource db { provider = "postgresql"\n url = env("DATABASE_URL")\n directUrl = env("DIRECT_URL") }',
        ".env.example": "DATABASE_URL=postgresql://u:p@localhost:5432/app\nANALYTICS_DATABASE_URL=postgresql://u:p@localhost:5432/analytics\nANALYTICS_RO_URL=postgresql://ro@localhost:5432/analytics\nREDIS_URL=redis://localhost:6379\nSECRET=x",
        "docker-compose.yml": "services:\n  pg:\n    image: postgres:16\n",
      }),
      {}
    );
    expect(found).toEqual([
      { id: "main", kind: "postgresql", label: "PostgreSQL", env: ["DATABASE_URL", "DIRECT_URL"], source: 'prisma/schema.prisma: provider "postgresql"' },
      { id: "analytics", kind: "postgresql", label: "PostgreSQL", env: ["ANALYTICS_DATABASE_URL", "ANALYTICS_RO_URL"], source: ".env.example: ANALYTICS_DATABASE_URL, ANALYTICS_RO_URL" },
      { id: "redis", kind: null, label: "Redis", env: ["REDIS_URL"], source: ".env.example: REDIS_URL" },
    ]);
  });

  it("a Prisma schema elsewhere (package.json), the repository env in ReviewBot, and a compose-only database with a guessed variable", async () => {
    const custom = await detectDatabases(files({ "package.json": '{"prisma":{"schema":"./db/schema.prisma"}}', "db/schema.prisma": 'datasource db { provider = "postgres"\n url = env("PG_URL") }' }), {});
    expect(custom).toMatchObject([{ id: "main", kind: "postgresql", env: ["PG_URL"], source: 'db/schema.prisma: provider "postgresql"' }]);

    const fromEnv = await detectDatabases(files({}), { DATABASE_URL: "postgresql://reviewbot:reviewbot@testdb:5432/app_${REVIEWBOT_PR}", NODE_ENV: "test" });
    expect(fromEnv).toMatchObject([{ id: "main", kind: "postgresql", env: ["DATABASE_URL"], source: "the repository env in ReviewBot: DATABASE_URL" }]);

    const composeOnly = await detectDatabases(files({ "compose.yaml": "services:\n  postgres:\n    image: postgis/postgis:16\n" }), {});
    expect(composeOnly).toMatchObject([{ id: "postgres", kind: "postgresql", env: ["DATABASE_URL"], source: "compose.yaml: service postgres (its variable is a guess)" }]);
  });

  it("leaves out what is configured already, and keeps ids unique", async () => {
    const found = await detectDatabases(
      files({ ".env.example": "DATABASE_URL=postgresql://h/a\nMAIN_DB_URL=postgresql://h/b" }),
      {},
      [{ id: "main", kind: "postgresql", env: ["DATABASE_URL"] }]
    );
    expect(found).toEqual([{ id: "main-2", kind: "postgresql", label: "PostgreSQL", env: ["MAIN_DB_URL"], source: ".env.example: MAIN_DB_URL" }]);
    expect(await detectDatabases(files({}), {})).toEqual([]);
  });
});
