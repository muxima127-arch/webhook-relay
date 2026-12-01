import { describe, expect, it } from "vitest";
import { loadConfig, parseDestination } from "../src/config.js";

const env = {
  DATABASE_URL: "postgres://your_user:your_password@localhost:5432/your_db",
  DESTINATION_URL: "https://hooks.example.com/in",
  WEBHOOK_SECRET: "your_value_here",
  ADMIN_TOKEN: "your_value_here",
};

describe("config", () => {
  it("loads defaults", () => {
    const c = loadConfig(env);
    expect(c.maxAttempts).toBe(5);
    expect(c.destinationUrl).toBe("https://hooks.example.com/in");
  });
  it("fails on a missing required var", () => {
    expect(() => loadConfig({ ...env, WEBHOOK_SECRET: "" })).toThrow(/WEBHOOK_SECRET/);
  });
  it("rejects non-http destinations and embedded credentials", () => {
    expect(() => parseDestination("file:///etc/passwd")).toThrow(/http or https/);
    expect(() => parseDestination("ftp://example.com")).toThrow(/http or https/);
    expect(() => parseDestination("https://user:pw@example.com")).toThrow(/credentials/);
    expect(() => parseDestination("not a url")).toThrow(/valid URL/);
  });
  it("rejects bad numeric settings", () => {
    expect(() => loadConfig({ ...env, MAX_ATTEMPTS: "0" })).toThrow(/MAX_ATTEMPTS/);
  });
});
