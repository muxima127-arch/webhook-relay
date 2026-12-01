import { createNodePgDb } from "../src/db/adapters.js";
import { storeContract } from "./store.contract.js";

// Runs only when DATABASE_URL points at a real PostgreSQL (CI service container). Skipped otherwise.
const url = process.env.DATABASE_URL;
storeContract("real PostgreSQL via node-postgres", () => createNodePgDb(url ?? ""), !url);
