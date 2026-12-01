import { createPgliteDb } from "../src/db/adapters.js";
import { storeContract } from "./store.contract.js";

storeContract("pglite (embedded PostgreSQL, WASM)", createPgliteDb);
